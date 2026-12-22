const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelSelectMenuBuilder,
    ChannelType,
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
const aliases = ['mt'];
const PREFIX = 'mention_';
const SETTINGS_PATH = path.join(getDataDir(), 'mentionSettings.json');
const LEGACY_STATE_DIR = path.join(getDataDir(), 'mentionState');
const memberLocks = new Map();
const settingsCache = new Map();
const activePenaltyCache = new Map();
let allSettingsLoaded = false;
let settingsWriteQueue = Promise.resolve();
let mentionDb = null;
let storeReadyPromise = null;
let lastProcessedCleanupAt = 0;
let maintenanceStarted = false;
let expiryTimer = null;
let dueProcessing = null;
let counterSweepTimer = null;

const RETRY_DELAY_MS = 60_000;
const ABSENT_MEMBER_RETRY_MS = 24 * 60 * 60 * 1000;
const MISSING_GUILD_RETRY_MS = 10 * 60_000;
const MAX_TIMER_MS = 24 * 24 * 60 * 60 * 1000;
const MAX_ROLE_LINES = 15;
const MAX_MANAGER_ROLES = 10;
const LIST_PAGE_SIZE = 8;
const RECONCILE_CONCURRENCY = 5;
const COUNTER_WINDOW_MS = 24 * 60 * 60 * 1000;
const COUNTER_SWEEP_MS = 30 * 60_000;
const PROCESSED_MESSAGE_RETENTION_MS = 24 * 60 * 60 * 1000;
const DELETE_WEBHOOK_MASS_MENTIONS = false;

function normalizeGuildSettings(saved) {
    const raw = saved && typeof saved === 'object' ? saved : {};
    return {
        enabled: raw.enabled === true,
        generalLimit: Number.isInteger(raw.generalLimit) && raw.generalLimit > 0 ? raw.generalLimit : 3,
        roleLimits: raw.roleLimits && typeof raw.roleLimits === 'object' ? { ...raw.roleLimits } : {},
        sanctionRoleId: typeof raw.sanctionRoleId === 'string' ? raw.sanctionRoleId : null,
        cooldownHours: Number.isFinite(raw.cooldownHours) && raw.cooldownHours > 0 ? raw.cooldownHours : 8,
        managerRoleIds: Array.isArray(raw.managerRoleIds)
            ? [...new Set(raw.managerRoleIds.filter(id => typeof id === 'string'))].slice(0, MAX_MANAGER_ROLES)
            : [],
        logChannelId: typeof raw.logChannelId === 'string' ? raw.logChannelId : null
    };
}

function cloneSettings(settings) {
    return {
        ...settings,
        roleLimits: { ...(settings.roleLimits || {}) },
        managerRoleIds: [...(settings.managerRoleIds || [])]
    };
}

function readJsonSync(filePath, fallback) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch (error) {
        console.error(`[Mention] Failed reading ${path.basename(filePath)}:`, error.message);
        try {
            if (fs.existsSync(filePath)) fs.copyFileSync(filePath, `${filePath}.corrupt-${Date.now()}`);
        } catch { /* best effort */ }
        return fallback;
    }
}

