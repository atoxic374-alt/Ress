const fs = require('fs');
const path = require('path');
const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ContainerBuilder,
    MessageFlags,
    ModalBuilder,
    PermissionsBitField,
    RoleSelectMenuBuilder,
    SectionBuilder,
    SeparatorBuilder,
    TextDisplayBuilder,
    TextInputBuilder,
    TextInputStyle,
    ThumbnailBuilder
} = require('discord.js');
const colorManager = require('../utils/colorManager.js');
const { getDataDir } = require('../utils/storagePaths');

const name = 'mention';
const aliases = ['منشن'];
const PREFIX = 'mention_';
const SETTINGS_PATH = path.join(getDataDir(), 'mentionSettings.json');
const LEGACY_STATE_DIR = path.join(getDataDir(), 'mentionState');
const memberLocks = new Map();
const settingsCache = new Map();
const activePenaltyCache = new Map();
let mentionDb = null;
let storeReadyPromise = null;
let lastProcessedCleanupAt = 0;
let maintenanceStarted = false;
let expiryTimer = null;

function readJson(filePath, fallback) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch (error) {
        console.error(`[Mention] Failed reading ${path.basename(filePath)}:`, error.message);
        return fallback;
    }
}

function writeJson(filePath, value) {
    try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const temporaryPath = `${filePath}.tmp`;
        fs.writeFileSync(temporaryPath, JSON.stringify(value, null, 2));
        fs.renameSync(temporaryPath, filePath);
        return true;
    } catch (error) {
        console.error(`[Mention] Failed writing ${path.basename(filePath)}:`, error.message);
        return false;
    }
}

function getGuildSettings(guildId) {
    if (settingsCache.has(guildId)) return { ...settingsCache.get(guildId), roleLimits: { ...settingsCache.get(guildId).roleLimits } };
    const all = readJson(SETTINGS_PATH, {});
    const saved = all[guildId] || {};
    const settings = {
        enabled: saved.enabled === true,
        generalLimit: Number.isInteger(saved.generalLimit) && saved.generalLimit > 0 ? saved.generalLimit : 3,
        roleLimits: saved.roleLimits && typeof saved.roleLimits === 'object' ? saved.roleLimits : {},
        sanctionRoleId: typeof saved.sanctionRoleId === 'string' ? saved.sanctionRoleId : null,
        cooldownHours: Number.isFinite(saved.cooldownHours) && saved.cooldownHours > 0 ? saved.cooldownHours : 8
    };
    settingsCache.set(guildId, settings);
    return { ...settings, roleLimits: { ...settings.roleLimits } };
}

function saveGuildSettings(guildId, settings) {
    settingsCache.set(guildId, { ...settings, roleLimits: { ...settings.roleLimits } });
    const all = readJson(SETTINGS_PATH, {});
    all[guildId] = settings;
    return writeJson(SETTINGS_PATH, all);
}

async function ensureMentionStore() {
    if (storeReadyPromise) return storeReadyPromise;
    storeReadyPromise = (async () => {
        const database = require('../utils/database');
        await database.initializeDatabase();
        mentionDb = database.getDatabase();
        if (!mentionDb?.isInitialized || mentionDb.isDegraded) throw new Error('Mention requires persistent SQLite; database is unavailable or degraded.');
        await mentionDb.run(`CREATE TABLE IF NOT EXISTS mention_member_state (
            guild_id TEXT NOT NULL, user_id TEXT NOT NULL, mention_count INTEGER NOT NULL DEFAULT 0,
            warned INTEGER NOT NULL DEFAULT 0, penalty_until INTEGER, penalty_started_at INTEGER,
            penalty_role_id TEXT, restore_role INTEGER NOT NULL DEFAULT 0, retry_at INTEGER,
            penalty_applied INTEGER NOT NULL DEFAULT 1, penalty_duration_ms INTEGER,
            updated_at INTEGER NOT NULL, PRIMARY KEY (guild_id, user_id)
        )`);
        const columns = await mentionDb.all('PRAGMA table_info(mention_member_state)');
        if (!columns.some(column => column.name === 'penalty_applied')) await mentionDb.run('ALTER TABLE mention_member_state ADD COLUMN penalty_applied INTEGER NOT NULL DEFAULT 1');
        if (!columns.some(column => column.name === 'penalty_duration_ms')) await mentionDb.run('ALTER TABLE mention_member_state ADD COLUMN penalty_duration_ms INTEGER');
        await mentionDb.run('CREATE INDEX IF NOT EXISTS idx_mention_expiry ON mention_member_state(penalty_until, retry_at) WHERE penalty_until IS NOT NULL');
        await mentionDb.run(`CREATE TABLE IF NOT EXISTS mention_processed_messages (
            guild_id TEXT NOT NULL, message_id TEXT NOT NULL, processed_at INTEGER NOT NULL,
            PRIMARY KEY (guild_id, message_id)
        )`);
        await mentionDb.run('CREATE INDEX IF NOT EXISTS idx_mention_processed_time ON mention_processed_messages(processed_at)');
        await migrateLegacyMentionState();
        await mentionDb.run('DELETE FROM mention_processed_messages WHERE processed_at < ?', [Date.now() - 30 * 24 * 60 * 60 * 1000]);
        return mentionDb;
    })().catch(error => {
        storeReadyPromise = null;
        mentionDb = null;
        throw error;
    });
    return storeReadyPromise;
}