async function readJsonAsync(filePath, fallback) {
    try {
        const raw = await fsp.readFile(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch (error) {
        if (error?.code === 'ENOENT') return fallback;
        console.error(`[Mention] Failed reading ${path.basename(filePath)}:`, error.message);
        try {
            await fsp.copyFile(filePath, `${filePath}.corrupt-${Date.now()}`);
        } catch { /* best effort */ }
        return fallback;
    }
}

async function writeJsonAsync(filePath, value) {
    const temporaryPath = `${filePath}.tmp`;
    try {
        await fsp.mkdir(path.dirname(filePath), { recursive: true });
        await fsp.writeFile(temporaryPath, JSON.stringify(value, null, 2), 'utf8');
        await fsp.rename(temporaryPath, filePath);
        return true;
    } catch (error) {
        console.error(`[Mention] Failed writing ${path.basename(filePath)}:`, error.message);
        try { await fsp.unlink(temporaryPath); } catch { /* best effort */ }
        return false;
    }
}

async function loadAllSettingsToCache() {
    if (allSettingsLoaded) return;
    const all = await readJsonAsync(SETTINGS_PATH, {});
    for (const [guildId, saved] of Object.entries(all)) {
        settingsCache.set(guildId, normalizeGuildSettings(saved));
    }
    allSettingsLoaded = true;
}

function getGuildSettings(guildId) {
    if (settingsCache.has(guildId)) return cloneSettings(settingsCache.get(guildId));
    if (!allSettingsLoaded) {
        const all = readJsonSync(SETTINGS_PATH, {});
        for (const [id, saved] of Object.entries(all)) {
            settingsCache.set(id, normalizeGuildSettings(saved));
        }
        allSettingsLoaded = true;
        if (settingsCache.has(guildId)) return cloneSettings(settingsCache.get(guildId));
    }
    const normalized = normalizeGuildSettings({});
    settingsCache.set(guildId, normalized);
    return cloneSettings(normalized);
}

async function saveGuildSettings(guildId, settings) {
    const normalized = normalizeGuildSettings(settings);
    const previous = settingsCache.get(guildId);
    settingsCache.set(guildId, cloneSettings(normalized));
    allSettingsLoaded = true;

    const runWrite = async () => {
        const all = {};
        for (const [id, value] of settingsCache.entries()) {
            all[id] = normalizeGuildSettings(value);
        }
        all[guildId] = normalized;
        const ok = await writeJsonAsync(SETTINGS_PATH, all);
        if (!ok) {
            if (previous) settingsCache.set(guildId, cloneSettings(previous));
            else settingsCache.delete(guildId);
        }
        return ok;
    };

    const queued = settingsWriteQueue.then(runWrite, runWrite);
    settingsWriteQueue = queued.catch(() => false);
    return queued;
}

async function getMemberCachedOrFetch(guild, userId, { forceFetch = false } = {}) {
    if (!guild || !userId) return null;
    if (!forceFetch) {
        const cached = guild.members.cache.get(userId);
        if (cached) return cached;
    }
    return guild.members.fetch(userId).catch(() => null);
}

async function ensureMentionStore() {
    if (storeReadyPromise) return storeReadyPromise;
    storeReadyPromise = (async () => {
        await loadAllSettingsToCache();
        const database = require('../utils/database');
        await database.initializeDatabase();
        mentionDb = database.getDatabase();
        if (!mentionDb?.isInitialized || mentionDb.isDegraded) {
            throw new Error('Mention requires persistent SQLite; database is unavailable or degraded.');
        }
        await mentionDb.run(`CREATE TABLE IF NOT EXISTS mention_member_state (
            guild_id TEXT NOT NULL, user_id TEXT NOT NULL, mention_count INTEGER NOT NULL DEFAULT 0,
            warned INTEGER NOT NULL DEFAULT 0, penalty_until INTEGER, penalty_started_at INTEGER,
            penalty_role_id TEXT, restore_role INTEGER NOT NULL DEFAULT 0, retry_at INTEGER,
            penalty_applied INTEGER NOT NULL DEFAULT 1, penalty_duration_ms INTEGER, window_started_at INTEGER,
            updated_at INTEGER NOT NULL, PRIMARY KEY (guild_id, user_id)
        )`);
        const columns = await mentionDb.all('PRAGMA table_info(mention_member_state)');
        if (!columns.some(column => column.name === 'penalty_applied')) {
            await mentionDb.run('ALTER TABLE mention_member_state ADD COLUMN penalty_applied INTEGER NOT NULL DEFAULT 1');
        }
        if (!columns.some(column => column.name === 'penalty_duration_ms')) {
            await mentionDb.run('ALTER TABLE mention_member_state ADD COLUMN penalty_duration_ms INTEGER');
        }
        if (!columns.some(column => column.name === 'window_started_at')) {
            await mentionDb.run('ALTER TABLE mention_member_state ADD COLUMN window_started_at INTEGER');
        }
        await mentionDb.run('CREATE INDEX IF NOT EXISTS idx_mention_expiry ON mention_member_state(penalty_until, retry_at) WHERE penalty_until IS NOT NULL');
        await mentionDb.run('CREATE INDEX IF NOT EXISTS idx_mention_counter_sweep ON mention_member_state(window_started_at) WHERE penalty_until IS NULL AND mention_count > 0');
        await mentionDb.run(`CREATE TABLE IF NOT EXISTS mention_processed_messages (
            guild_id TEXT NOT NULL, message_id TEXT NOT NULL, processed_at INTEGER NOT NULL,
            PRIMARY KEY (guild_id, message_id)
        )`);
        await mentionDb.run('CREATE INDEX IF NOT EXISTS idx_mention_processed_time ON mention_processed_messages(processed_at)');
        await migrateLegacyMentionState();
        const now = Date.now();
        await mentionDb.run(
            'UPDATE mention_member_state SET window_started_at=? WHERE mention_count>0 AND penalty_until IS NULL AND window_started_at IS NULL',
            [now]
        );
        await mentionDb.run('DELETE FROM mention_processed_messages WHERE processed_at < ?', [now - PROCESSED_MESSAGE_RETENTION_MS]);
        lastProcessedCleanupAt = now;
        return mentionDb;
    })().catch(error => {
        storeReadyPromise = null;
        mentionDb = null;
        throw error;
    });
    return storeReadyPromise;
}

async function migrateLegacyMentionState() {
    let entries;
    try {
        entries = await fsp.readdir(LEGACY_STATE_DIR);
    } catch (error) {
        if (error?.code === 'ENOENT') return;
        throw error;
    }
    const records = [];
    for (const file of entries.filter(file => /^\d+\.json$/.test(file))) {
        const guildId = file.slice(0, -5);
        const legacy = await readJsonAsync(path.join(LEGACY_STATE_DIR, file), {});
        for (const [userId, row] of Object.entries(legacy.members || {})) {
            if (!row || typeof row !== 'object') continue;
            const startedAt = Number(row.penaltyStartedAt) || null;
            const until = Number(row.penaltyUntil) || null;
            records.push([
                guildId, userId, Number(row.count) || 0, row.warned ? 1 : 0, until,
                startedAt, row.penaltyRoleId || null, row.restoreRole ? 1 : 0, Number(row.retryAt) || null,
                1, startedAt && until ? Math.max(0, until - startedAt) : 8 * 60 * 60 * 1000, Date.now()
            ]);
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
    if (!row) {
        return {
            count: 0, warned: false, penaltyUntil: null, penaltyStartedAt: null,
            penaltyRoleId: null, restoreRole: false, retryAt: null, penaltyApplied: true,
            penaltyDurationMs: 8 * 60 * 60 * 1000, windowStartedAt: null
        };
    }
    return {
        count: Number(row.mention_count) || 0,
        warned: Boolean(row.warned),
        penaltyUntil: Number(row.penalty_until) || null,
        penaltyStartedAt: Number(row.penalty_started_at) || null,
        penaltyRoleId: row.penalty_role_id || null,
        restoreRole: Boolean(row.restore_role),
        retryAt: Number(row.retry_at) || null,
        penaltyApplied: Boolean(row.penalty_applied),
        penaltyDurationMs: Number(row.penalty_duration_ms) || 8 * 60 * 60 * 1000,
        windowStartedAt: Number(row.window_started_at) || null
    };
}

async function getMemberRecord(guildId, userId) {
    const db = await ensureMentionStore();
    return decodeMemberRecord(await db.get('SELECT * FROM mention_member_state WHERE guild_id=? AND user_id=?', [guildId, userId]));
}

const UPSERT_MEMBER_SQL = `INSERT INTO mention_member_state
    (guild_id,user_id,mention_count,warned,penalty_until,penalty_started_at,penalty_role_id,restore_role,retry_at,penalty_applied,penalty_duration_ms,window_started_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(guild_id,user_id) DO UPDATE SET
    mention_count=excluded.mention_count,warned=excluded.warned,penalty_until=excluded.penalty_until,
    penalty_started_at=excluded.penalty_started_at,penalty_role_id=excluded.penalty_role_id,
    restore_role=excluded.restore_role,retry_at=excluded.retry_at,penalty_applied=excluded.penalty_applied,
    penalty_duration_ms=excluded.penalty_duration_ms,window_started_at=excluded.window_started_at,updated_at=excluded.updated_at`;

function memberParams(guildId, userId, record) {
    return [
        guildId, userId, record.count || 0, record.warned ? 1 : 0, record.penaltyUntil || null,
        record.penaltyStartedAt || null, record.penaltyRoleId || null, record.restoreRole ? 1 : 0,
        record.retryAt || null, record.penaltyApplied === false ? 0 : 1, record.penaltyDurationMs || null,
        record.windowStartedAt || null, Date.now()
    ];
}

async function saveMemberRecord(guildId, userId, record) {
    const db = await ensureMentionStore();
    await db.run(UPSERT_MEMBER_SQL, memberParams(guildId, userId, record));
}

function clearedRecord() {
    return {
        count: 0, warned: false, penaltyUntil: null, penaltyRoleId: null, restoreRole: false,
        retryAt: null, penaltyStartedAt: null, penaltyApplied: true, penaltyDurationMs: null, windowStartedAt: null
    };
}

function isWindowExpired(record, now = Date.now()) {
    return !record.penaltyUntil && record.count > 0 && Boolean(record.windowStartedAt) && now - record.windowStartedAt >= COUNTER_WINDOW_MS;
}

function pruneExpiredPenaltyCache(now = Date.now()) {
    let removed = 0;
    for (const [key, entry] of activePenaltyCache.entries()) {
        if (!entry || !entry.penaltyUntil || entry.penaltyUntil <= now) {
            activePenaltyCache.delete(key);
            removed++;
        }
    }
    return removed;
}

async function acquireMemberLock(lockKey) {
    const previous = memberLocks.get(lockKey) || Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    memberLocks.set(lockKey, current);
    await previous;
    return () => {
        release();
        if (memberLocks.get(lockKey) === current) memberLocks.delete(lockKey);
    };
}

function parseColor(value) {
    if (Number.isInteger(value) && value >= 0 && value <= 0xffffff) return value;
    const hex = String(value || '#5865f2').replace(/^#/, '').replace(/^0x/i, '');
    const color = /^[0-9a-f]{1,6}$/i.test(hex) ? Number.parseInt(hex, 16) : NaN;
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

function pruneDeletedReferences(guild) {
    if (!guild?.roles?.cache || guild.roles.cache.size <= 1) return;
    const settings = getGuildSettings(guild.id);
    let changed = false;
    for (const roleId of Object.keys(settings.roleLimits)) {
        if (!guild.roles.cache.has(roleId)) { delete settings.roleLimits[roleId]; changed = true; }
    }
    const managers = settings.managerRoleIds.filter(roleId => guild.roles.cache.has(roleId));
    if (managers.length !== settings.managerRoleIds.length) { settings.managerRoleIds = managers; changed = true; }
    if (changed) void saveGuildSettings(guild.id, settings);
}

function memberRoleIds(member) {
    const roles = member?.roles;
    if (roles?.cache) return [...roles.cache.keys()];
    return Array.isArray(roles) ? roles.map(String) : [];
}

function isMentionManager(member, settings) {
    if (!settings.managerRoleIds.length) return false;
    const ids = memberRoleIds(member);
    return settings.managerRoleIds.some(roleId => ids.includes(roleId));
}

function buildPanel(guild, client) {
    const settings = getGuildSettings(guild.id);
    const limits = Object.entries(settings.roleLimits).filter(([, limit]) => Number.isInteger(limit) && limit > 0);
    const roleOverrides = limits.slice(0, MAX_ROLE_LINES).map(([roleId, limit]) =>
        `• ${guild.roles.cache.has(roleId) ? `<@&${roleId}>` : `deleted role (${roleId})`} — **${limit}** mentions`);
    if (limits.length > MAX_ROLE_LINES) roleOverrides.push(`… and ${limits.length - MAX_ROLE_LINES} more`);
    const managers = settings.managerRoleIds.filter(roleId => guild.roles.cache.has(roleId)).map(roleId => `<@&${roleId}>`);
    const logChannel = settings.logChannelId ? `<#${settings.logChannelId}>` : 'Not set';
    const panel = new ContainerBuilder().setAccentColor(parseColor(colorManager.getColor?.()));
    const thumb = client?.user?.displayAvatarURL?.({ extension: 'png', size: 128 }) || guild.iconURL?.({ extension: 'png', size: 128 });
    const headerText = new TextDisplayBuilder().setContent('## Mention System Settings\nCounts mass mentions and applies configured penalties automatically.\nيشرح هذا القسم الإعدادات وآلية احتساب @here و@everyone وتطبيق العقوبة.');
    if (thumb) {
        panel.addSectionComponents(new SectionBuilder().addTextDisplayComponents(headerText)
            .setThumbnailAccessory(new ThumbnailBuilder().setURL(thumb).setDescription('Mention settings')));
    } else panel.addTextDisplayComponents(headerText);
    panel.addSeparatorComponents(new SeparatorBuilder())
        .addTextDisplayComponents(new TextDisplayBuilder().setContent([
            `**Status :** ${settings.enabled ? 'Enabled' : 'Disabled'}`,
            `**Global Limit :** ${settings.generalLimit} mentions`,
            `**Sanction Role :** ${roleLine(guild, settings.sanctionRoleId)}`,
            `**Managers :** ${managers.length ? managers.join(' ') : 'Not set'}`,
            `**Log Channel :** ${logChannel}`,
            `**Member Cooldown :** ${settings.cooldownHours} hours (starts when the role is removed)`,
            '**Counter Window :** 24 hours (starts with the first counted mention)',
            '**Role-Specific Limits :**',
            roleOverrides.length ? roleOverrides.join('\n') : 'None configured; the global limit applies.',
            '',
            'يتصفّر عداد كل عضو تلقائيًا بعد 24 ساعة من أول منشن، ولا يتأثر العضو الذي تحت عقوبة. يستخدم المسؤولون الأوامر: mention reset و mention all و mention status.',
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
        new ButtonBuilder().setCustomId(`${PREFIX}manager_roles`).setLabel('Set Managers').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`${PREFIX}log_channel`).setLabel('Set Log Channel').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`${PREFIX}reset_mention`).setLabel('Reset mention').setStyle(ButtonStyle.Danger)
    ));
    panel.addSeparatorComponents(new SeparatorBuilder())
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${guild.name} • Mention System`));
    return { components: [panel], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}

function buildCard(guild, { title, description = '', fields = [], body = [], accent = null, rows = [], footer = 'Mention System' }) {
    const container = new ContainerBuilder().setAccentColor(accent ?? parseColor(colorManager.getColor?.()));
    const icon = guild.iconURL?.({ extension: 'png', size: 128 });
    const head = new TextDisplayBuilder().setContent(`## ${title}${description ? `\n${description}` : ''}`);
    if (icon) {
        container.addSectionComponents(new SectionBuilder().addTextDisplayComponents(head)
            .setThumbnailAccessory(new ThumbnailBuilder().setURL(icon).setDescription(guild.name)));
    } else container.addTextDisplayComponents(head);
    const lines = fields.map(([label, value]) => `**${label} :** ${value}`);
    if (body.length) lines.push(...(lines.length ? [''] : []), ...body);
    if (lines.length) container.addSeparatorComponents(new SeparatorBuilder()).addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')));
    for (const row of rows) container.addActionRowComponents(row);
    container.addSeparatorComponents(new SeparatorBuilder()).addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${guild.name} • ${footer}`));
    return { components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}

async function sendMentionLog(guild, client, card, channelId = null) {
    try {
        const targetId = channelId || getGuildSettings(guild.id).logChannelId;
        if (!targetId) return false;
        const channel = guild.channels.cache.get(targetId) || await guild.channels.fetch(targetId).catch(() => null);
        if (!channel?.isTextBased?.()) return false;
        const botMember = getBotMember(guild, client);
        if (!botMember || !channel.permissionsFor(botMember)?.has(['ViewChannel', 'SendMessages'])) return false;
        await channel.send(buildCard(guild, { ...card, footer: 'Mention Log' }));
        return true;
    } catch (error) {
        console.warn(`[Mention] Log message failed in ${guild.id}:`, error.message);
        return false;
    }
}

async function respond(message, payload) {
    return message.reply({ ...payload, allowedMentions: { parse: [], repliedUser: false } })
        .catch(() => message.channel.send(payload).catch(() => null));
}

function buildHelpCard(guild, note = null) {
    return buildCard(guild, {
        title: 'Mention Commands',
        description: note || 'أوامر إدارة نظام المنشن المتاحة للمسؤولين.',
        fields: [
            ['Reset', '`mention reset @member` — تصفير عداد العضو وفك عقوبته'],
            ['All', '`mention all` — قائمة الأعضاء المقيّدين حاليًا'],
            ['Status', '`mention status @member` — عرض عداد العضو وحالته']
        ],
        accent: 0x5865f2
    });
}

const SUBCOMMANDS = {
    reset: ['reset', 'ريست', 'تصفير'],
    all: ['all', 'list', 'الكل', 'قائمة'],
    status: ['status', 'info', 'حالة']
};

function resolveSubcommand(token) {
    const word = String(token || '').toLowerCase();
    return Object.keys(SUBCOMMANDS).find(key => SUBCOMMANDS[key].includes(word)) || null;
}

function parseTargetId(raw) {
    const text = String(raw || '');
    const match = /^<@!?(\d{17,20})>$/.exec(text) || /^(\d{17,20})$/.exec(text);
    return match ? match[1] : null;
}

async function resetMember(guild, userId, client) {
    const record = await getMemberRecord(guild.id, userId);
    const previousCount = isWindowExpired(record) ? 0 : record.count;
    if (!record.penaltyUntil && !record.count) return { status: 'clean', previousCount: 0, hadPenalty: false };
    if (!record.penaltyUntil) {
        await saveMemberRecord(guild.id, userId, clearedRecord());
        return { status: 'reset', previousCount, hadPenalty: false };
    }
    const member = await getMemberCachedOrFetch(guild, userId);
    const expired = { ...record, penaltyUntil: Date.now() - 1 };
    if (!member) {
        if (record.restoreRole && record.penaltyApplied !== false) {
            await deferRetry(guild.id, userId, expired, ABSENT_MEMBER_RETRY_MS);
            return { status: 'pending', previousCount, hadPenalty: true };
        }
        await saveMemberRecord(guild.id, userId, clearedRecord());
        activePenaltyCache.delete(penaltyKey(guild.id, userId));
        return { status: 'reset', previousCount, hadPenalty: true };
    }
    if (!await finishPenalty(guild, userId, expired, client, { manual: true, knownMember: member })) {
        return { status: 'failed', previousCount, hadPenalty: true };
    }
    return { status: 'reset', previousCount, hadPenalty: true };
}

async function runResetCommand(message, client, parts, settings, owner) {
    const guild = message.guild;
    const targetId = parseTargetId(parts[1]);
    if (!targetId) return respond(message, buildHelpCard(guild, 'حدد العضو بمنشن أو ID مثل: mention reset @member'));
    if (targetId === client.user.id) return respond(message, buildHelpCard(guild, 'لا يمكن تصفير عداد البوت.'));
    if (targetId === message.author.id && !owner) {
        return respond(message, buildCard(guild, { title: 'Reset Denied', description: 'لا يمكنك تصفير عداد نفسك؛ اطلب من مسؤول آخر.', accent: 0xe74c3c }));
    }
    const release = await acquireMemberLock(`${guild.id}:${targetId}`);
    let outcome;
    try { outcome = await resetMember(guild, targetId, client); }
    finally { release(); }
    void scheduleNextExpiry(client).catch(error => console.error('[Mention] Schedule update failed:', error));

    const target = await getMemberCachedOrFetch(guild, targetId);
    const limit = target ? getEffectiveLimit(target, settings) : settings.generalLimit;
    const by = `<@${message.author.id}>`;
    if (outcome.status === 'clean') {
        return respond(message, buildCard(guild, { title: 'Nothing to Reset', description: 'هذا العضو ليس لديه عداد أو عقوبة حاليًا.', fields: [['Member', `<@${targetId}>`]], accent: 0x95a5a6 }));
    }
    if (outcome.status === 'failed') {
        return respond(message, buildCard(guild, {
            title: 'Reset Failed', description: 'تعذر إرجاع الرول؛ تحقق من صلاحية Manage Roles وترتيب رتبة البوت.',
            fields: [['Member', `<@${targetId}>`]], accent: 0xe74c3c
        }));
    }
    const pending = outcome.status === 'pending';
    const card = {
        title: pending ? 'Reset Pending' : 'Mention Reset',
        description: pending
            ? 'العضو خارج السيرفر؛ سيُرجَّع له الرول ويُصفَّر عداده عند عودته.'
            : `تم تصفير عداد العضو${outcome.hadPenalty ? ' وفك عقوبته.' : '.'}`,
        fields: [
            ['Member', `<@${targetId}>`],
            ['Previous Counter', `${outcome.previousCount} / ${limit}`],
            ['Penalty', outcome.hadPenalty ? (pending ? 'Removed on return' : 'Removed') : 'None'],
            ['By', by]
        ],
        accent: pending ? 0xe67e22 : 0x3498db
    };
    void sendMentionLog(guild, client, card);
    return respond(message, buildCard(guild, card));
}

async function runStatusCommand(message, client, parts, settings) {
    const guild = message.guild;
    const targetId = parts[1] ? parseTargetId(parts[1]) : message.author.id;
    if (!targetId) return respond(message, buildHelpCard(guild, 'حدد العضو بمنشن أو ID مثل: mention status @member'));
    const [target, record] = await Promise.all([
        getMemberCachedOrFetch(guild, targetId),
        getMemberRecord(guild.id, targetId)
    ]);
    const now = Date.now();
    const limit = target ? getEffectiveLimit(target, settings) : settings.generalLimit;
    const count = isWindowExpired(record, now) ? 0 : record.count;
    let penalty = 'None';
    if (record.penaltyUntil) {
        penalty = record.penaltyUntil > now
            ? `${record.penaltyApplied ? 'Active' : 'Pending'} until <t:${Math.floor(record.penaltyUntil / 1000)}:R>`
            : 'Restoring role';
    }
    const windowText = !record.penaltyUntil && count > 0 && record.windowStartedAt
        ? `Resets <t:${Math.floor((record.windowStartedAt + COUNTER_WINDOW_MS) / 1000)}:R>`
        : 'Not running';
    return respond(message, buildCard(guild, {
        title: 'Mention Status',
        description: 'حالة العضو الحالية في نظام المنشن.',
        fields: [
            ['Member', `<@${targetId}>${target ? '' : ' (left server)'}`],
            ['Counter', `${count} / ${limit}`],
            ['Window', windowText],
            ['Penalty', penalty]
        ],
        accent: 0x5865f2
    }));
}

async function buildRestrictedList(guild, client, page = 0) {
    const db = await ensureMentionStore();
    const now = Date.now();
    const totalRow = await db.get('SELECT COUNT(*) AS total FROM mention_member_state WHERE guild_id=? AND penalty_until IS NOT NULL', [guild.id]);
    const totalRestricted = Number(totalRow?.total) || 0;
    const pages = Math.max(1, Math.ceil(totalRestricted / LIST_PAGE_SIZE));
    const current = Math.min(Math.max(0, Number.isInteger(page) ? page : 0), pages - 1);
    const offset = current * LIST_PAGE_SIZE;

    const [rows, counting] = await Promise.all([
        db.all(
            'SELECT user_id, penalty_until, penalty_applied FROM mention_member_state WHERE guild_id=? AND penalty_until IS NOT NULL ORDER BY penalty_until ASC LIMIT ? OFFSET ?',
            [guild.id, LIST_PAGE_SIZE, offset]
        ),
        db.get(
            'SELECT COUNT(*) AS total FROM mention_member_state WHERE guild_id=? AND penalty_until IS NULL AND mention_count>0 AND window_started_at>?',
            [guild.id, now - COUNTER_WINDOW_MS]
        )
    ]);

    const body = rows.map((row, index) => {
        const until = Number(row.penalty_until);
        const state = until <= now ? 'Restoring' : (row.penalty_applied ? 'Active' : 'Pending');
        return `**${offset + index + 1} .** <@${row.user_id}> • **State :** ${state} • **Until :** <t:${Math.floor(until / 1000)}:R>`;
    });
    if (!body.length) body.push('لا يوجد أعضاء مقيّدون حاليًا.');
    const nav = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`${PREFIX}all_page_${current - 1}`).setLabel('Previous').setStyle(ButtonStyle.Secondary).setDisabled(current === 0),
        new ButtonBuilder().setCustomId(`${PREFIX}all_page_${current}`).setLabel('Refresh').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`${PREFIX}all_page_${current + 1}`).setLabel('Next').setStyle(ButtonStyle.Secondary).setDisabled(current >= pages - 1)
    );
    return buildCard(guild, {
        title: 'Restricted Members',
        description: 'الأعضاء الذين سُحب منهم رول المنشن مؤقتًا حاليًا.',
        fields: [['Restricted', String(totalRestricted)], ['Counting', String(counting?.total || 0)], ['Page', `${current + 1} / ${pages}`]],
        body,
        rows: [nav],
        accent: 0xe74c3c
    });
}

async function execute(message, args = [], { client, BOT_OWNERS = [] } = {}) {
    if (!message.guild) return;
    const settings = getGuildSettings(message.guild.id);
    const owner = isBotOwner(message.author, message.member, BOT_OWNERS);
    if (!owner && !isMentionManager(message.member, settings)) return;
    const parts = (Array.isArray(args) ? args : []).map(String).filter(Boolean);
    if (!parts.length) {
        pruneDeletedReferences(message.guild);
        if (owner) return message.channel.send(buildPanel(message.guild, client));
        return respond(message, buildHelpCard(message.guild));
    }
    const sub = resolveSubcommand(parts[0]);
    if (!sub) return respond(message, buildHelpCard(message.guild));
    try {
        if (sub === 'reset') return await runResetCommand(message, client, parts, settings, owner);
        if (sub === 'all') return await respond(message, await buildRestrictedList(message.guild, client, 0));
        return await runStatusCommand(message, client, parts, settings);
    } catch (error) {
        console.error(`[Mention] Subcommand "${sub}" failed:`, error);
        await respond(message, buildCard(message.guild, { title: 'Mention Error', description: 'حدث خطأ أثناء تنفيذ الأمر؛ حاول مرة أخرى.', accent: 0xe74c3c })).catch(() => null);
    }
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

function makeCustomId(action, panelMessageId = null) {
    return `${PREFIX}${action}${panelMessageId ? `:${panelMessageId}` : ''}`;
}

function parseCustomId(customId) {
    const [action, panelMessageId] = String(customId).slice(PREFIX.length).split(':');
    return { action, panelMessageId: /^\d{17,20}$/.test(panelMessageId || '') ? panelMessageId : null };
}

function isComponentsV2Message(message) {
    return Boolean(message?.flags?.has?.(MessageFlags.IsComponentsV2));
}

async function refreshPanelMessage(interaction, client, panelMessageId) {
    if (!panelMessageId) return false;
    try {
        const channel = interaction.channel || await client.channels.fetch(interaction.channelId);
        await channel.messages.edit(panelMessageId, buildPanel(interaction.guild, client));
        return true;
    } catch (error) {
        console.warn(`[Mention] Could not refresh panel message ${panelMessageId}:`, error.message);
        return false;
    }
}

async function safeUpdatePanel(interaction, client, panelMessageId = null, confirmation = '✅ تم حفظ التغيير.') {
    if (isComponentsV2Message(interaction.message)) {
        return interaction.update(buildPanel(interaction.guild, client));
    }
    await interaction.update({ content: confirmation, components: [], allowedMentions: { parse: [] } });
    if (!await refreshPanelMessage(interaction, client, panelMessageId)) {
        await interaction.followUp({ content: 'تم الحفظ، لكن تعذر تحديث اللوحة تلقائيًا؛ اضغط Refresh في اللوحة.', flags: MessageFlags.Ephemeral }).catch(() => null);
    }
}

function getEffectiveLimit(member, settings, extraRoleIds = []) {
    const candidates = [settings.generalLimit];
    const cachedRoleKeys = member?.roles?.cache ? member.roles.cache.keys() : [];
    const roleIds = new Set([...cachedRoleKeys, ...extraRoleIds]);
    for (const roleId of roleIds) {
        const value = settings.roleLimits[roleId];
        if (Number.isInteger(value) && value > 0) candidates.push(value);
    }
    return Math.min(...candidates);
}

function getBotMember(guild, client) {
    return guild.members.me || guild.members.cache.get(client.user.id) || null;
}

function canBotManageRole(guild, client, role) {
    if (!role || role.id === guild.id) return false;
    const botMember = getBotMember(guild, client);
    return Boolean(botMember?.permissions.has('ManageRoles') && role.position < botMember.roles.highest.position);
}

function penaltyKey(guildId, userId) { return `${guildId}:${userId}`; }

async function imposePenalty(guild, member, client, record) {
    const role = await resolveRole(guild, record.penaltyRoleId);
    if (!role || role.id === guild.id) return false;
    if (!canBotManageRole(guild, client, role)) {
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
    await member.send({ content: `**- تم وصولك للمت المنشنات في سيرفر : ${guild.name}\nوتم منعك من رول المنشن : ${role.name} الين : <t:${expiresUnix}:F>**`, allowedMentions: { parse: [] } }).catch(error => console.warn(`[Mention] Unable to DM ${member.id}:`, error.message));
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
    if (!message.guild || !message.mentions?.everyone || !message.author) return;
    if (message.author.bot && !(message.webhookId && DELETE_WEBHOOK_MASS_MENTIONS)) return;
    if (message.member?.permissions?.has?.(PermissionsBitField.Flags.Administrator)) return;

    const nowMs = Date.now();
    const cachedPenalty = activePenaltyCache.get(penaltyKey(message.guild.id, message.author.id));
    if (cachedPenalty && cachedPenalty.penaltyUntil > nowMs) return;

    const guild = message.guild;
    const settings = getGuildSettings(guild.id);
    if (!settings.enabled || !settings.sanctionRoleId) return;
    if (message.webhookId) {
        await message.delete().catch(error => console.warn(`[Mention] Could not remove mass mention webhook message ${message.id}:`, error.message));
        await message.channel.send({ content: 'تم حذف منشن جماعي مرسل عبر Webhook؛ لا يمكن نسبته بأمان إلى عضو محدد.', allowedMentions: { parse: [] } }).catch(() => null);
        return;
    }

    const releaseLock = await acquireMemberLock(`${guild.id}:${message.author.id}`);
    try {
        const member = message.member || await getMemberCachedOrFetch(guild, message.author.id);
        if (!member || member.user.bot || member.permissions?.has?.(PermissionsBitField.Flags.Administrator)) return;
        const role = guild.roles.cache.get(settings.sanctionRoleId);
        if (!role || role.id === guild.id) return;
        const db = await ensureMentionStore();
        let record = await getMemberRecord(guild.id, member.id);
        const currentNow = Date.now();
        if (record.penaltyUntil && record.penaltyUntil > currentNow) {
            activePenaltyCache.set(penaltyKey(guild.id, member.id), { penaltyUntil: record.penaltyUntil, penaltyRoleId: record.penaltyRoleId, penaltyApplied: record.penaltyApplied });
            return;
        }
        if (record.penaltyUntil && record.penaltyUntil <= currentNow) {
            const finished = await finishPenalty(guild, member.id, record, client, { knownMember: member });
            if (!finished) {
                await ensureRetry(guild.id, member.id, record);
                void scheduleNextExpiry(client).catch(error => console.error('[Mention] Schedule update failed:', error));
                return;
            }
            record = await getMemberRecord(guild.id, member.id);
        }

        const limit = getEffectiveLimit(member, settings);
        const warningAt = Math.max(1, Math.floor(limit / 2));
        const result = await db.transaction(async tx => {
            const txNow = Date.now();
            const claim = await tx.run('INSERT OR IGNORE INTO mention_processed_messages(guild_id,message_id,processed_at) VALUES(?,?,?)', [guild.id, message.id, txNow]);
            if (!claim.changes) return { duplicate: true };
            const currentRecord = decodeMemberRecord(await tx.get('SELECT * FROM mention_member_state WHERE guild_id=? AND user_id=?', [guild.id, member.id]));
            if (currentRecord.penaltyUntil && currentRecord.penaltyUntil > txNow) return { active: true, record: currentRecord };
            if (isWindowExpired(currentRecord, txNow)) { currentRecord.count = 0; currentRecord.warned = false; currentRecord.windowStartedAt = null; }
            if (currentRecord.count === 0 || !currentRecord.windowStartedAt) currentRecord.windowStartedAt = txNow;
            currentRecord.count += 1;
            let penalty = false;
            if (currentRecord.count >= limit) {
                currentRecord.penaltyRoleId = role.id;
                currentRecord.restoreRole = member.roles.cache.has(role.id);
                currentRecord.penaltyStartedAt = null;
                currentRecord.penaltyDurationMs = settings.cooldownHours * 60 * 60 * 1000;
                currentRecord.penaltyUntil = txNow + currentRecord.penaltyDurationMs;
                currentRecord.penaltyApplied = false;
                currentRecord.count = limit;
                currentRecord.warned = true;
                currentRecord.retryAt = null;
                penalty = true;
            }
            const warn = !penalty && !currentRecord.warned && currentRecord.count >= warningAt;
            if (warn) currentRecord.warned = true;
            await tx.run(UPSERT_MEMBER_SQL, memberParams(guild.id, member.id, currentRecord));
            return { record: currentRecord, warn, penalty };
        }, 'mention count and message idempotency');

        if (result.duplicate) return;
        if (result.active) {
            if (result.record?.penaltyUntil) {
                activePenaltyCache.set(penaltyKey(guild.id, member.id), {
                    penaltyUntil: result.record.penaltyUntil,
                    penaltyRoleId: result.record.penaltyRoleId,
                    penaltyApplied: result.record.penaltyApplied
                });
            }
            return;
        }
        record = result.record;
        if (result.penalty) activePenaltyCache.set(penaltyKey(guild.id, member.id), { penaltyUntil: record.penaltyUntil, penaltyRoleId: record.penaltyRoleId, penaltyApplied: false });
        if (Date.now() - lastProcessedCleanupAt > PROCESSED_MESSAGE_RETENTION_MS) {
            lastProcessedCleanupAt = Date.now();
            void db.run('DELETE FROM mention_processed_messages WHERE processed_at < ?', [Date.now() - PROCESSED_MESSAGE_RETENTION_MS]).catch(error => console.error('[Mention] Idempotency cleanup failed:', error.message));
        }
        if (result.warn) {
            const remaining = Math.max(0, limit - record.count);
            await message.channel.send({ content: `**- <@${member.id}> متبقي لك ${remaining} منشن زيادة ويروح رول ${role.name} مؤقتًا**`, allowedMentions: { parse: [], users: [member.id], roles: [], repliedUser: false } }).catch(error => console.error('[Mention] Failed sending warning:', error.message));
            void sendMentionLog(guild, client, {
                title: 'Mention Warning', description: 'تحذير : العضو اقترب من حد المنشن.', accent: 0xf1c40f,
                fields: [['Member', `<@${member.id}>`], ['Counter', `${record.count} / ${limit}`], ['Channel', `<#${message.channelId}>`]]
            });
            return;
        }
        if (result.penalty) {
            const removed = await imposePenalty(guild, member, client, record);
            if (!removed) {
                await deferRetry(guild.id, member.id, record);
                void scheduleNextExpiry(client).catch(error => console.error('[Mention] Schedule update failed:', error));
                void sendMentionLog(guild, client, {
                    title: 'Mention Penalty Failed', description: 'تعذر تطبيق العقوبة؛ راجع صلاحيات البوت وترتيب الرتب.', accent: 0xe67e22,
                    fields: [['Member', `<@${member.id}>`], ['Counter', `${record.count} / ${limit}`], ['Role', `<@&${role.id}>`], ['Retry', 'Every minute']]
                });
                await notifyBotOwnersOfPenaltyFailure(guild, member, role, client).catch(error => console.error('[Mention] Failed notifying bot owners:', error));
                return;
            }
            void scheduleNextExpiry(client).catch(error => console.error('[Mention] Expiry scheduling failed:', error));
            void sendMentionLog(guild, client, {
                title: 'Mention Limit Reached', description: 'وصل العضو لحد المنشن وتم سحب رول الهير مؤقتًا.', accent: 0xe74c3c,
                fields: [['Member', `<@${member.id}>`], ['Counter', `${record.count} / ${limit}`], ['Role', `<@&${role.id}>`], ['Until', `<t:${Math.floor(record.penaltyUntil / 1000)}:F>`], ['Channel', `<#${message.channelId}>`]]
            });
            await message.channel.send({ content: `**- وصلت للمت المنشنات وتم سحب رول ${role.name} مؤقتًا الين : <t:${Math.floor(record.penaltyUntil / 1000)}:R>**`, allowedMentions: { parse: [] } }).catch(error => console.error('[Mention] Failed sending penalty notice:', error.message));
        }
    } catch (error) {
        console.error('[Mention] Message processing failed:', error);
    } finally {
        releaseLock();
    }
}

async function resolveRole(guild, roleId) {
    if (!roleId) return null;
    return guild.roles.cache.get(roleId) || await guild.roles.fetch(roleId).catch(() => null);
}

async function deferRetry(guildId, userId, record, delayMs = RETRY_DELAY_MS) {
    record.retryAt = Date.now() + delayMs;
    await saveMemberRecord(guildId, userId, record);
}

async function ensureRetry(guildId, userId, record) {
    if (record.retryAt && record.retryAt > Date.now()) return;
    await deferRetry(guildId, userId, record);
}

async function finishPenalty(guild, userId, record, client, { manual = false, knownMember = null } = {}) {
    if (!record.penaltyUntil || record.penaltyUntil > Date.now()) return false;
    const member = knownMember || await getMemberCachedOrFetch(guild, userId);
    if (!member) {
        await deferRetry(guild.id, userId, record, ABSENT_MEMBER_RETRY_MS);
        return false;
    }
    const role = record.restoreRole ? await resolveRole(guild, record.penaltyRoleId) : null;
    if (role) {
        if (!canBotManageRole(guild, client, role)) return false;
        if (!member.roles.cache.has(role.id)) {
            try { await member.roles.add(role, manual ? 'Mention restriction removed by a manager' : 'Mention restriction expired; restore original role'); }
            catch (error) { console.error(`[Mention] Failed restoring role for ${userId}:`, error.message); return false; }
        }
    }
    await saveMemberRecord(guild.id, userId, clearedRecord());
    activePenaltyCache.delete(penaltyKey(guild.id, userId));
    if (record.penaltyApplied === false) return true;
    const currentLimit = getEffectiveLimit(member, getGuildSettings(guild.id), role ? [role.id] : []);
    let text;
    if (manual) {
        text = role
            ? `**- تم فك اللمت عنك من قبل الإدارة وإرجاع رول ${role.name} لك، معك الحين: ${currentLimit} منشن هير**`
            : `**- تم فك اللمت عنك من قبل الإدارة، معك الحين: ${currentLimit} منشن هير**`;
    } else {
        text = role
            ? `**- تم ارجاع رول ${role.name} لك بعد انتهاء مدة اللمت، معك الحين: ${currentLimit} منشن هير**`
            : `**- انتهت مدة اللمت، معك الحين: ${currentLimit} منشن هير**`;
    }
    await member.send({ content: text, allowedMentions: { parse: [] } }).catch(() => null);
    if (!manual) {
        void sendMentionLog(guild, client, {
            title: 'Mention Penalty Ended', description: 'انتهت مدة اللمت وتم إرجاع الرول للعضو.', accent: 0x2ecc71,
            fields: [['Member', `<@${userId}>`], ['Role', role ? `<@&${role.id}>` : 'None to restore'], ['Counter', `0 / ${currentLimit}`]]
        });
    }
    return true;
}

async function enforceActivePenalty(guild, userId, record, client, reason, knownMember = null) {
    const member = knownMember || await getMemberCachedOrFetch(guild, userId);
    if (!member || member.user?.bot) return true;
    const role = await resolveRole(guild, record.penaltyRoleId);
    if (!role) return true;
    if (!canBotManageRole(guild, client, role)) return false;
    if (member.roles.cache.has(role.id)) {
        try { await member.roles.remove(role, reason); }
        catch (error) { console.error(`[Mention] Active penalty enforcement failed for ${userId}:`, error.message); return false; }
    }
    record.retryAt = null;
    await saveMemberRecord(guild.id, userId, record);
    return true;
}

async function processPenaltyRecord(guild, userId, record, client, reason) {
    if (!record.penaltyUntil) return;
    if (record.penaltyUntil <= Date.now()) {
        if (!await finishPenalty(guild, userId, record, client)) await ensureRetry(guild.id, userId, record);
        return;
    }
    if (!record.penaltyRoleId) return;
    activePenaltyCache.set(penaltyKey(guild.id, userId), { penaltyUntil: record.penaltyUntil, penaltyRoleId: record.penaltyRoleId, penaltyApplied: record.penaltyApplied });
    const member = await getMemberCachedOrFetch(guild, userId);
    if (!member) {
        if (!record.penaltyApplied) await deferRetry(guild.id, userId, record, ABSENT_MEMBER_RETRY_MS);
        else if (record.retryAt) { record.retryAt = null; await saveMemberRecord(guild.id, userId, record); }
        return;
    }
    const ok = record.penaltyApplied
        ? await enforceActivePenalty(guild, userId, record, client, reason, member)
        : await imposePenalty(guild, member, client, record);
    if (!ok) await ensureRetry(guild.id, userId, record);
}

async function reconcileGuild(guild, client) {
    const db = await ensureMentionStore();
    const rows = await db.all('SELECT * FROM mention_member_state WHERE guild_id=? AND penalty_until IS NOT NULL', [guild.id]);
    const now = Date.now();
    const blockedRoleIds = new Set();

    for (const row of rows) {
        const decoded = decodeMemberRecord(row);
        if (decoded.penaltyUntil > now && decoded.penaltyRoleId) {
            activePenaltyCache.set(penaltyKey(guild.id, row.user_id), {
                penaltyUntil: decoded.penaltyUntil,
                penaltyRoleId: decoded.penaltyRoleId,
                penaltyApplied: decoded.penaltyApplied
            });
        }
    }

    for (let i = 0; i < rows.length; i += RECONCILE_CONCURRENCY) {
        const batch = rows.slice(i, i + RECONCILE_CONCURRENCY);
        await Promise.all(batch.map(async row => {
            const decoded = decodeMemberRecord(row);
            const currentNow = Date.now();
            if (decoded.penaltyRoleId && blockedRoleIds.has(decoded.penaltyRoleId) && decoded.penaltyUntil > currentNow) {
                await ensureRetry(guild.id, row.user_id, decoded);
                return;
            }
            await processPenaltyRecord(guild, row.user_id, decoded, client, 'Re-enforce active Mention restriction after restart')
                .catch(error => console.error(`[Mention] Reconcile failed for ${row.user_id} in ${guild.id}:`, error));
            if (decoded.penaltyRoleId && decoded.penaltyUntil > Date.now()) {
                const role = await resolveRole(guild, decoded.penaltyRoleId);
                if (role && !canBotManageRole(guild, client, role)) {
                    blockedRoleIds.add(decoded.penaltyRoleId);
                }
            }
        }));
    }
}

async function reconcileMember(member, client) {
    if (!member?.guild || !member.id || member.user?.bot) return;
    const record = await getMemberRecord(member.guild.id, member.id);
    if (!record.penaltyUntil) return;
    await processPenaltyRecord(member.guild, member.id, record, client, 'Enforce active Mention restriction on member join');
    void scheduleNextExpiry(client).catch(error => console.error('[Mention] Schedule update failed:', error));
}

async function processDuePenalties(client) {
    if (dueProcessing) return dueProcessing;
    dueProcessing = (async () => {
        const db = await ensureMentionStore();
        const rows = await db.all('SELECT * FROM mention_member_state WHERE penalty_until IS NOT NULL AND COALESCE(retry_at,penalty_until)<=? LIMIT 100', [Date.now()]);
        const blockedGuildRoles = new Set();

        for (const row of rows) {
            const guild = client.guilds.cache.get(row.guild_id);
            if (!guild) {
                await db.run('UPDATE mention_member_state SET retry_at=? WHERE guild_id=? AND user_id=?', [Date.now() + MISSING_GUILD_RETRY_MS, row.guild_id, row.user_id]);
                continue;
            }
            const decoded = decodeMemberRecord(row);
            const roleBlockKey = decoded.penaltyRoleId ? `${guild.id}:${decoded.penaltyRoleId}` : null;
            if (roleBlockKey && blockedGuildRoles.has(roleBlockKey) && decoded.penaltyUntil > Date.now()) {
                await ensureRetry(guild.id, row.user_id, decoded);
                continue;
            }
            await processPenaltyRecord(guild, row.user_id, decoded, client, 'Retry active Mention role restriction').catch(async error => {
                console.error(`[Mention] Processing ${row.user_id} in ${row.guild_id} failed:`, error);
                await db.run('UPDATE mention_member_state SET retry_at=? WHERE guild_id=? AND user_id=?', [Date.now() + RETRY_DELAY_MS, row.guild_id, row.user_id]).catch(() => null);
            });
            if (roleBlockKey && decoded.penaltyUntil > Date.now()) {
                const role = await resolveRole(guild, decoded.penaltyRoleId);
                if (role && !canBotManageRole(guild, client, role)) {
                    blockedGuildRoles.add(roleBlockKey);
                }
            }
        }
    })().finally(() => { dueProcessing = null; });
    return dueProcessing;
}

async function scheduleNextExpiry(client) {
    const db = await ensureMentionStore();
    const row = await db.get('SELECT MIN(COALESCE(retry_at,penalty_until)) AS next_at FROM mention_member_state WHERE penalty_until IS NOT NULL');
    if (expiryTimer) { clearTimeout(expiryTimer); expiryTimer = null; }
    const nextAt = row?.next_at == null ? NaN : Number(row.next_at);
    if (!Number.isFinite(nextAt)) return;
    const delay = Math.min(MAX_TIMER_MS, Math.max(250, nextAt - Date.now()));
    expiryTimer = setTimeout(async () => {
        expiryTimer = null;
        try { await processDuePenalties(client); }
        catch (error) { console.error('[Mention] Expiry processing failed:', error); }
        void scheduleNextExpiry(client).catch(error => console.error('[Mention] Could not schedule next expiry:', error));
    }, delay);
    expiryTimer.unref?.();
}

async function handleMemberRoleUpdate(oldMember, newMember, client) {
    if (!newMember?.guild || !newMember.id || newMember.user?.bot) return;
    const key = penaltyKey(newMember.guild.id, newMember.id);
    const record = activePenaltyCache.get(key);
    if (!record) return;
    if (record.penaltyUntil <= Date.now()) {
        activePenaltyCache.delete(key);
        return;
    }
    if (!record.penaltyRoleId) return;
    if (newMember.roles.cache.has(record.penaltyRoleId)) {
        const role = newMember.guild.roles.cache.get(record.penaltyRoleId);
        if (role && canBotManageRole(newMember.guild, client, role)) {
            await newMember.roles.remove(role, 'Prevent re-adding restricted Mention role before expiry').catch(error => console.error(`[Mention] Role lock failed for ${newMember.id}:`, error.message));
        }
    }
}

async function handleMessageUpdate(oldMessage, newMessage, client) {
    if (oldMessage?.mentions?.everyone) return;
    const message = newMessage.partial ? await newMessage.fetch().catch(() => null) : newMessage;
    if (message) await handleMassMention(message, client);
}

async function sweepExpiredCounters() {
    const db = await ensureMentionStore();
    const now = Date.now();
    pruneExpiredPenaltyCache(now);
    const result = await db.run(
        'UPDATE mention_member_state SET mention_count=0, warned=0, window_started_at=NULL, updated_at=? WHERE penalty_until IS NULL AND mention_count>0 AND window_started_at IS NOT NULL AND window_started_at<=?',
        [now, now - COUNTER_WINDOW_MS]
    );
    const changes = Number(result?.changes) || 0;
    if (changes) console.log(`[Mention] Counter window: cleared ${changes} expired counter(s).`);
    return changes;
}

async function initialize(client) {
    await ensureMentionStore();
    if (maintenanceStarted) return;
    maintenanceStarted = true;
    await sweepExpiredCounters().catch(error => console.error('[Mention] Counter sweep failed:', error));
    counterSweepTimer = setInterval(() => {
        void sweepExpiredCounters().catch(error => console.error('[Mention] Counter sweep failed:', error));
    }, COUNTER_SWEEP_MS);
    counterSweepTimer.unref?.();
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
            const payload = { content: 'حدث خطأ أثناء إعداد نظام Mention.', flags: MessageFlags.Ephemeral };
            if (interaction.replied || interaction.deferred) await interaction.followUp(payload).catch(() => null);
            else await interaction.reply(payload).catch(() => null);
        });
    });
}