async function migrateLegacyMentionState() {
    if (!fs.existsSync(LEGACY_STATE_DIR)) return;
    const records = [];
    for (const file of fs.readdirSync(LEGACY_STATE_DIR).filter(file => /^\d+\.json$/.test(file))) {
        const guildId = file.slice(0, -5);
        const legacy = readJson(path.join(LEGACY_STATE_DIR, file), {});
        for (const [userId, row] of Object.entries(legacy.members || {})) {
            if (!row || typeof row !== 'object') continue;
            const startedAt = Number(row.penaltyStartedAt) || null;
            const until = Number(row.penaltyUntil) || null;
            records.push([guildId, userId, Number(row.count) || 0, row.warned ? 1 : 0, until,
                startedAt, row.penaltyRoleId || null, row.restoreRole ? 1 : 0, Number(row.retryAt) || null,
                1, startedAt && until ? Math.max(0, until - startedAt) : 8 * 60 * 60 * 1000, Date.now()]);
        }
    }
    if (!records.length) return;
    await mentionDb.transaction(async tx => {
        for (const row of records) {
            await tx.run(`INSERT OR IGNORE INTO mention_member_state
                (guild_id,user_id,mention_count,warned,penalty_until,penalty_started_at,penalty_role_id,restore_role,retry_at,penalty_applied,penalty_duration_ms,updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, row);
        }
    }, 'mention legacy migration');
    console.log(`[Mention] Imported ${records.length} legacy member records into SQLite.`);
}

function decodeMemberRecord(row) {
    if (!row) return { count: 0, warned: false, penaltyUntil: null, penaltyStartedAt: null, penaltyRoleId: null, restoreRole: false, retryAt: null };
    return { count: Number(row.mention_count) || 0, warned: Boolean(row.warned), penaltyUntil: Number(row.penalty_until) || null,
        penaltyStartedAt: Number(row.penalty_started_at) || null, penaltyRoleId: row.penalty_role_id || null,
        restoreRole: Boolean(row.restore_role), retryAt: Number(row.retry_at) || null,
        penaltyApplied: Boolean(row.penalty_applied), penaltyDurationMs: Number(row.penalty_duration_ms) || 8 * 60 * 60 * 1000 };
}

async function getMemberRecord(guildId, userId) {
    const db = await ensureMentionStore();
    return decodeMemberRecord(await db.get('SELECT * FROM mention_member_state WHERE guild_id=? AND user_id=?', [guildId, userId]));
}

async function saveMemberRecord(guildId, userId, record) {
    const db = await ensureMentionStore();
    await db.run(`INSERT INTO mention_member_state
        (guild_id,user_id,mention_count,warned,penalty_until,penalty_started_at,penalty_role_id,restore_role,retry_at,penalty_applied,penalty_duration_ms,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(guild_id,user_id) DO UPDATE SET
        mention_count=excluded.mention_count,warned=excluded.warned,penalty_until=excluded.penalty_until,
        penalty_started_at=excluded.penalty_started_at,penalty_role_id=excluded.penalty_role_id,
        restore_role=excluded.restore_role,retry_at=excluded.retry_at,penalty_applied=excluded.penalty_applied,
        penalty_duration_ms=excluded.penalty_duration_ms,updated_at=excluded.updated_at`,
        [guildId, userId, record.count || 0, record.warned ? 1 : 0, record.penaltyUntil || null,
            record.penaltyStartedAt || null, record.penaltyRoleId || null, record.restoreRole ? 1 : 0,
            record.retryAt || null, record.penaltyApplied === false ? 0 : 1, record.penaltyDurationMs || null, Date.now()]);
}

function parseColor(value) {
    const hex = String(value || '#5865f2').replace(/^#/, '').replace(/^0x/i, '');
    const color = Number.parseInt(hex, 16);
    return Number.isFinite(color) ? color : 0x5865f2;
}

function isBotOwner(user, member, botOwners = []) {
    const userId = String(user?.id || member?.user?.id || '');
    if (!userId) return false;
    if (botOwners.map(String).includes(userId)) return true;
    const ownerRoleIds = Array.isArray(global.BOT_OWNER_ROLES) ? global.BOT_OWNER_ROLES.map(String) : [];
    if (!ownerRoleIds.length) return false;
    const cachedRoles = member?.roles?.cache;
    if (cachedRoles?.some?.(role => ownerRoleIds.includes(String(role.id)))) return true;
    const rawRoles = member?.roles;
    return Array.isArray(rawRoles) && rawRoles.some(roleId => ownerRoleIds.includes(String(roleId)));
}

function roleLine(guild, roleId) {
    const role = roleId ? guild.roles.cache.get(roleId) : null;
    return role ? `<@&${roleId}>` : 'Not set';
}

function buildPanel(guild, client) {
    const settings = getGuildSettings(guild.id);
    const roleOverrides = Object.entries(settings.roleLimits)
        .filter(([, limit]) => Number.isInteger(limit) && limit > 0)
        .map(([roleId, limit]) => `• <@&${roleId}> — **${limit}** mentions`);
    const panel = new ContainerBuilder().setAccentColor(parseColor(colorManager.getColor?.()));
    const thumb = client?.user?.displayAvatarURL?.({ extension: 'png', size: 128 }) || guild.iconURL?.({ extension: 'png', size: 128 });
    const header = new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent('## Mention System Settings\nCounts mass mentions and applies configured penalties automatically.\nيشرح هذا القسم الإعدادات وآلية احتساب @here و@everyone وتطبيق العقوبة.'));
    if (thumb) header.setThumbnailAccessory(new ThumbnailBuilder().setURL(thumb).setDescription('Mention settings'));
    panel.addSectionComponents(header)
        .addSeparatorComponents(new SeparatorBuilder())
        .addTextDisplayComponents(new TextDisplayBuilder().setContent([
            `**Status :** ${settings.enabled ? 'Enabled' : 'Disabled'}`,
            `**Global Limit :** ${settings.generalLimit} mentions`,
            `**Sanction Role :** ${roleLine(guild, settings.sanctionRoleId)}`,
            `**Member Cooldown :** ${settings.cooldownHours} hours (starts when the role is removed)`,
            '**Role-Specific Limits :**',
            roleOverrides.length ? roleOverrides.join('\n') : 'None configured; the global limit applies.',
            '',
            'تُحسب كل رسالة تحتوي @here أو @everyone مرة واحدة. وإذا كان لدى العضو أكثر من رتبة لها حد خاص، يطبّق عليه الحد الأقل.'
        ].join('\n')))
        .addSeparatorComponents(new SeparatorBuilder());

    panel.addActionRowComponents(new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`${PREFIX}toggle`).setLabel(settings.enabled ? 'Disable System' : 'Enable System').setStyle(settings.enabled ? ButtonStyle.Danger : ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`${PREFIX}general_limit`).setLabel('Global Limit').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`${PREFIX}cooldown`).setLabel('Cooldown').setStyle(ButtonStyle.Secondary)
    ));
    panel.addActionRowComponents(new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`${PREFIX}sanction_role`).setLabel('Set Sanction Role').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`${PREFIX}role_limit`).setLabel('Set Role Limit').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`${PREFIX}remove_role_limit`).setLabel('Remove Role Limit').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`${PREFIX}refresh`).setLabel('Refresh').setStyle(ButtonStyle.Secondary)
    ));
    panel.addActionRowComponents(new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`${PREFIX}reset_mention`).setLabel('Reset mention').setStyle(ButtonStyle.Danger)
    ));
    panel.addSeparatorComponents(new SeparatorBuilder())
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${guild.name} • Mention System`));
    return { components: [panel], flags: MessageFlags.IsComponentsV2 };
}

async function execute(message, _args, { client, BOT_OWNERS = [] } = {}) {
    if (!message.guild) return;
    if (!isBotOwner(message.author, message.member, BOT_OWNERS)) return;
    await message.channel.send(buildPanel(message.guild, client));
}

function buildLimitModal(customId, title, inputId, label, placeholder, value) {
    const modal = new ModalBuilder().setCustomId(customId).setTitle(title);
    const input = new TextInputBuilder().setCustomId(inputId).setLabel(label)
        .setStyle(TextInputStyle.Short).setRequired(true).setMinLength(1).setMaxLength(5)
        .setPlaceholder(placeholder);
    if (value !== undefined && value !== null) input.setValue(String(value));
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    return modal;
}

async function safeUpdatePanel(interaction, client) {
    await interaction.update(buildPanel(interaction.guild, client));
}

function getEffectiveLimit(member, settings) {
    const candidates = [settings.generalLimit];
    for (const roleId of member.roles.cache.keys()) {
        const value = settings.roleLimits[roleId];
        if (Number.isInteger(value) && value > 0) candidates.push(value);
    }
    return Math.min(...candidates);
}

function getBotMember(guild, client) {
    return guild.members.me || guild.members.cache.get(client.user.id) || null;
}

function penaltyKey(guildId, userId) { return `${guildId}:${userId}`; }

async function imposePenalty(guild, member, client, record) {
    const role = guild.roles.cache.get(record.penaltyRoleId) || await guild.roles.fetch(record.penaltyRoleId).catch(() => null);
    if (!role || role.id === guild.id) return false;
    const botMember = getBotMember(guild, client);
    if (!botMember?.permissions.has('ManageRoles') || role.position >= botMember.roles.highest.position) {
        console.error(`[Mention] Bot cannot manage configured sanction role ${role.id} in ${guild.id}`);
        return false;
    }
    if (member.roles.cache.has(role.id)) {
        try {
            await member.roles.remove(role, 'Mention limit reached; temporary role restriction');
        } catch (error) {
            console.error(`[Mention] Failed removing sanction role from ${member.id}:`, error.message);
            return false;
        }
    }
    record.penaltyStartedAt = Date.now();
    record.penaltyUntil = record.penaltyStartedAt + (record.penaltyDurationMs || 8 * 60 * 60 * 1000);
    record.penaltyApplied = true;
    record.retryAt = null;
    await saveMemberRecord(guild.id, member.id, record);
    activePenaltyCache.set(penaltyKey(guild.id, member.id), { penaltyUntil: record.penaltyUntil, penaltyRoleId: record.penaltyRoleId });
    const expiresUnix = Math.floor(record.penaltyUntil / 1000);
    await member.send({ content: `**- تم وصولك للمت المنشنات في سيرفر: ${guild.name}\nوتم منعك من رول ${role.name} لين: <t:${expiresUnix}:F>**`, allowedMentions: { parse: [] } }).catch(error => console.warn(`[Mention] Unable to DM ${member.id}:`, error.message));
    return true;
}

async function notifyBotOwnersOfPenaltyFailure(guild, member, role, client) {
    const ownerIds = [...new Set((Array.isArray(global.BOT_OWNERS) ? global.BOT_OWNERS : []).map(String).filter(Boolean))];
    const content = `⚠️ تعذر تطبيق عقوبة Mention في سيرفر **${guild.name}**.\nالعضو: <@${member.id}> (${member.id})\nالرول: <@&${role.id}> (${role.name})\nيرجى مراجعة صلاحية Manage Roles وترتيب رتب البوت.`;
    await Promise.allSettled(ownerIds.map(async ownerId => {
        const owner = client.users.cache.get(ownerId) || await client.users.fetch(ownerId).catch(() => null);
        if (owner) await owner.send({ content, allowedMentions: { parse: [] } });
    }));
}

async function handleMassMention(message, client) {
    if (!message.guild || !message.mentions?.everyone || !message.author || message.author.bot) return;
    // Discord resolves @here/@everyone for us; do not tokenize or scan message.content.
    // Administrator is an aggregate permission, including permissions from assigned roles.
    if (message.member?.permissions?.has?.(PermissionsBitField.Flags.Administrator)) return;
    const guild = message.guild;
    const settings = getGuildSettings(guild.id);
    if (!settings.enabled || !settings.sanctionRoleId) return;
    if (message.webhookId) {
        await message.delete().catch(error => console.warn(`[Mention] Could not remove mass mention webhook message ${message.id}:`, error.message));
        await message.channel.send({ content: 'تم حذف منشن جماعي مرسل عبر Webhook؛ لا يمكن نسبته بأمان إلى عضو محدد.', allowedMentions: { parse: [] } }).catch(() => null);
        return;
    }

    const lockKey = `${guild.id}:${message.author.id}`;
    const previous = memberLocks.get(lockKey) || Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    memberLocks.set(lockKey, current);
    await previous;
    try {
        const member = message.member || await guild.members.fetch(message.author.id).catch(() => null);
        if (!member || member.user.bot || member.permissions?.has?.(PermissionsBitField.Flags.Administrator)) return;
        const role = guild.roles.cache.get(settings.sanctionRoleId);
        if (!role || role.id === guild.id) return;
        const db = await ensureMentionStore();
        let record = await getMemberRecord(guild.id, member.id);
        if (record.penaltyUntil && record.penaltyUntil > Date.now()) return;
        if (record.penaltyUntil && record.penaltyUntil <= Date.now()) {
            const finished = await finishPenalty(guild, member.id, record, client);
            if (!finished) {
                record.retryAt = record.retryAt || Date.now() + 60_000;
                await saveMemberRecord(guild.id, member.id, record);
                void scheduleNextExpiry(client);
                return;
            }
            record = await getMemberRecord(guild.id, member.id);
        }

        const limit = getEffectiveLimit(member, settings);
        const warningAt = Math.max(1, Math.floor(limit / 2));
        const result = await db.transaction(async tx => {
            const claim = await tx.run('INSERT OR IGNORE INTO mention_processed_messages(guild_id,message_id,processed_at) VALUES(?,?,?)', [guild.id, message.id, Date.now()]);
            if (!claim.changes) return { duplicate: true };
            const currentRecord = decodeMemberRecord(await tx.get('SELECT * FROM mention_member_state WHERE guild_id=? AND user_id=?', [guild.id, member.id]));
            if (currentRecord.penaltyUntil && currentRecord.penaltyUntil > Date.now()) return { active: true };
            currentRecord.count += 1;
            let penalty = false;
            if (currentRecord.count >= limit) {
                currentRecord.penaltyRoleId = role.id;
                currentRecord.restoreRole = member.roles.cache.has(role.id);
                currentRecord.penaltyStartedAt = null;
                currentRecord.penaltyDurationMs = settings.cooldownHours * 60 * 60 * 1000;
                currentRecord.penaltyUntil = Date.now() + currentRecord.penaltyDurationMs;
                currentRecord.penaltyApplied = false;
                currentRecord.count = limit;
                currentRecord.warned = true;
                currentRecord.retryAt = null;
                penalty = true;
            }
            const warn = !penalty && !currentRecord.warned && currentRecord.count >= warningAt;
            if (warn) currentRecord.warned = true;
            await tx.run(`INSERT INTO mention_member_state
                (guild_id,user_id,mention_count,warned,penalty_until,penalty_started_at,penalty_role_id,restore_role,retry_at,penalty_applied,penalty_duration_ms,updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(guild_id,user_id) DO UPDATE SET
                mention_count=excluded.mention_count,warned=excluded.warned,penalty_until=excluded.penalty_until,
                penalty_started_at=excluded.penalty_started_at,penalty_role_id=excluded.penalty_role_id,
                restore_role=excluded.restore_role,retry_at=excluded.retry_at,penalty_applied=excluded.penalty_applied,
                penalty_duration_ms=excluded.penalty_duration_ms,updated_at=excluded.updated_at`,
                [guild.id, member.id, currentRecord.count, currentRecord.warned ? 1 : 0, currentRecord.penaltyUntil || null,
                    currentRecord.penaltyStartedAt || null, currentRecord.penaltyRoleId || null, currentRecord.restoreRole ? 1 : 0,
                    currentRecord.retryAt || null, currentRecord.penaltyApplied === false ? 0 : 1,
                    currentRecord.penaltyDurationMs || null, Date.now()]);
            return { record: currentRecord, warn, penalty };
        }, 'mention count and message idempotency');
        if (result.duplicate || result.active) return;
        record = result.record;
        if (result.penalty) activePenaltyCache.set(penaltyKey(guild.id, member.id), { penaltyUntil: record.penaltyUntil, penaltyRoleId: record.penaltyRoleId, penaltyApplied: false });
        if (Date.now() - lastProcessedCleanupAt > 24 * 60 * 60 * 1000) {
            lastProcessedCleanupAt = Date.now();
            void db.run('DELETE FROM mention_processed_messages WHERE processed_at < ?', [Date.now() - 30 * 24 * 60 * 60 * 1000]).catch(error => console.error('[Mention] Idempotency cleanup failed:', error.message));
        }
        if (result.warn) {
            const remaining = Math.max(0, limit - record.count);
            await message.channel.send({ content: `**- <@${member.id}> متبقي لك ${remaining} منشن زيادة ويروح رول ${role.name} مؤقتًا**`, allowedMentions: { parse: [], users: [member.id], roles: [], repliedUser: false } }).catch(error => console.error('[Mention] Failed sending warning:', error.message));
            return;
        }
        if (result.penalty) {
            const removed = await imposePenalty(guild, member, client, record);
            if (!removed) {
                record.retryAt = Date.now() + 60_000;
                await saveMemberRecord(guild.id, member.id, record);
                void scheduleNextExpiry(client);
                await notifyBotOwnersOfPenaltyFailure(guild, member, role, client).catch(error => console.error('[Mention] Failed notifying bot owners:', error));
                return;
            }
            void scheduleNextExpiry(client).catch(error => console.error('[Mention] Expiry scheduling failed:', error));
            await message.channel.send({ content: `**- وصلت للمت المنشنات وتم سحب رول ${role.name} مؤقتًا لين: <t:${Math.floor(record.penaltyUntil / 1000)}:R>**`, allowedMentions: { parse: [] } }).catch(error => console.error('[Mention] Failed sending penalty notice:', error.message));
        }
    } catch (error) {
        console.error('[Mention] Message processing failed:', error);
    } finally {
        release();
        if (memberLocks.get(lockKey) === current) memberLocks.delete(lockKey);
    }
}

async function finishPenalty(guild, userId, record, client) {
    if (!record.penaltyUntil || record.penaltyUntil > Date.now() || record.penaltyApplied === false) return false;
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) {
        record.retryAt = Date.now() + 24 * 60 * 60 * 1000;
        await saveMemberRecord(guild.id, userId, record);
        return false;
    }
    if (record.restoreRole && record.penaltyRoleId) {
        const role = guild.roles.cache.get(record.penaltyRoleId) || await guild.roles.fetch(record.penaltyRoleId).catch(() => null);
        if (role) {
            const botMember = getBotMember(guild, client);
            if (!botMember?.permissions.has('ManageRoles') || role.position >= botMember.roles.highest.position) return false;
            if (!member.roles.cache.has(role.id)) {
                try { await member.roles.add(role, 'Mention restriction expired; restore original role'); }
                catch (error) { console.error(`[Mention] Failed restoring role for ${userId}:`, error.message); return false; }
            }
        }
    }
    await saveMemberRecord(guild.id, userId, { count: 0, warned: false, penaltyUntil: null, penaltyRoleId: null, restoreRole: false, retryAt: null, penaltyStartedAt: null, penaltyApplied: true, penaltyDurationMs: null });
    activePenaltyCache.delete(penaltyKey(guild.id, userId));
    const currentLimit = getEffectiveLimit(member, getGuildSettings(guild.id));
    await member.send({ content: `**- تم ارجاع رول ${guild.roles.cache.get(record.penaltyRoleId)?.name || 'الهير'} لك بعد انتهاء مدة اللمت، معك الحين: ${currentLimit} منشن هير**`, allowedMentions: { parse: [] } }).catch(() => null);
    return true;
}

async function enforceActivePenalty(guild, userId, record, client, reason, knownMember = null) {
    const member = knownMember || await guild.members.fetch(userId).catch(() => null);
    if (!member || member.user?.bot) return true;
    const role = guild.roles.cache.get(record.penaltyRoleId) || await guild.roles.fetch(record.penaltyRoleId).catch(() => null);
    const botMember = getBotMember(guild, client);
    if (!role || !botMember?.permissions.has('ManageRoles') || role.position >= botMember.roles.highest.position) return false;
    if (member.roles.cache.has(role.id)) {
        try { await member.roles.remove(role, reason); }
        catch (error) { console.error(`[Mention] Active penalty enforcement failed for ${userId}:`, error.message); return false; }
    }
    record.retryAt = null;
    await saveMemberRecord(guild.id, userId, record);
    return true;
}

async function reconcileGuild(guild, client) {
    const db = await ensureMentionStore();
    const rows = await db.all('SELECT * FROM mention_member_state WHERE guild_id=? AND penalty_until IS NOT NULL', [guild.id]);
    for (const row of rows) {
        const record = decodeMemberRecord(row);
        if (record.penaltyUntil <= Date.now()) {
            const done = await finishPenalty(guild, row.user_id, record, client);
            if (!done && !record.retryAt) { record.retryAt = Date.now() + 60_000; await saveMemberRecord(guild.id, row.user_id, record); }
        } else if (record.penaltyRoleId) {
            activePenaltyCache.set(penaltyKey(guild.id, row.user_id), { penaltyUntil: record.penaltyUntil, penaltyRoleId: record.penaltyRoleId });
            const member = record.penaltyApplied ? guild.members.cache.get(row.user_id) : await guild.members.fetch(row.user_id).catch(() => null);
            if (!record.penaltyApplied) {
                const applied = member ? await imposePenalty(guild, member, client, record) : false;
                if (!applied) { record.retryAt = Date.now() + 60_000; await saveMemberRecord(guild.id, row.user_id, record); }
            } else if (member && !await enforceActivePenalty(guild, row.user_id, record, client, 'Re-enforce active Mention restriction after restart', member)) {
                record.retryAt = Date.now() + 60_000;
                await saveMemberRecord(guild.id, row.user_id, record);
            }
        }
    }
}

async function reconcileMember(member, client) {
    if (!member?.guild || !member.id || member.user?.bot) return;
    const record = await getMemberRecord(member.guild.id, member.id);
    if (!record.penaltyUntil) return;
    if (record.penaltyUntil <= Date.now()) {
        const restored = await finishPenalty(member.guild, member.id, record, client);
        if (!restored && !record.retryAt) {
            record.retryAt = Date.now() + 60_000;
            await saveMemberRecord(member.guild.id, member.id, record);
        }
    } else if (record.penaltyRoleId) {
        activePenaltyCache.set(penaltyKey(member.guild.id, member.id), { penaltyUntil: record.penaltyUntil, penaltyRoleId: record.penaltyRoleId, penaltyApplied: record.penaltyApplied });
        if (!record.penaltyApplied) {
            const applied = await imposePenalty(member.guild, member, client, record);
            if (!applied) { record.retryAt = Date.now() + 60_000; await saveMemberRecord(member.guild.id, member.id, record); }
        } else await enforceActivePenalty(member.guild, member.id, record, client, 'Enforce active Mention restriction on member join', member);
    }
    void scheduleNextExpiry(client).catch(error => console.error('[Mention] Schedule update failed:', error));
}

async function processDuePenalties(client) {
    const db = await ensureMentionStore();
    const now = Date.now();
    const rows = await db.all('SELECT * FROM mention_member_state WHERE penalty_until IS NOT NULL AND COALESCE(retry_at,penalty_until)<=? LIMIT 100', [now]);
    for (const row of rows) {
        const guild = client.guilds.cache.get(row.guild_id);
        if (!guild) continue;
        const record = decodeMemberRecord(row);
        if (record.penaltyUntil > now) {
            activePenaltyCache.set(penaltyKey(guild.id, row.user_id), { penaltyUntil: record.penaltyUntil, penaltyRoleId: record.penaltyRoleId, penaltyApplied: record.penaltyApplied });
            if (!record.penaltyApplied) {
                const member = await guild.members.fetch(row.user_id).catch(() => null);
                const applied = member ? await imposePenalty(guild, member, client, record) : false;
                if (!applied) { record.retryAt = Date.now() + 60_000; await saveMemberRecord(row.guild_id, row.user_id, record); }
            } else {
                const enforced = await enforceActivePenalty(guild, row.user_id, record, client, 'Retry active Mention role restriction');
                if (!enforced) { record.retryAt = Date.now() + 60_000; await saveMemberRecord(row.guild_id, row.user_id, record); }
            }
        } else {
            const done = await finishPenalty(guild, row.user_id, record, client);
            if (!done && !record.retryAt) { record.retryAt = Date.now() + 60_000; await saveMemberRecord(row.guild_id, row.user_id, record); }
        }
    }
}

async function scheduleNextExpiry(client) {
    if (expiryTimer) clearTimeout(expiryTimer);
    const db = await ensureMentionStore();
    const row = await db.get('SELECT MIN(COALESCE(retry_at,penalty_until)) AS next_at FROM mention_member_state WHERE penalty_until IS NOT NULL');
    const nextAt = Number(row?.next_at);
    if (!Number.isFinite(nextAt)) { expiryTimer = null; return; }
    expiryTimer = setTimeout(async () => {
        expiryTimer = null;
        try { await processDuePenalties(client); }
        catch (error) { console.error('[Mention] Expiry processing failed:', error); }
        void scheduleNextExpiry(client).catch(error => console.error('[Mention] Could not schedule next expiry:', error));
    }, Math.max(250, nextAt - Date.now()));
    expiryTimer.unref?.();
}

async function handleMemberRoleUpdate(oldMember, newMember, client) {
    if (!newMember?.guild || !newMember.id || newMember.user?.bot) return;
    const record = activePenaltyCache.get(penaltyKey(newMember.guild.id, newMember.id));
    if (!record || record.penaltyUntil <= Date.now() || !record.penaltyRoleId) return;
    if (newMember.roles.cache.has(record.penaltyRoleId)) {
        const role = newMember.guild.roles.cache.get(record.penaltyRoleId);
        const botMember = getBotMember(newMember.guild, client);
        if (role && botMember?.permissions.has('ManageRoles') && role.position < botMember.roles.highest.position) {
            await newMember.roles.remove(role, 'Prevent re-adding restricted Mention role before expiry').catch(error => console.error(`[Mention] Role lock failed for ${newMember.id}:`, error.message));
        }
    }
}

async function handleMessageUpdate(oldMessage, newMessage, client) {
    if (oldMessage?.mentions?.everyone) return;
    const message = newMessage.partial ? await newMessage.fetch().catch(() => null) : newMessage;
    if (message) await handleMassMention(message, client);
}

async function initialize(client) {
    await ensureMentionStore();
    if (maintenanceStarted) return;
    maintenanceStarted = true;
    for (const guild of client.guilds.cache.values()) {
        await reconcileGuild(guild, client).catch(error => console.error(`[Mention] Reconciliation failed in ${guild.id}:`, error));
    }
    await processDuePenalties(client).catch(error => console.error('[Mention] Initial expiry processing failed:', error));
    await scheduleNextExpiry(client);
}

function registerInteractionHandler(client) {
    if (client.__mentionSystemRegistered) return;
    client.__mentionSystemRegistered = true;
    client.on('interactionCreate', interaction => {
        if (!interaction.customId?.startsWith(PREFIX)) return;
        void handleInteraction(interaction, { client, BOT_OWNERS: global.BOT_OWNERS || [] }).catch(async error => {
            console.error('[Mention] Interaction handler failed:', error);
            if (!interaction.replied && !interaction.deferred) {
                await interaction.reply({ content: 'حدث خطأ أثناء إعداد نظام Mention.', flags: MessageFlags.Ephemeral }).catch(() => null);
            }
        });
    });
}

async function handleInteraction(interaction, { client, BOT_OWNERS = [] }) {
    if (!interaction.guild) return;
    if (!isBotOwner(interaction.user, interaction.member, BOT_OWNERS)) {
        if (!interaction.replied && !interaction.deferred) await interaction.reply({ content: 'أمر Mention ولوحته متاحان لمالكي البوت فقط.', flags: MessageFlags.Ephemeral });
        return;
    }
    const action = interaction.customId.slice(PREFIX.length);
    const settings = getGuildSettings(interaction.guild.id);

    if (interaction.isModalSubmit()) {
        const raw = interaction.fields.getTextInputValue('mention_value').trim();
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 1 || value > 10000) {
            return interaction.reply({ content: 'أدخل رقمًا صحيحًا بين 1 و10000.', flags: MessageFlags.Ephemeral });
        }
        if (action === 'general_limit_modal') settings.generalLimit = value;
        else if (action === 'cooldown_modal') {
            if (value > 8760) return interaction.reply({ content: 'مدة المنع القصوى 8760 ساعة (سنة).', flags: MessageFlags.Ephemeral });
            settings.cooldownHours = value;
        } else if (action.startsWith('role_limit_modal_')) {
            const roleId = action.slice('role_limit_modal_'.length);
            if (!interaction.guild.roles.cache.has(roleId)) return interaction.reply({ content: 'الرول المحدد لم يعد موجودًا.', flags: MessageFlags.Ephemeral });
            settings.roleLimits[roleId] = value;
        } else return;
        saveGuildSettings(interaction.guild.id, settings);
        if (interaction.isFromMessage?.()) return interaction.update(buildPanel(interaction.guild, client));
        return interaction.reply({ ...buildPanel(interaction.guild, client), flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
    }

    if (interaction.isRoleSelectMenu()) {
        const selectedRoleId = interaction.values[0];
        if (action === 'sanction_role_select') {
            const role = interaction.guild.roles.cache.get(selectedRoleId);
            const botMember = getBotMember(interaction.guild, client);
            if (!role || role.id === interaction.guild.id || !botMember?.permissions.has('ManageRoles') || role.position >= botMember.roles.highest.position) {
                return interaction.reply({ content: 'لا يمكن للبوت إدارة هذه الرتبة. اختر رتبة أدنى من أعلى رتبة للبوت وتأكد من صلاحية Manage Roles.', flags: MessageFlags.Ephemeral });
            }
            if (!role.permissions.has(PermissionsBitField.Flags.MentionEveryone)) {
                try {
                    await role.setPermissions(role.permissions.bitfield | PermissionsBitField.Flags.MentionEveryone, 'Mention System: enable mass mentions on configured sanction role');
                } catch (error) {
                    console.error(`[Mention] Could not enable Mention Everyone on sanction role ${role.id}:`, error.message);
                    return interaction.reply({ content: 'تعذر منح صلاحية Mention Everyone لهذه الرتبة. تحقق من صلاحية Manage Roles وترتيب الرتب.', flags: MessageFlags.Ephemeral });
                }
            }
            settings.sanctionRoleId = selectedRoleId;
            saveGuildSettings(interaction.guild.id, settings);
            return safeUpdatePanel(interaction, client);
        }
        if (action === 'role_limit_select') {
            const role = interaction.guild.roles.cache.get(selectedRoleId);
            if (!role || role.id === interaction.guild.id) return interaction.reply({ content: 'اختر رتبة صالحة.', flags: MessageFlags.Ephemeral });
            return interaction.showModal(buildLimitModal(`${PREFIX}role_limit_modal_${role.id}`, 'Set Role-Specific Limit', 'mention_value', 'Maximum mass mentions', 'أدخل رقمًا مثل 2', settings.roleLimits[role.id] || settings.generalLimit));
        }
        if (action === 'remove_role_limit_select') {
            delete settings.roleLimits[selectedRoleId];
            saveGuildSettings(interaction.guild.id, settings);
            return safeUpdatePanel(interaction, client);
        }
        return;
    }

    if (!interaction.isButton()) return;
    if (action === 'reset_mention') {
        if (!settings.sanctionRoleId) return interaction.reply({ content: 'حدد Sanction Role أولًا؛ سيُستثنى هذا الرول من إزالة صلاحية Mention Everyone.', flags: MessageFlags.Ephemeral });
        return interaction.reply({
            content: `تأكيد التغيير: سيزيل البوت صلاحية Mention Everyone من كل الرتب القابلة للتعديل، ويضمن منحها للرول المحدد ${roleLine(interaction.guild, settings.sanctionRoleId)}. لن تتغير بقية الصلاحيات. الرتب المُدارة أو الأعلى من رتبة البوت قد لا يمكن تعديلها.`,
            components: [new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`${PREFIX}reset_mention_confirm`).setLabel('Confirm Reset').setStyle(ButtonStyle.Danger),
                new ButtonBuilder().setCustomId(`${PREFIX}reset_mention_cancel`).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
            )], flags: MessageFlags.Ephemeral
        });
    }
    if (action === 'reset_mention_cancel') return interaction.update({ content: 'تم إلغاء Reset mention؛ لم تتغير صلاحيات الرتب.', components: [] });
    if (action === 'reset_mention_confirm') {
        if (!settings.sanctionRoleId) return interaction.update({ content: 'لم يتغير شيء: لا يوجد Sanction Role محفوظ لاستثنائه.', components: [] });
        const botMember = getBotMember(interaction.guild, client);
        if (!botMember?.permissions.has('ManageRoles')) return interaction.update({ content: 'تعذر التغيير؛ البوت يحتاج صلاحية Manage Roles.', components: [] });
        await interaction.deferUpdate();
        let changed = 0, skipped = 0, failed = 0;
        let sanctionStatus = 'صلاحية المنشن موجودة مسبقًا.';
        const sanctionRole = interaction.guild.roles.cache.get(settings.sanctionRoleId);
        if (!sanctionRole) {
            failed++;
            sanctionStatus = 'تعذر العثور على رتبة العقوبة.';
        } else if (!sanctionRole.permissions.has(PermissionsBitField.Flags.MentionEveryone)) {
            if (sanctionRole.managed || sanctionRole.position >= botMember.roles.highest.position) {
                skipped++;
                sanctionStatus = 'تعذر منح الصلاحية لرتبة العقوبة بسبب إدارتها أو ترتيبها.';
            } else {
                try {
                    await sanctionRole.setPermissions(sanctionRole.permissions.bitfield | PermissionsBitField.Flags.MentionEveryone, 'Mention System Reset: enable Mention Everyone on configured sanction role');
                    changed++;
                    sanctionStatus = 'تم منح صلاحية المنشن لرتبة العقوبة.';
                } catch (error) {
                    failed++;
                    sanctionStatus = 'فشل منح صلاحية المنشن لرتبة العقوبة.';
                    console.error(`[Mention] Could not enable Mention Everyone on sanction role ${sanctionRole.id}:`, error.message);
                }
            }
        }
        const targets = [...interaction.guild.roles.cache.values()].filter(role => role.id !== settings.sanctionRoleId && !role.managed && role.permissions.has(PermissionsBitField.Flags.MentionEveryone));
        for (let i = 0; i < targets.length; i += 3) {
            const results = await Promise.allSettled(targets.slice(i, i + 3).map(async role => {
                if (role.position >= botMember.roles.highest.position) { skipped++; return; }
                const permissions = role.permissions.bitfield & ~PermissionsBitField.Flags.MentionEveryone;
                await role.setPermissions(permissions, 'Mention System Reset: remove Mention Everyone from all roles except configured sanction role');
                changed++;
            }));
            failed += results.filter(result => result.status === 'rejected').length;
        }
        return interaction.editReply({ content: `اكتمل Reset mention. تم تعديل ${changed} رتبة إجمالًا. ${sanctionStatus} تم تجاوز ${skipped} رتبة بسبب الإدارة أو ترتيب الرتب، وفشل تعديل ${failed} رتبة.`, components: [] });
    }
    if (action === 'toggle') {
        if (!settings.sanctionRoleId && !settings.enabled) return interaction.reply({ content: 'حدد رول العقوبة أولًا قبل تفعيل النظام.', flags: MessageFlags.Ephemeral });
        settings.enabled = !settings.enabled;
        saveGuildSettings(interaction.guild.id, settings);
        return safeUpdatePanel(interaction, client);
    }
    if (action === 'refresh') return safeUpdatePanel(interaction, client);
    if (action === 'general_limit') return interaction.showModal(buildLimitModal(`${PREFIX}general_limit_modal`, 'Set Global Limit', 'mention_value', 'Maximum mass mentions', 'أدخل رقمًا مثل 3', settings.generalLimit));
    if (action === 'cooldown') return interaction.showModal(buildLimitModal(`${PREFIX}cooldown_modal`, 'Set Cooldown', 'mention_value', 'Cooldown hours (1-8760)', 'أدخل عدد الساعات مثل 8', settings.cooldownHours));
    if (action === 'sanction_role') {
        const menu = new RoleSelectMenuBuilder().setCustomId(`${PREFIX}sanction_role_select`).setPlaceholder('اختر الرتبة التي تُسحب مؤقتًا').setMinValues(1).setMaxValues(1);
        return interaction.reply({ content: 'اختر رول العقوبة. يجب أن تكون رتبتها أدنى من أعلى رتبة للبوت.', components: [new ActionRowBuilder().addComponents(menu)], flags: MessageFlags.Ephemeral });
    }
    if (action === 'role_limit' || action === 'remove_role_limit') {
        const customId = action === 'role_limit' ? `${PREFIX}role_limit_select` : `${PREFIX}remove_role_limit_select`;
        const menu = new RoleSelectMenuBuilder().setCustomId(customId)
            .setPlaceholder(action === 'role_limit' ? 'اختر رولًا لتحديد حده الخاص' : 'اختر رولًا لحذف حده الخاص')
            .setMinValues(1).setMaxValues(1);
        return interaction.reply({ content: action === 'role_limit' ? 'اختر رولًا، ثم أدخل الحد الخاص به.' : 'اختر الرول الذي تريد حذف استثنائه.', components: [new ActionRowBuilder().addComponents(menu)], flags: MessageFlags.Ephemeral });
    }
}

module.exports = { name, aliases, execute, registerInteractionHandler, buildPanel, getEffectiveLimit, handleMassMention, handleMessageUpdate, handleMemberRoleUpdate, handleMemberJoin: reconcileMember, initialize, reconcileGuild };