async function handleInteraction(interaction, { client, BOT_OWNERS = [] }) {
    if (!interaction.guild) return;
    const isListAction = String(interaction.customId).startsWith(`${PREFIX}all_page_`);
    const allowed = isBotOwner(interaction.user, interaction.member, BOT_OWNERS)
        || (isListAction && isMentionManager(interaction.member, getGuildSettings(interaction.guild.id)));
    if (!allowed) {
        if (!interaction.replied && !interaction.deferred) {
            await interaction.reply({ content: isListAction ? 'هذا الأمر متاح للمسؤولين فقط.' : 'أمر Mention ولوحته متاحان لمالكي البوت فقط.', flags: MessageFlags.Ephemeral });
        }
        return;
    }
    const parsed = parseCustomId(interaction.customId);
    const action = parsed.action;
    const panelMessageId = parsed.panelMessageId || (isComponentsV2Message(interaction.message) ? interaction.message.id : null);
    const settings = getGuildSettings(interaction.guild.id);
    const persist = () => saveGuildSettings(interaction.guild.id, settings);
    const saveFailed = () => interaction.reply({ content: 'تعذر حفظ الإعدادات على القرص ولم يتغير شيء. تحقق من صلاحيات الكتابة في مجلد البيانات.', flags: MessageFlags.Ephemeral });

    if (action.startsWith('all_page_')) {
        const page = Number.parseInt(action.slice('all_page_'.length), 10);
        return interaction.update(await buildRestrictedList(interaction.guild, client, Number.isInteger(page) ? page : 0));
    }

    if (interaction.isModalSubmit()) {
        const raw = interaction.fields.getTextInputValue('mention_value').trim();
        const value = /^\d{1,5}$/.test(raw) ? Number(raw) : NaN;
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
        if (!await persist()) return saveFailed();
        if (interaction.isFromMessage?.()) return safeUpdatePanel(interaction, client, panelMessageId);
        return interaction.reply({ ...buildPanel(interaction.guild, client), flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
    }

    if (interaction.isRoleSelectMenu()) {
        const selectedRoleId = interaction.values[0];
        const role = interaction.guild.roles.cache.get(selectedRoleId);
        if (action === 'sanction_role_select') {
            if (!canBotManageRole(interaction.guild, client, role) || role.managed) {
                return interaction.reply({ content: 'لا يمكن للبوت إدارة هذه الرتبة. اختر رتبة عادية أدنى من أعلى رتبة للبوت وتأكد من صلاحية Manage Roles.', flags: MessageFlags.Ephemeral });
            }
            settings.sanctionRoleId = selectedRoleId;
            if (!await persist()) return saveFailed();
            return safeUpdatePanel(interaction, client, panelMessageId, `✅ تم تحديد رول المنشن : ${role.name}`);
        }
        if (action === 'role_limit_select') {
            if (!role || role.id === interaction.guild.id) return interaction.reply({ content: 'اختر رتبة صالحة.', flags: MessageFlags.Ephemeral });
            return interaction.showModal(buildLimitModal(makeCustomId(`role_limit_modal_${role.id}`, panelMessageId), 'Set Role-Specific Limit', 'mention_value', 'Maximum mass mentions', 'أدخل رقمًا مثل 2', settings.roleLimits[role.id] || settings.generalLimit));
        }
        if (action === 'remove_role_limit_select') {
            if (!Object.prototype.hasOwnProperty.call(settings.roleLimits, selectedRoleId)) {
                return interaction.reply({ content: 'هذا الرول ليس له حد خاص.', flags: MessageFlags.Ephemeral });
            }
            delete settings.roleLimits[selectedRoleId];
            if (!await persist()) return saveFailed();
            return safeUpdatePanel(interaction, client, panelMessageId, '✅ تم حذف الحد الخاص بالرول.');
        }
        if (action === 'manager_roles_select') {
            const ids = [...new Set(interaction.values)]
                .filter(roleId => roleId !== interaction.guild.id && interaction.guild.roles.cache.has(roleId))
                .slice(0, MAX_MANAGER_ROLES);
            settings.managerRoleIds = ids;
            if (!await persist()) return saveFailed();
            return safeUpdatePanel(interaction, client, panelMessageId, ids.length
                ? `✅ تم تحديث المسؤولين : ${ids.map(roleId => `<@&${roleId}>`).join(' ')}`
                : '✅ تم مسح قائمة المسؤولين.');
        }
        return;
    }

    if (interaction.isChannelSelectMenu()) {
        if (action !== 'log_channel_select') return;
        const channelId = interaction.values[0] || null;
        if (!channelId) {
            settings.logChannelId = null;
            if (!await persist()) return saveFailed();
            return safeUpdatePanel(interaction, client, panelMessageId, '✅ تم إيقاف اللوق.');
        }
        const sent = await sendMentionLog(interaction.guild, client, {
            title: 'Mention Log Enabled', description: 'تم تحديد هذا الروم لسجلات نظام المنشن.', accent: 0x2ecc71,
            fields: [['Set By', `<@${interaction.user.id}>`]]
        }, channelId);
        if (!sent) return interaction.reply({ content: 'تعذر الإرسال في هذا الروم. تأكد أن البوت يملك View Channel و Send Messages فيه.', flags: MessageFlags.Ephemeral });
        settings.logChannelId = channelId;
        if (!await persist()) return saveFailed();
        return safeUpdatePanel(interaction, client, panelMessageId, `✅ تم تحديد روم اللوق: <#${channelId}>`);
    }

    if (!interaction.isButton()) return;
    if (action === 'reset_mention') {
        if (!settings.sanctionRoleId) return interaction.reply({ content: 'حدد Sanction Role أولًا؛ سيُستثنى هذا الرول من إزالة صلاحية Mention Everyone.', flags: MessageFlags.Ephemeral });
        return interaction.reply({
            content: `تأكيد التغيير: سيزيل البوت صلاحية Mention Everyone من كل الرتب القابلة للتعديل، وسيُبقيها فقط على الرول المحدد ${roleLine(interaction.guild, settings.sanctionRoleId)}. لن تتغير بقية الصلاحيات. الرتب المُدارة من تكاملات Discord قد لا يمكن تعديلها.`,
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
        return interaction.editReply({ content: `اكتمل Reset mention. أزيلت الصلاحية من ${changed} رتبة. تم تجاوز ${skipped} رتبة بسبب ترتيبها، وفشل تعديل ${failed} رتبة (غالبًا رتب مُدارة). بقيت الصلاحية على الرول المستثنى المحدد فقط من الرتب التي أمكن تعديلها.`, components: [] });
    }
    if (action === 'toggle') {
        pruneDeletedReferences(interaction.guild);
        const currentSettings = getGuildSettings(interaction.guild.id);
        const roleStillExists = currentSettings.sanctionRoleId && interaction.guild.roles.cache.has(currentSettings.sanctionRoleId);
        if (!currentSettings.enabled && !roleStillExists) return interaction.reply({ content: 'حدد رول العقوبة أولًا قبل تفعيل النظام.', flags: MessageFlags.Ephemeral });
        currentSettings.enabled = !currentSettings.enabled;
        if (!await saveGuildSettings(interaction.guild.id, currentSettings)) return saveFailed();
        return safeUpdatePanel(interaction, client, panelMessageId);
    }
    if (action === 'refresh') {
        pruneDeletedReferences(interaction.guild);
        return safeUpdatePanel(interaction, client, panelMessageId);
    }
    if (action === 'general_limit') return interaction.showModal(buildLimitModal(`${PREFIX}general_limit_modal`, 'Set Global Limit', 'mention_value', 'Maximum mass mentions', 'أدخل رقمًا مثل 3', settings.generalLimit));
    if (action === 'cooldown') return interaction.showModal(buildLimitModal(`${PREFIX}cooldown_modal`, 'Set Cooldown', 'mention_value', 'Cooldown hours (1-8760)', 'أدخل عدد الساعات مثل 8', settings.cooldownHours));
    if (action === 'sanction_role') {
        const menu = new RoleSelectMenuBuilder().setCustomId(makeCustomId('sanction_role_select', panelMessageId)).setPlaceholder('اختر الرتبة التي تُسحب مؤقتًا').setMinValues(1).setMaxValues(1);
        return interaction.reply({ content: 'اختر رول العقوبة. يجب أن تكون رتبتها أدنى من أعلى رتبة للبوت.', components: [new ActionRowBuilder().addComponents(menu)], flags: MessageFlags.Ephemeral });
    }
    if (action === 'manager_roles') {
        const menu = new RoleSelectMenuBuilder().setCustomId(makeCustomId('manager_roles_select', panelMessageId))
            .setPlaceholder('اختر رولات المسؤولين').setMinValues(0).setMaxValues(MAX_MANAGER_ROLES);
        const defaults = settings.managerRoleIds.filter(roleId => interaction.guild.roles.cache.has(roleId));
        if (defaults.length) menu.setDefaultRoles(...defaults);
        return interaction.reply({ content: 'اختر رولات المسؤولين؛ أعضاؤها يقدرون يستخدمون mention reset و mention all و mention status. إلغاء كل الاختيارات يمسح القائمة.', components: [new ActionRowBuilder().addComponents(menu)], flags: MessageFlags.Ephemeral });
    }
    if (action === 'log_channel') {
        const menu = new ChannelSelectMenuBuilder().setCustomId(makeCustomId('log_channel_select', panelMessageId))
            .setPlaceholder('اختر روم اللوق').setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setMinValues(0).setMaxValues(1);
        if (settings.logChannelId) menu.setDefaultChannels(settings.logChannelId);
        return interaction.reply({ content: 'اختر روم اللوق. إلغاء الاختيار يوقف اللوق.', components: [new ActionRowBuilder().addComponents(menu)], flags: MessageFlags.Ephemeral });
    }
    if (action === 'role_limit' || action === 'remove_role_limit') {
        const customId = makeCustomId(action === 'role_limit' ? 'role_limit_select' : 'remove_role_limit_select', panelMessageId);
        const menu = new RoleSelectMenuBuilder().setCustomId(customId)
            .setPlaceholder(action === 'role_limit' ? 'اختر رولًا لتحديد حده الخاص' : 'اختر رولًا لحذف حده الخاص')
            .setMinValues(1).setMaxValues(1);
        return interaction.reply({ content: action === 'role_limit' ? 'اختر رولًا، ثم أدخل الحد الخاص به.' : 'اختر الرول الذي تريد حذف استثنائه.', components: [new ActionRowBuilder().addComponents(menu)], flags: MessageFlags.Ephemeral });
    }
}

module.exports = { name, aliases, execute, registerInteractionHandler, buildPanel, getEffectiveLimit, handleMassMention, handleMessageUpdate, handleMemberRoleUpdate, handleMemberJoin: reconcileMember, initialize, reconcileGuild, sweepExpiredCounters, resetMember };
