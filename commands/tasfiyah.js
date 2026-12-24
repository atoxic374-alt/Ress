const { getBotConfigPath, getDataDir } = require('../utils/storagePaths');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, RoleSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, AuditLogEvent, PermissionFlagsBits } = require('discord.js');
const fs = require('fs');
const path = require('path');
const colorManager = require('../utils/colorManager.js');
const { isUserBlocked } = require('./block.js');
const { isChannelBlocked } = require('./chatblock.js');
const { getDatabase } = require('../utils/database.js');
const promoteManager = require('../utils/promoteManager');
const respCommand = require('./resp.js');
const { ACTIVITY_PERIODS, buildAfterDateModal, getLiveVoiceDuration, readAfterDateModal } = require('./activity-stats.js');
const { getGuildRoleHistory } = require('../utils/roleGrantHistory.js');
const {
    AUDIT_RETENTION_MS,
    FILTER_MODES,
    MIN_ROLE_AGE_MS,
    parseLimit,
    resolveOldestRoleAge,
    resolveRoleAge,
    selectByFilters
} = require('../utils/tasfiyahFilters.js');
const { GAP, LINE, buildPanel, row, shortList } = require('../utils/tasfiyahView.js');

const name = 'تصفيه';

const dataDir = typeof getDataDir === 'function' ? getDataDir() : path.join(__dirname, '..', 'data');
const interactiveRolesPath = path.join(dataDir, 'interactiveRoles.json');
const adminApplicationsPath = path.join(dataDir, 'adminApplications.json');
const responsibilitiesPath = path.join(dataDir, 'responsibilities.json');
const undoOperationsPath = path.join(dataDir, 'tasfiyahUndo.json');
const tasfiyahConfigPath = path.join(dataDir, 'tasfiyahConfig.json');
let cachedAdminApplications = null;
let cachedAdminApplicationsMtime = null;
let cachedResponsibilities = null;
let cachedResponsibilitiesMtime = null;
const activeTasfiyahGuilds = new Map();
const auditGrantCache = new Map();
const memberLoads = new Map();

const MEMBERS_PER_PAGE = 8;
const SESSION_IDLE_MS = 10 * 60 * 1000;
const LOCK_LEASE_MS = 20 * 60 * 1000;
const UNDO_WINDOW_MS = 10 * 60 * 1000;
const MEMBER_RELOAD_MS = 10 * 60 * 1000;
const AUDIT_CACHE_MS = 10 * 60 * 1000;
const AUDIT_MAX_PAGES = 10;
// أسباب يكتبها البوت عند إرجاع رول كان مع العضو أصلًا (إجازة، داون، تراجع...).
const RESTORE_REASON = /undo|restore|rollback|استعاد|استرجاع|إعادة|مصالحة/i;

// Rate-limit / cooldown settings for single-user & multi-user spam protection
const USER_COOLDOWN_MS = 10 * 1000;
const GUILD_COOLDOWN_MS = 5 * 1000;
const COOLDOWN_NOTICE_MS = 5 * 1000;
const userCommandCooldowns = new Map();
const guildCommandCooldowns = new Map();
const cooldownNoticeTimestamps = new Map();

function pruneExpiredCooldowns(map, now) {
    if (map.size < 200) return;
    for (const [key, expiresAt] of map.entries()) {
        if (expiresAt <= now) map.delete(key);
    }
}

function checkTasfiyahCooldown(guildId, userId) {
    const now = Date.now();
    pruneExpiredCooldowns(userCommandCooldowns, now);
    pruneExpiredCooldowns(guildCommandCooldowns, now);
    pruneExpiredCooldowns(cooldownNoticeTimestamps, now);

    const userKey = `${guildId}:${userId}`;
    const userRemaining = (userCommandCooldowns.get(userKey) || 0) - now;
    if (userRemaining > 0) {
        return { blocked: true, reason: 'user', remainingSec: Math.max(1, Math.ceil(userRemaining / 1000)) };
    }

    const guildRemaining = (guildCommandCooldowns.get(guildId) || 0) - now;
    if (guildRemaining > 0) {
        return { blocked: true, reason: 'guild', remainingSec: Math.max(1, Math.ceil(guildRemaining / 1000)) };
    }

    userCommandCooldowns.set(userKey, now + USER_COOLDOWN_MS);
    guildCommandCooldowns.set(guildId, now + GUILD_COOLDOWN_MS);
    return { blocked: false };
}

function shouldSendCooldownNotice(guildId, userId) {
    const now = Date.now();
    const key = `${guildId}:${userId}`;
    if ((cooldownNoticeTimestamps.get(key) || 0) > now) return false;
    cooldownNoticeTimestamps.set(key, now + COOLDOWN_NOTICE_MS);
    return true;
}

function readUndoOperations() {
    try {
        if (!fs.existsSync(undoOperationsPath)) return {};
        return JSON.parse(fs.readFileSync(undoOperationsPath, 'utf8')) || {};
    } catch (error) {
        console.error('Tasfiyah undo storage read error:', error);
        return {};
    }
}

function writeUndoOperations(data) {
    try {
        writeJsonAtomically(undoOperationsPath, data);
        return true;
    } catch (error) {
        console.error('Tasfiyah undo storage write error:', error);
        return false;
    }
}

function mutateUndoOperations(guildId, mutate) {
    const data = readUndoOperations();
    const operations = data[guildId]?.operations || {};
    const now = Date.now();
    for (const [id, operation] of Object.entries(operations)) {
        if (Number(operation.expiresAt) <= now) delete operations[id];
    }
    mutate(operations);
    data[guildId] = { operations };
    return writeUndoOperations(data);
}

function saveUndoOperation(guildId, operationId, operation) {
    return mutateUndoOperations(guildId, (operations) => {
        operations[operationId] = { ...operation, createdAt: Date.now(), expiresAt: Date.now() + UNDO_WINDOW_MS };
    });
}

// حذف العملية قبل التنفيذ يمنع تنفيذ التراجع مرتين عند الضغط المتكرر.
function takeUndoOperation(guildId, operationId) {
    const operation = readUndoOperations()[guildId]?.operations?.[operationId];
    if (!operation || Number(operation.expiresAt) <= Date.now()) return null;
    return mutateUndoOperations(guildId, (operations) => { delete operations[operationId]; }) ? operation : null;
}

function scheduleUndoExpiry(guildId, operationId, resultMessage, expiredPayload) {
    const timer = setTimeout(() => {
        // إذا استُخدم التراجع فقد حُذفت العملية وعُدلت الرسالة، فلا داعي لتعديلها.
        if (!readUndoOperations()[guildId]?.operations?.[operationId]) return;
        mutateUndoOperations(guildId, (operations) => { delete operations[operationId]; });
        safeEditMessage(resultMessage, expiredPayload);
    }, UNDO_WINDOW_MS);
    timer.unref?.();
}

async function safeEditMessage(targetMessage, payload) {
    if (!targetMessage?.edit) return false;
    try {
        await targetMessage.edit(payload);
        return true;
    } catch (error) {
        const ignoredCodes = new Set([10008, 10003, 50001, 50013]);
        if (!ignoredCodes.has(error?.code)) {
            console.warn('Tasfiyah message update skipped:', error?.code || error?.message);
        }
        return false;
    }
}

function writeJsonAtomically(filePath, data) {
    const directory = path.dirname(filePath);
    const tempPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
    const backupPath = `${filePath}.bak`;
    const backupTempPath = `${backupPath}.${process.pid}.${Date.now()}.tmp`;
    const serialized = JSON.stringify(data, null, 2);

    fs.mkdirSync(directory, { recursive: true });
    try {
        fs.writeFileSync(tempPath, serialized, { encoding: 'utf8', mode: 0o600 });
        if (fs.existsSync(filePath)) {
            fs.copyFileSync(filePath, backupTempPath);
        }
        fs.renameSync(tempPath, filePath);
        if (fs.existsSync(backupTempPath)) {
            try {
                fs.renameSync(backupTempPath, backupPath);
            } catch (backupError) {
                console.warn('Tasfiyah: تعذر تدوير النسخة الاحتياطية:', backupError.message);
                fs.rmSync(backupTempPath, { force: true });
            }
        }
    } catch (error) {
        if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true });
        if (fs.existsSync(backupTempPath)) fs.rmSync(backupTempPath, { force: true });
        throw error;
    }
}

function loadTasfiyahConfig() {
    try {
        if (fs.existsSync(tasfiyahConfigPath)) {
            const data = JSON.parse(fs.readFileSync(tasfiyahConfigPath, 'utf8'));
            return {
                interactiveApprovers: Array.isArray(data.interactiveApprovers) ? data.interactiveApprovers.map(String) : [],
                adminApprovers: Array.isArray(data.adminApprovers) ? data.adminApprovers.map(String) : [],
                protectedRoleIds: Array.isArray(data.protectedRoleIds) ? data.protectedRoleIds.map(String) : [],
                sendDm: data.sendDm !== false
            };
        }
    } catch (error) {
        console.error('Tasfiyah config read error:', error);
    }
    return { interactiveApprovers: [], adminApprovers: [], protectedRoleIds: [], sendDm: true };
}

function saveTasfiyahConfig(config) {
    writeJsonAtomically(tasfiyahConfigPath, {
        interactiveApprovers: [...new Set(config.interactiveApprovers || [])],
        adminApprovers: [...new Set(config.adminApprovers || [])],
        protectedRoleIds: [...new Set(config.protectedRoleIds || [])],
        sendDm: config.sendDm !== false,
        updatedAt: new Date().toISOString()
    });
}

async function undoRemovedRoles(guild, removedRoleEntries = [], removedMembers = {}, client = null) {
    const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
    const botHighestPosition = botMember?.roles?.highest?.position;
    if (!Number.isFinite(botHighestPosition)) {
        return { success: 0, failed: [{ memberId: null, reason: 'تعذر التحقق من رتبة البوت.' }] };
    }

    let success = 0;
    const failed = [];
    await mapWithConcurrency(removedRoleEntries, removedRoleEntries.length <= 10 ? 2 : 4, async (entry) => {
        const member = guild.members.cache.get(entry.memberId) || await guild.members.fetch(entry.memberId).catch(() => null);
        if (!member) {
            failed.push({ memberId: entry.memberId, reason: 'تعذر جلب العضو.' });
            return;
        }

        const missing = entry.roleIds.filter((roleId) => !member.roles.cache.has(roleId));
        const restorable = missing
            .map((roleId) => guild.roles.cache.get(roleId))
            .filter((role) => role && !role.managed && role.position < botHighestPosition);
        if (restorable.length > 0) {
            restorable.forEach((role) => global.markAdminRoleGrant?.(guild.id, member.id, role.id));
            const result = await withDiscordRetry(() => member.roles.add(restorable, 'Tasfiyah undo'));
            if (result.error) {
                failed.push({ memberId: entry.memberId, reason: formatFailureReason(result.error) });
                return;
            }
        }
        if (restorable.length < missing.length) {
            failed.push({ memberId: entry.memberId, reason: `تعذر إرجاع ${missing.length - restorable.length} رول (محذوف أو أعلى من البوت).` });
        }
        if (restorable.length > 0 || missing.length === 0) success += 1;
    });

    // حتى يُقرأ التراجع كإرجاع لا كمنح جديد، فلا يُستبعد العضو كأنه لم يكمل يومين.
    auditGrantCache.delete(guild.id);

    const responsibilityResult = await restoreMembersToResponsibilities(removedMembers, client);
    if (responsibilityResult.restored > 0 && typeof respCommand.updateEmbedMessage === 'function' && client) {
        await respCommand.updateEmbedMessage(client, guild.id).catch(() => {});
    }
    return { success, failed, responsibilityResult };
}

function acquireTasfiyahLock(guildId) {
    if (!guildId || activeTasfiyahGuilds.has(guildId)) return null;
    const token = Symbol(guildId);
    let timer = null;
    const release = () => {
        clearTimeout(timer);
        if (activeTasfiyahGuilds.get(guildId) === token) activeTasfiyahGuilds.delete(guildId);
    };
    // القفل يتجدد مع نشاط الجلسة فقط، فينتهي تلقائيًا إذا توقفت لأي سبب.
    release.touch = () => {
        if (activeTasfiyahGuilds.get(guildId) !== token) return;
        clearTimeout(timer);
        timer = setTimeout(release, LOCK_LEASE_MS);
        timer.unref?.();
    };
    activeTasfiyahGuilds.set(guildId, token);
    release.touch();
    return release;
}

async function validateTasfiyahPermissions(message) {
    const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
    if (!botMember) return ['تعذر العثور على عضو البوت داخل السيرفر.'];

    const missing = [];
    if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles)) missing.push('ManageRoles');
    const permissions = message.channel.permissionsFor(botMember);
    if (!permissions?.has(PermissionFlagsBits.ViewChannel)) missing.push('ViewChannel في قناة التنفيذ');
    if (!permissions?.has(PermissionFlagsBits.SendMessages)) missing.push('SendMessages في قناة التنفيذ');
    if (!permissions?.has(PermissionFlagsBits.EmbedLinks)) missing.push('EmbedLinks في قناة التنفيذ');
    return missing;
}

// قناة سجل محذوفة أو بلا صلاحيات لا توقف التصفية، بل تُنبّه المستخدم فقط.
async function resolveLogChannelId(message, logChannelId) {
    if (!logChannelId) return null;
    const channel = message.guild.channels.cache.get(logChannelId)
        || await message.guild.channels.fetch(logChannelId).catch(() => null);
    const permissions = channel && message.guild.members.me ? channel.permissionsFor(message.guild.members.me) : null;
    if (permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
        return logChannelId;
    }
    await message.channel.send('**⚠️ قناة سجل التصفية محذوفة أو لا أملك الكتابة فيها، ستتم العملية بدون سجل.**').catch(() => {});
    return null;
}

function loadSettings() {
    try {
        if (fs.existsSync(interactiveRolesPath)) {
            const data = JSON.parse(fs.readFileSync(interactiveRolesPath, 'utf8'));
            if (!data.settings) {
                data.settings = { approvers: [], interactiveRoles: [], requestChannel: null, exceptions: [] };
            }
            return data;
        }
    } catch (error) {
        console.error('Error loading interactive roles settings:', error);
    }
    return {
        settings: { approvers: [], interactiveRoles: [], requestChannel: null, exceptions: [] },
        pendingRequests: {},
        cooldowns: {},
        exceptionCooldowns: {},
        pendingExceptionRequests: {}
    };
}

function getBotOwners() {
    const botConfigPath = getBotConfigPath();
    let BOT_OWNERS = global.BOT_OWNERS || [];
    if (BOT_OWNERS.length === 0) {
        try {
            if (fs.existsSync(botConfigPath)) {
                const botConfig = JSON.parse(fs.readFileSync(botConfigPath, 'utf8'));
                BOT_OWNERS = botConfig.owners || [];
            }
        } catch (e) {}
    }
    return BOT_OWNERS;
}

function hasPermission(member, settings) {
    const isGuildOwner = member.guild.ownerId === member.id;
    const BOT_OWNERS = getBotOwners();
    const config = loadTasfiyahConfig();
    const legacyRoles = Array.isArray(settings?.settings?.approvers) ? settings.settings.approvers : [];
    const approverRoles = config.interactiveApprovers.length > 0 ? config.interactiveApprovers : legacyRoles;
    const hasApproverRole = approverRoles.length > 0
        ? member.roles.cache.some((role) => approverRoles.includes(role.id))
        : false;
    return isGuildOwner || BOT_OWNERS.includes(member.id) || hasApproverRole;
}

function loadAdminApplicationSettings() {
    try {
        if (fs.existsSync(adminApplicationsPath)) {
            const stats = fs.statSync(adminApplicationsPath);
            if (!cachedAdminApplications || cachedAdminApplicationsMtime !== stats.mtimeMs) {
                const data = fs.readFileSync(adminApplicationsPath, 'utf8');
                cachedAdminApplications = JSON.parse(data);
                cachedAdminApplicationsMtime = stats.mtimeMs;
            }
            return cachedAdminApplications;
        }
    } catch (error) {
        console.error('خطأ في قراءة إعدادات التقديم الإداري:', error);
    }
    return {
        settings: {
            approvers: { type: "roles", list: [] }
        }
    };
}

function canUseAdminFilter(member, settings) {
    const BOT_OWNERS = getBotOwners();
    const isBotOwner = BOT_OWNERS.includes(member.id);
    const isGuildOwner = member.guild.ownerId === member.id;
    if (isBotOwner || isGuildOwner) return true;
    // الرولات المحددة من `تصفيه col` لها الأولوية مهما كان نوع معتمدي التقديم الإداري.
    const configuredRoles = loadTasfiyahConfig().adminApprovers;
    if (configuredRoles.length > 0) return member.roles.cache.some((role) => configuredRoles.includes(role.id));
    const approvers = settings?.settings?.approvers;
    if (!approvers || !Array.isArray(approvers.list)) return false;

    if (approvers.type === 'owners') {
        return isBotOwner;
    }

    if (approvers.type === 'roles') {
        return member.roles.cache.some(role => approvers.list.includes(role.id));
    }

    if (approvers.type === 'responsibility') {
        try {
            if (fs.existsSync(responsibilitiesPath)) {
                const stats = fs.statSync(responsibilitiesPath);
                if (!cachedResponsibilities || cachedResponsibilitiesMtime !== stats.mtimeMs) {
                    const data = fs.readFileSync(responsibilitiesPath, 'utf8');
                    cachedResponsibilities = JSON.parse(data);
                    cachedResponsibilitiesMtime = stats.mtimeMs;
                }
                const responsibilitiesData = cachedResponsibilities;
                const targetResp = approvers.list[0];
                if (responsibilitiesData[targetResp] && responsibilitiesData[targetResp].responsibles) {
                    return responsibilitiesData[targetResp].responsibles.includes(member.id);
                }
            }
        } catch (error) {
            console.error('خطأ في فحص المسؤوليات:', error);
        }
        return false;
    }

    return false;
}

function isLetterRole(role) {
    const name = String(role?.name || '').trim();
    if (!name || !/^[\p{L}.]+$/u.test(name)) return false;
    const lettersOnly = name.replace(/\./g, '');
    return /^\p{L}{1,3}$/u.test(lettersOnly);
}

function isBotOwner(userId) {
    return getBotOwners().map(String).includes(String(userId));
}

function isOwnerOrBotOwner(member) {
    return Boolean(member && (member.guild?.ownerId === member.id || isBotOwner(member.id)));
}

// سبب منع تصفية العضو، أو null إذا كان مسموحًا. المالك ومالك البوت يتجاوزان ترتيب الرتب.
function getProtectionReason(member, executor) {
    if (isOwnerOrBotOwner(member)) return 'محمي: مالك السيرفر أو البوت.';
    if (!isOwnerOrBotOwner(executor) && member.roles.highest.comparePositionTo(executor.roles.highest) >= 0) {
        return 'عضو أعلى أو مساوي لرتبة المنفذ.';
    }
    return null;
}

function chunkArray(items, size) {
    const chunks = [];
    for (let i = 0; i < items.length; i += size) {
        chunks.push(items.slice(i, i + size));
    }
    return chunks;
}

function isAdministratorRole(role) {
    return Boolean(role?.permissions?.has?.(PermissionFlagsBits.Administrator));
}

async function getRemovableRoleIds(guild, roleIds = [], allowedAdministratorIds = []) {
    const uniqueRoleIds = [...new Set(Array.isArray(roleIds) ? roleIds : [])];
    if (uniqueRoleIds.length === 0) return [];

    // جلب رتبة البوت مرة واحدة ثم فحص جميع الرولات محليًا بسرعة.
    const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
    const botHighestPosition = botMember?.roles?.highest?.position;
    if (!Number.isFinite(botHighestPosition)) return [];

    return uniqueRoleIds.filter((roleId) => {
        const role = guild.roles.cache.get(roleId);
        return Boolean(role && !role.managed && role.position < botHighestPosition
            && (!isAdministratorRole(role) || allowedAdministratorIds.includes(roleId)));
    });
}

function formatShortDuration(milliseconds) {
    if (!milliseconds || milliseconds <= 0) return '0m';

    const totalSeconds = Math.floor(milliseconds / 1000);
    const totalMinutes = Math.floor(totalSeconds / 60);
    const totalHours = Math.floor(totalMinutes / 60);
    const days = Math.floor(totalHours / 24);
    const hours = totalHours % 24;
    const minutes = totalMinutes % 60;

    if (days > 0) {
        return `${days}d${hours > 0 ? ` ${hours}h` : ''}`;
    }

    if (hours > 0) {
        return `${hours}h${minutes > 0 ? ` ${minutes}m` : ''}`;
    }

    return `${Math.max(1, minutes)}m`;
}

async function mapWithConcurrency(items, limit, mapper) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const safeLimit = Math.max(1, Math.min(items.length, Math.floor(Number(limit) || 1)));
    const results = new Array(items.length);
    let nextIndex = 0;

    const worker = async () => {
        while (true) {
            const index = nextIndex++;
            if (index >= items.length) return;
            results[index] = await mapper(items[index], index, items);
        }
    };

    await Promise.all(Array.from({ length: safeLimit }, () => worker()));
    return results;
}

// تحميل كل الأعضاء مرة واحدة ثم الاعتماد على الكاش الذي يبقى محدثًا عبر أحداث الأعضاء.
async function ensureMembersLoaded(guild, force = false) {
    const state = memberLoads.get(guild.id);
    if (state?.promise) return state.promise;
    if (!force && (guild.members.cache.size >= guild.memberCount || Date.now() - (state?.loadedAt || 0) < MEMBER_RELOAD_MS)) return true;

    const promise = guild.members.fetch()
        .then(() => {
            memberLoads.set(guild.id, { loadedAt: Date.now() });
            return true;
        })
        .catch((error) => {
            console.warn('Tasfiyah full member fetch failed:', error?.code || error?.message);
            memberLoads.delete(guild.id);
            return guild.members.cache.size >= guild.memberCount;
        });
    memberLoads.set(guild.id, { promise });
    return promise;
}

// بديل عند فشل التحميل الكامل: جلب من سُجل لهم أحد الرولات المحددة.
async function fetchRecordedMembers(guild, roleIds, history) {
    const roleSet = new Set(roleIds);
    const missing = Object.entries(history)
        .filter(([userId, roles]) => !guild.members.cache.has(userId) && Object.keys(roles || {}).some((id) => roleSet.has(id)))
        .map(([userId]) => userId);
    for (const chunk of chunkArray(missing, 100)) {
        await guild.members.fetch({ user: chunk }).catch((error) => {
            console.warn('Tasfiyah targeted member fetch failed:', error?.code || error?.message);
        });
    }
}

function countMembersByRole(guild, roleIds) {
    const counts = new Map(roleIds.map((roleId) => [roleId, 0]));
    for (const member of guild.members.cache.values()) {
        if (member.user?.bot) continue;
        for (const roleId of member.roles.cache.keys()) {
            if (counts.has(roleId)) counts.set(roleId, counts.get(roleId) + 1);
        }
    }
    return counts;
}

// يقرأ سجل التدقيق مرة لكل سيرفر ويحفظه 10 دقائق؛ الإضافات الأحدث تصل من roleGrantHistory.
function getAuditGrants(guild) {
    const cached = auditGrantCache.get(guild.id);
    if (cached && cached.expiresAt > Date.now()) return cached.promise;
    const promise = scanAuditGrants(guild).then((result) => {
        // لا نحتفظ بفحص فاشل حتى تعاد المحاولة في المرة القادمة.
        if (!result.coveredSince) auditGrantCache.delete(guild.id);
        return result;
    });
    auditGrantCache.set(guild.id, { promise, expiresAt: Date.now() + AUDIT_CACHE_MS });
    return promise;
}

async function scanAuditGrants(guild) {
    const grants = new Map();
    const botId = guild.client.user.id;
    let coveredSince = null;
    let before;
    for (let page = 0; page < AUDIT_MAX_PAGES; page += 1) {
        let entries;
        try {
            const logs = await withTimeout(guild.fetchAuditLogs({ type: AuditLogEvent.MemberRoleUpdate, limit: 100, before }), 8000);
            entries = [...logs.entries.values()];
        } catch (error) {
            console.warn('Tasfiyah audit log unavailable:', error?.code || error?.message);
            break;
        }
        for (const entry of entries) {
            const added = (entry.changes || []).filter((change) => change.key === '$add').flatMap((change) => change.new || []);
            if (added.length === 0 || !entry.targetId) continue;
            const restore = entry.executorId === botId && RESTORE_REASON.test(entry.reason || '');
            if (!grants.has(entry.targetId)) grants.set(entry.targetId, new Map());
            const memberGrants = grants.get(entry.targetId);
            for (const role of added) {
                if (!memberGrants.has(role.id)) memberGrants.set(role.id, []);
                memberGrants.get(role.id).push({ at: entry.createdTimestamp, restore });
            }
        }
        if (entries.length < 100) {
            coveredSince = Date.now() - AUDIT_RETENTION_MS;
            break;
        }
        const oldest = entries[entries.length - 1];
        coveredSince = oldest.createdTimestamp;
        before = oldest.id;
    }
    return { grants, coveredSince };
}

function withTimeout(promise, milliseconds) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), milliseconds); })
    ]).finally(() => clearTimeout(timer));
}

function formatEta(milliseconds) {
    if (!Number.isFinite(milliseconds) || milliseconds <= 0) return '0s';
    const totalSeconds = Math.max(1, Math.ceil(milliseconds / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (minutes > 0) {
        return `${minutes}m ${seconds}s`;
    }
    return `${seconds}s`;
}

function buildProgressBar(done, total, size = 12) {
    if (!total) return '⬜'.repeat(size);
    const filled = Math.min(size, Math.max(0, Math.round((done / total) * size)));
    return `${'🟩'.repeat(filled)}${'⬜'.repeat(size - filled)}`;
}

function formatPercent(done, total) {
    if (!total) return '0%';
    return `${Math.min(100, Math.max(0, Math.round((done / total) * 100)))}%`;
}

function chunkLines(lines, maxLength = 3800) {
    if (!Array.isArray(lines) || lines.length === 0) {
        return ['لا يوجد'];
    }
    const chunks = [];
    let current = '';
    for (const line of lines) {
        const next = current ? `${current}\n${line}` : line;
        if (next.length > maxLength) {
            if (current) chunks.push(current);
            current = line;
        } else {
            current = next;
        }
    }
    if (current) chunks.push(current);
    return chunks.length > 0 ? chunks : ['لا يوجد'];
}

function buildDetailEmbeds(title, lines, thumbnail) {
    const safeLines = Array.isArray(lines) ? lines : [];
    const chunks = [];
    for (let index = 0; index < safeLines.length; index += 20) {
        chunks.push(...chunkLines(safeLines.slice(index, index + 20), 3800));
    }
    if (chunks.length === 0) chunks.push('لا يوجد');
    return chunks.map((chunk, index) => colorManager.createEmbed()
        .setTitle(chunks.length > 1 ? `${title} (${index + 1}/${chunks.length})` : title)
        .setDescription(chunk || 'لا يوجد')
        .setThumbnail(thumbnail)
        .setTimestamp());
}

function formatFailureReason(error) {
    if (!error) return 'سبب غير معروف.';
    const message = typeof error === 'string' ? error : error.message || 'سبب غير معروف.';
    return message.toString().slice(0, 200);
}

function isRetryableDiscordError(error) {
    const code = Number(error?.code);
    const status = Number(error?.status || error?.httpStatus);
    return code === 429 || status === 429 || (status >= 500 && status <= 599)
        || ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN'].includes(error?.code);
}

function getRetryDelay(error, attempt) {
    const retryAfter = Number(error?.retryAfter || 0)
        || (Number(error?.data?.retry_after || 0) * 1000);
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
        return Math.min(10_000, Math.max(250, retryAfter));
    }
    return Math.min(5_000, 500 * (2 ** attempt) + Math.floor(Math.random() * 250));
}

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function withDiscordRetry(action, maxRetries = 2) {
    for (let attempt = 1; ; attempt += 1) {
        try {
            await action();
            return { attempts: attempt };
        } catch (error) {
            if (!isRetryableDiscordError(error) || attempt > maxRetries) return { attempts: attempt, error };
            await wait(getRetryDelay(error, attempt - 1));
        }
    }
}

function formatRoleMentions(roleIds, guild) {
    if (!Array.isArray(roleIds) || roleIds.length === 0) {
        return 'لا يوجد';
    }
    return roleIds.map((roleId) => {
        const role = guild.roles.cache.get(roleId);
        return role ? `<@&${roleId}> (${role.name})` : roleId;
    }).join('، ');
}

function field(label, value, inline = true) {
    // ديسكورد يرفض أي حقل فوق 1024 حرف، وقائمة الرولات الطويلة كانت توقف المعاينة.
    let text = String(value ?? '') || 'N/A';
    if (text.length > 1024) {
        const cut = text.lastIndexOf('، ', 1000);
        text = `${text.slice(0, cut > 0 ? cut : 1000)} …`;
    }
    return { name: `**${label}**`, value: text, inline };
}

function getApproverRoleMentions(approvers) {
    const roleIds = Array.isArray(approvers)
        ? approvers
        : approvers?.type === 'roles' && Array.isArray(approvers.list)
            ? approvers.list
            : [];
    return roleIds.length > 0 ? roleIds.map((roleId) => `<@&${roleId}>`).join('، ') : '**None**';
}

function buildTasfiyahStatusEmbed(message) {
    const interactiveSettings = loadSettings();
    const adminSettings = loadAdminApplicationSettings();
    const config = loadTasfiyahConfig();
    const interactiveRoles = Array.isArray(interactiveSettings?.settings?.interactiveRoles)
        ? interactiveSettings.settings.interactiveRoles
        : [];
    const memberCounts = countMembersByRole(message.guild, promoteManager.getAdminRoles());
    const adminRoleLines = promoteManager.getAdminRoles()
        .map((roleId) => message.guild.roles.cache.get(roleId))
        .filter((role) => isLetterRole(role) && !isAdministratorRole(role))
        .map((role) => `${role.name} (${memberCounts.get(role.id) || 0} members)`);
    const adminRoleChunks = adminRoleLines.length > 0 ? chunkLines(adminRoleLines, 950).slice(0, 2) : ['**None**'];

    const embed = colorManager.createEmbed()
        .setTitle('Tasfiyah Status')
        .setDescription('هذه الإعدادات الحالية لأمر التصفية في هذا السيرفر.')
        .addFields(
            field('Interactive Permission', getApproverRoleMentions(config.interactiveApprovers.length > 0 ? config.interactiveApprovers : interactiveSettings?.settings?.approvers), false),
            field('Administrative Permission', getApproverRoleMentions(config.adminApprovers.length > 0 ? config.adminApprovers : adminSettings?.settings?.approvers), false),
            field('Interactive Roles', interactiveRoles.length > 0 ? formatRoleMentions(interactiveRoles, message.guild) : '**None**', false)
        );
    adminRoleChunks.forEach((chunk, index) => {
        embed.addFields(
            field(adminRoleChunks.length > 1 ? `Letter Admin Roles (${index + 1}/${adminRoleChunks.length})` : 'Letter Admin Roles', chunk, false)
        );
    });
    return embed
        .addFields(
            field('Protected Roles', config.protectedRoleIds.length > 0 ? formatRoleMentions(config.protectedRoleIds, message.guild) : '**None**', false),
            field('Send DM', config.sendDm ? '**Enabled**' : '**Disabled**', true),
            field('Usage', '`تصفيه` للتفاعلي أو `تصفيه admin` للإداري، أضف `refresh` لإعادة جلب الأعضاء أو `preview` للمعاينة بدون تنفيذ، و`تصفيه dm on/off`.', false)
        )
        .setTimestamp();
}

async function removeMembersFromResponsibilities(memberIds = [], client = null) {
    if (!Array.isArray(memberIds) || memberIds.length === 0) {
        return { changed: false, removedEntries: [], removedMembers: {} };
    }

    try {
        if (!fs.existsSync(responsibilitiesPath)) {
            return { changed: false, removedEntries: [], removedMembers: {} };
        }

        const responsibilitiesData = JSON.parse(fs.readFileSync(responsibilitiesPath, 'utf8'));
        const targetIds = new Set(memberIds);
        const removedEntries = [];
        const removedMembers = {};
        const affectedRespNames = new Set();
        let changed = false;

        for (const [respName, respData] of Object.entries(responsibilitiesData)) {
            if (!respData || !Array.isArray(respData.responsibles) || respData.responsibles.length === 0) {
                continue;
            }

            const beforeCount = respData.responsibles.length;
            const removedIds = respData.responsibles.filter((id) => targetIds.has(id));
            respData.responsibles = respData.responsibles.filter((id) => !targetIds.has(id));

            if (respData.responsibles.length !== beforeCount) {
                changed = true;
                affectedRespNames.add(respName);
                for (const memberId of removedIds) {
                    if (!removedMembers[memberId]) removedMembers[memberId] = [];
                    removedMembers[memberId].push(respName);
                }
                removedEntries.push({
                    name: respName,
                    count: beforeCount - respData.responsibles.length
                });
            }
        }

        if (changed) {
            writeJsonAtomically(responsibilitiesPath, responsibilitiesData);
            global.responsibilities = responsibilitiesData;
            const dbManager = getDatabase();
            if (dbManager?.isInitialized && typeof dbManager.updateResponsibility === 'function') {
                for (const respName of affectedRespNames) {
                    await dbManager.updateResponsibility(respName, responsibilitiesData[respName]).catch((err) => {
                        console.warn(`Tasfiyah SQLite responsibility sync failed (${respName}):`, err?.message || err);
                    });
                }
            }
            if (client?.emit) client.emit('responsibilityUpdate');
        }

        return { changed, removedEntries, removedMembers };
    } catch (error) {
        console.error('Error while removing members from responsibilities:', error);
        return { changed: false, removedEntries: [], removedMembers: {} };
    }
}

async function restoreMembersToResponsibilities(removedMembers = {}, client = null) {
    try {
        if (!removedMembers || typeof removedMembers !== 'object' || !fs.existsSync(responsibilitiesPath)) {
            return { restored: 0, failed: [] };
        }

        const data = JSON.parse(fs.readFileSync(responsibilitiesPath, 'utf8'));
        let restored = 0;
        const affectedRespNames = new Set();
        const failed = [];
        for (const [memberId, names] of Object.entries(removedMembers)) {
            for (const name of Array.isArray(names) ? names : []) {
                const responsibility = data[name];
                if (!responsibility || !Array.isArray(responsibility.responsibles)) {
                    failed.push({ memberId, reason: `المسؤولية غير موجودة: ${name}` });
                    continue;
                }
                if (!responsibility.responsibles.includes(memberId)) {
                    responsibility.responsibles.push(memberId);
                    affectedRespNames.add(name);
                    restored += 1;
                }
            }
        }

        if (restored > 0) {
            writeJsonAtomically(responsibilitiesPath, data);
            global.responsibilities = data;
            const dbManager = getDatabase();
            if (dbManager?.isInitialized && typeof dbManager.updateResponsibility === 'function') {
                for (const respName of affectedRespNames) {
                    await dbManager.updateResponsibility(respName, data[respName]).catch((err) => {
                        console.warn(`Tasfiyah SQLite responsibility restore failed (${respName}):`, err?.message || err);
                    });
                }
            }
            if (client?.emit) client.emit('responsibilityUpdate');
        }
        return { restored, failed };
    } catch (error) {
        console.error('Error restoring responsibilities after tasfiyah undo:', error);
        return { restored: 0, failed: [{ memberId: null, reason: 'تعذر تحديث ملف المسؤوليات.' }] };
    }
}

async function handleUndoInteraction(interaction, client) {
    if (!interaction?.isButton?.() || !interaction.customId?.startsWith('tasfiyah_undo_')) return false;
    const operationId = interaction.customId.slice('tasfiyah_undo_'.length);
    const stored = readUndoOperations()[interaction.guildId]?.operations?.[operationId];
    if (stored && interaction.user.id !== stored.executorId) {
        await interaction.reply({ content: '**هذا الزر متاح لمنفذ التصفية فقط.**', ephemeral: true }).catch(() => {});
        return true;
    }
    const operation = takeUndoOperation(interaction.guildId, operationId);
    if (!operation) {
        await interaction.reply({ content: '**انتهت صلاحية عملية التراجع أو تم استخدامها.**', ephemeral: true }).catch(() => {});
        return true;
    }

    await interaction.update(buildPanel({ title: 'Undo', subtitle: '⏳ جاري إرجاع الرولات...' })).catch(() => {});
    const result = await undoRemovedRoles(interaction.guild, operation.removedRoleEntries, operation.removedMembers, client);
    const failures = [...result.failed, ...(result.responsibilityResult?.failed || [])];
    await safeEditMessage(interaction.message, buildPanel({
        title: 'Undo',
        subtitle: failures.length === 0 ? 'تم التراجع عن هذه الجولة.' : 'تم التراجع جزئيًا.',
        color: failures.length === 0 ? 'success' : 'warning',
        blocks: [
            LINE,
            [
                row('Restored', result.success),
                row('Responsibilities', result.responsibilityResult?.restored || 0),
                row('Failed', failures.length)
            ].join('\n'),
            failures.length > 0 && `-# ${failures[0].reason}`
        ]
    }));
    const logChannel = operation.logChannelId ? interaction.guild.channels.cache.get(operation.logChannelId) : null;
    if (logChannel && failures.length > 0) {
        const lines = failures.map((item) => `${item.memberId ? `<@${item.memberId}> — ` : ''}${item.reason}`);
        for (const embed of buildDetailEmbeds('⚠️ تعذر التراجع عن بعض الأعضاء', lines, interaction.guild.iconURL({ dynamic: true }))) {
            await logChannel.send({ embeds: [embed] }).catch(() => {});
        }
    }
    return true;
}


module.exports = {
    name,
    description: 'تصفية الرولات التفاعلية حسب النشاط الشهري',
    handleUndoInteraction,
    async execute(message, args, { client }) {
        if (isChannelBlocked(message.channel.id)) {
            return;
        }

        if (isUserBlocked(message.author.id)) {
            const blockedEmbed = colorManager.createEmbed()
                .setDescription('**🚫 أنت محظور من استخدام أوامر البوت**\n**للاستفسار، تواصل مع إدارة السيرفر**')
                .setThumbnail(client.user.displayAvatarURL({ format: 'png', size: 128 }));

            await message.channel.send({ embeds: [blockedEmbed] });
            return;
        }

        const isAdminMode = (args || []).some((value) => String(value).toLowerCase() === 'admin');
        const isConfigMode = args?.[0]?.toLowerCase() === 'col';
        const isStatusMode = args?.[0]?.toLowerCase() === 'status';
        const isProtectMode = args?.[0]?.toLowerCase() === 'protect';
        const isDmMode = args?.[0]?.toLowerCase() === 'dm';
        const extraModes = (args || []).map((value) => String(value).toLowerCase());
        const isDryRun = extraModes.includes('preview') || extraModes.includes('dry-run');
        const refreshMembers = extraModes.includes('refresh');

        const cooldownState = checkTasfiyahCooldown(message.guild.id, message.author.id);
        if (cooldownState.blocked) {
            if (shouldSendCooldownNotice(message.guild.id, message.author.id)) {
                const reasonText = cooldownState.reason === 'guild'
                    ? 'هناك استخدام متكرر للأمر في هذا السيرفر.'
                    : 'أنت تستخدم الأمر بسرعة.';
                await message.reply(`**⏳ ${reasonText} انتظر ${cooldownState.remainingSec} ثانية قبل المحاولة مرة أخرى.**`).catch(() => {});
            }
            return;
        }
        if (isStatusMode) {
            if (!isOwnerOrBotOwner(message.member)) {
                await message.reply('**❌ Status متاح لمالك السيرفر أو مالك البوت فقط.**');
                return;
            }
            await message.reply({ embeds: [buildTasfiyahStatusEmbed(message)] });
            return;
        }
        if (isConfigMode) {
            if (!isOwnerOrBotOwner(message.member)) {
                await message.reply('**❌ إعداد سماح التصفيه متاح لمالك السيرفر أو مالك البوت فقط.**');
                return;
            }
            await startSeparatePermissionSetup(message);
            return;
        }
        if (isProtectMode) {
            if (!isOwnerOrBotOwner(message.member)) {
                await message.reply('**❌ Protect متاح لمالك السيرفر أو مالك البوت فقط.**');
                return;
            }
            await startProtectedRolesSetup(message);
            return;
        }
        if (isDmMode) {
            if (!isOwnerOrBotOwner(message.member)) {
                await message.reply('**❌ إعداد DM متاح لمالك السيرفر أو مالك البوت فقط.**');
                return;
            }
            const toggle = String(args?.[1] || '').toLowerCase();
            if (!['on', 'off'].includes(toggle)) {
                const current = loadTasfiyahConfig().sendDm ? 'on' : 'off';
                await message.reply(`**إرسال DM الحالي:** \`${current}\` — استخدم \`تصفيه dm on\` أو \`تصفيه dm off\`.`);
                return;
            }
            const config = loadTasfiyahConfig();
            saveTasfiyahConfig({ ...config, sendDm: toggle === 'on' });
            await message.reply(`**✅ تم ${toggle === 'on' ? 'تفعيل' : 'إيقاف'} إرسال الرسائل الخاصة بعد التصفية.**`);
            return;
        }
        if (isAdminMode) {
            const adminSettings = loadAdminApplicationSettings();
            if (!canUseAdminFilter(message.member, adminSettings)) {
                await message.reply('**❌ لا تملك صلاحية لاستخدام تصفية الإدارة.**');
                return;
            }

            const adminRoleIds = [...new Set(promoteManager.getAdminRoles().map(String))]
                .filter((roleId) => message.guild.roles.cache.has(roleId));
            const cleanupRoleIds = adminRoleIds.filter((roleId) => !isAdministratorRole(message.guild.roles.cache.get(roleId)));
            const letterRoleIds = cleanupRoleIds.filter((roleId) => isLetterRole(message.guild.roles.cache.get(roleId)));
            // رولات Administrator تظهر لمالك البوت فقط.
            const administratorRoleIds = isBotOwner(message.author.id)
                ? [...message.guild.roles.cache.values()]
                    .filter((role) => role.id !== message.guild.id && isAdministratorRole(role))
                    .sort((a, b) => b.position - a.position)
                    .map((role) => role.id)
                : [];
            if (letterRoleIds.length === 0 && administratorRoleIds.length === 0) {
                await message.reply('**❌ لا توجد رولات إدارية حرفية قابلة للتصفية في Adminroles (رولات Administrator تظهر لمالك البوت فقط).**');
                return;
            }

            await launch(message, client, {
                adminMode: true,
                roleIds: [...letterRoleIds, ...administratorRoleIds],
                administratorRoleIds,
                cleanupRoleIds,
                title: 'Admin Roles',
                description: 'اختر رولًا أو أكثر، وتنشال كل الرولات الإدارية من الأعضاء المحددين.'
                    + (administratorRoleIds.length > 0 ? '\n-# 👑 رولات Administrator لا تُسحب إلا إذا اخترتها.' : ''),
                logChannelId: promoteManager.getSettings()?.logChannel || adminSettings?.settings?.requestChannel || null,
                logTitle: 'Admin filter log',
                resultTitle: 'Admin Members',
                dmDetailsText: 'تمت تصفيتك وإزالة رولاتك الإدارية.',
                dryRun: isDryRun,
                refreshMembers
            });
            return;
        }

        const settings = loadSettings();
        if (!hasPermission(message.member, settings)) {
            await message.reply('**❌ لا تملك صلاحية لاستخدام هذا الأمر.**');
            return;
        }
        const interactiveRoleIds = Array.isArray(settings.settings.interactiveRoles)
            ? settings.settings.interactiveRoles.filter((roleId) => message.guild.roles.cache.has(roleId))
            : [];
        if (interactiveRoleIds.length === 0) {
            await message.reply('**❌ لا توجد رولات تفاعلية محددة في setactive.**');
            return;
        }
        await launch(message, client, {
            adminMode: false,
            roleIds: interactiveRoleIds,
            administratorRoleIds: [],
            cleanupRoleIds: [],
            title: 'Active Roles',
            description: 'اختر الرولات التفاعلية التي تريد تصفيتها.',
            logChannelId: settings.settings.requestChannel || null,
            logTitle: 'Active log',
            resultTitle: 'Active Members',
            dmDetailsText: 'تم تصفيتك وإزالة رولك التفاعلي.',
            dryRun: isDryRun,
            refreshMembers
        });
    }
};

async function launch(message, client, options) {
    const missing = await validateTasfiyahPermissions(message);
    if (missing.length > 0) {
        await message.reply(`**❌ لا يمكن بدء التصفية. الصلاحيات/المتطلبات الناقصة:**\n${missing.map((item) => `• ${item}`).join('\n')}`).catch(() => {});
        return;
    }
    const logChannelId = await resolveLogChannelId(message, options.logChannelId);
    const releaseLock = startLock(message);
    if (!releaseLock) return;
    await runTasfiyahSession(message, client, { ...options, logChannelId, releaseLock });
}


async function startProtectedRolesSetup(message) {
    const config = loadTasfiyahConfig();
    const menu = new RoleSelectMenuBuilder()
        .setCustomId('tasfiyah_protected_roles')
        .setPlaceholder('اختر الرولات المحمية...')
        .setMinValues(0)
        .setMaxValues(25);
    const sentMessage = await message.channel.send({
        embeds: [colorManager.createEmbed()
            .setTitle('Protected Roles')
            .setDescription('اختر الرولات التي يمنع حذفها من خلال التصفية. اختيار قائمة فارغة يلغي الحماية.')
            .addFields(field('Current Protected Roles', getApproverRoleMentions(config.protectedRoleIds), false))],
        components: [new ActionRowBuilder().addComponents(menu)]
    });
    const filter = (interaction) => interaction.user.id === message.author.id && interaction.message.id === sentMessage.id;
    const collector = sentMessage.createMessageComponentCollector({ filter, time: 5 * 60 * 1000, max: 1 });
    collector.on('collect', async (interaction) => {
        const protectedRoleIds = [...new Set(interaction.values.map(String))];
        saveTasfiyahConfig({ ...loadTasfiyahConfig(), protectedRoleIds });
        await interaction.update({
            embeds: [colorManager.createEmbed()
                .setTitle('Protected Roles Saved')
                .setDescription('تم تحديث قائمة الرولات المحمية ولن تتم إزالتها أثناء التصفية.')
                .addFields(field('Protected Roles', getApproverRoleMentions(protectedRoleIds), false))],
            components: []
        });
    });
    collector.on('end', (_, reason) => {
        if (reason !== 'limit') safeEditMessage(sentMessage, { components: [] }).catch(() => {});
    });
}

async function startSeparatePermissionSetup(message) {
    const config = loadTasfiyahConfig();
    const typeMenu = new StringSelectMenuBuilder()
        .setCustomId('tasfiyah_col_separate_type')
        .setPlaceholder('اختر نوع الصلاحية...')
        .setMinValues(1)
        .setMaxValues(2)
        .addOptions(
            { label: 'Interactive', value: 'interactive', description: 'تحديد رولات مستخدمي التصفية التفاعلية' },
            { label: 'Administrative', value: 'admin', description: 'تحديد رولات مستخدمي التصفية الإدارية' }
        );
    const sentMessage = await message.channel.send({
        embeds: [colorManager.createEmbed()
            .setTitle('Tasfiyah Permissions')
            .setDescription('اختر نوعًا واحدًا أو النوعين. عند اختيار النوعين ستحدد رولات كل نوع بشكل مستقل.')
            .addFields(
                field('Interactive Roles', getApproverRoleMentions(config.interactiveApprovers), false),
                field('Administrative Roles', getApproverRoleMentions(config.adminApprovers), false),
                field('Protected Roles', getApproverRoleMentions(config.protectedRoleIds), false)
            )],
        components: [new ActionRowBuilder().addComponents(typeMenu)]
    });
    const filter = (interaction) => interaction.user.id === message.author.id && interaction.message.id === sentMessage.id;
    const firstCollector = sentMessage.createMessageComponentCollector({ filter, time: 5 * 60 * 1000, max: 1 });
    firstCollector.on('collect', async (interaction) => {
        const types = interaction.values;
        const selected = {};
        try {
            await interaction.deferUpdate();
            for (const type of types) {
                const roleIds = await collectPermissionRoles(sentMessage, message, type, filter);
                if (!roleIds) return;
                selected[type] = roleIds;
            }
            const latest = loadTasfiyahConfig();
            const nextConfig = {
                ...latest,
                interactiveApprovers: selected.interactive || latest.interactiveApprovers,
                adminApprovers: selected.admin || latest.adminApprovers
            };
            saveTasfiyahConfig(nextConfig);
            const interactiveSettings = loadSettings();
            interactiveSettings.settings = interactiveSettings.settings || {};
            if (selected.interactive) interactiveSettings.settings.approvers = selected.interactive;
            writeJsonAtomically(interactiveRolesPath, interactiveSettings);
            const adminSettings = loadAdminApplicationSettings();
            adminSettings.settings = adminSettings.settings || {};
            if (selected.admin) adminSettings.settings.approvers = { type: 'roles', list: selected.admin };
            writeJsonAtomically(adminApplicationsPath, adminSettings);
            await safeEditMessage(sentMessage, {
                content: '**✅ تم حفظ الصلاحيات بنجاح.**',
                embeds: [colorManager.createEmbed()
                    .setTitle('Permissions Saved')
                    .setDescription('تم حفظ الصلاحيات لكل نوع بشكل مستقل.')
                    .addFields(
                        field('Interactive Roles', getApproverRoleMentions(nextConfig.interactiveApprovers), false),
                        field('Administrative Roles', getApproverRoleMentions(nextConfig.adminApprovers), false),
                        field('Next Step', 'استخدم `تصفيه status` لمراجعة الإعدادات.', false)
                    )],
                components: []
            });
        } catch (error) {
            console.error('Separate tasfiyah permission setup error:', error);
            await safeEditMessage(sentMessage, { content: '**❌ تعذر حفظ الصلاحيات.**', embeds: [], components: [] });
        }
    });
    firstCollector.on('end', (_, reason) => {
        if (reason !== 'limit') safeEditMessage(sentMessage, { components: [] }).catch(() => {});
    });
}

function collectPermissionRoles(sentMessage, message, type, filter) {
    return new Promise(async (resolve) => {
        const menu = new RoleSelectMenuBuilder()
            .setCustomId(`tasfiyah_col_separate_roles_${type}`)
            .setPlaceholder(`اختر رولات ${type === 'interactive' ? 'Interactive' : 'Administrative'}...`)
            .setMinValues(1)
            .setMaxValues(25);
        await safeEditMessage(sentMessage, {
            embeds: [colorManager.createEmbed()
                .setTitle(`${type === 'interactive' ? 'Interactive' : 'Administrative'} Permission Roles`)
                .setDescription('حدد الرولات المسموح لأعضائها باستخدام هذا النوع.')],
            components: [new ActionRowBuilder().addComponents(menu)]
        });
        const collector = sentMessage.createMessageComponentCollector({ filter, time: 5 * 60 * 1000, max: 1 });
        collector.on('collect', async (interaction) => {
            resolve([...new Set(interaction.values.map(String))]);
            await interaction.deferUpdate().catch(() => {});
            collector.stop('limit');
        });
        collector.on('end', (_, reason) => {
            if (reason !== 'limit') resolve(null);
        });
    });
}

function startLock(message) {
    const releaseLock = acquireTasfiyahLock(message.guild.id);
    if (!releaseLock) {
        message.reply('**⏳ توجد تصفية قيد التنفيذ على هذا السيرفر. انتظر حتى تنتهي.**').catch(() => {});
    }
    return releaseLock;
}

// طابور لتفاعلات الجلسة: مستمع واحد طوال الجلسة بدل مستمع جديد لكل خطوة.
function createInteractionQueue(sentMessage, userId) {
    const items = [];
    let waiter = null;
    let closed = false;
    const push = (item) => {
        if (waiter) waiter(item);
        else items.push(item);
    };
    const collector = sentMessage.createMessageComponentCollector({
        filter: (interaction) => interaction.user.id === userId
    });
    collector.on('collect', push);
    collector.on('end', () => {
        closed = true;
        waiter?.(null);
    });
    return {
        push,
        get closed() { return closed; },
        // يرجع null عند انتهاء المهلة أو حذف الرسالة.
        next(timeoutMs) {
            if (items.length > 0) return Promise.resolve(items.shift());
            if (closed) return Promise.resolve(null);
            return new Promise((resolve) => {
                const timer = setTimeout(() => waiter?.(null), timeoutMs);
                waiter = (item) => {
                    clearTimeout(timer);
                    waiter = null;
                    resolve(item);
                };
            });
        },
        // تجاهل ضغطات قديمة وصلت أثناء التنفيذ حتى لا تطبق على شاشة مختلفة.
        clear() {
            for (const item of items.splice(0)) item.deferUpdate?.().catch(() => {});
        },
        stop() { collector.stop('finished'); }
    };
}

async function respondWithUpdate(ctx, interaction, payload) {
    try {
        if (interaction.deferred || interaction.replied) await ctx.sentMessage.edit(payload);
        else await interaction.update(payload);
    } catch (error) {
        console.warn('Tasfiyah interaction update failed:', error?.code || error?.message);
        await safeEditMessage(ctx.sentMessage, payload);
    }
}

function closeSession(ctx, text, color) {
    return safeEditMessage(ctx.sentMessage, notice(text, color));
}

function notice(text, color) {
    return buildPanel({ title: 'Tasfiyah', subtitle: text, color });
}

function makeButton(customId, label, style, extra = {}) {
    const button = new ButtonBuilder().setCustomId(customId).setStyle(style).setDisabled(Boolean(extra.disabled));
    if (label) button.setLabel(label);
    if (extra.emoji) button.setEmoji(extra.emoji);
    return button;
}

const EMOJI_PREV = '<:emoji_13:1429263136136888501>';
const EMOJI_NEXT = '<:emoji_14:1429263186539974708>';

// الجلسة الكاملة: اختيار الرولات ← قائمة الأعضاء ← معاينة ← تنفيذ ← رجوع للقائمة لجولة جديدة.
async function runTasfiyahSession(message, client, options) {
    const ctx = { message, client, guild: message.guild, options, sentMessage: null, queue: null, rounds: 0, totalRemoved: 0, period: { type: 'monthly', after: null } };
    // يبدأ فحص السجل من الآن في الخلفية، فيكون جاهزًا غالبًا عند الانتهاء من اختيار الرولات.
    void getAuditGrants(message.guild);
    try {
        ctx.sentMessage = await message.channel.send(notice('⏳ جاري تحميل الأعضاء والرولات...'));
        ctx.membersComplete = await ensureMembersLoaded(message.guild, options.refreshMembers);
        ctx.queue = createInteractionQueue(ctx.sentMessage, message.author.id);

        while (true) {
            const selectedRoleIds = await pickRoles(ctx);
            if (!selectedRoleIds) return;
            const next = await runMemberRounds(ctx, selectedRoleIds);
            if (next !== 'roles') return;
        }
    } catch (error) {
        console.error('Tasfiyah session error:', error);
        if (ctx.sentMessage) await closeSession(ctx, 'توقفت التصفية بسبب خطأ غير متوقع. يمكنك المحاولة مرة أخرى.', 'danger');
        else await message.reply('**❌ تعذر بدء التصفية.**').catch(() => {});
    } finally {
        // التحرير هنا مضمون مهما حدث، حتى لا يعلق السيرفر على «توجد تصفية قيد التنفيذ».
        options.releaseLock();
        ctx.queue?.stop();
    }
}

async function pickRoles(ctx) {
    const { guild, options } = ctx;
    const roleIds = await getRemovableRoleIds(guild, options.roleIds, options.administratorRoleIds);
    if (roleIds.length === 0) {
        await closeSession(ctx, 'لا توجد رولات قابلة للإزالة من رتبة البوت.', 'danger');
        return null;
    }

    // العدّ مرة واحدة: role.members يمر على كل أعضاء السيرفر في كل استدعاء.
    const counts = countMembersByRole(guild, roleIds);
    const pages = chunkArray(roleIds, 25);
    const selected = new Set();
    let page = 0;

    const render = () => {
        const roleOptions = pages[page].map((roleId) => {
            const role = guild.roles.cache.get(roleId);
            const administrator = isAdministratorRole(role);
            return {
                label: `${administrator ? '👑 ' : ''}${role?.name || roleId}`.slice(0, 100),
                value: roleId,
                description: `${administrator ? 'Administrator  •  ' : ''}Members : ${counts.get(roleId) || 0}`.slice(0, 100),
                default: selected.has(roleId)
            };
        });
        return buildPanel({
            title: options.title,
            subtitle: options.description,
            thumbnail: guild.iconURL({ size: 128 }),
            blocks: [
                LINE,
                row('Selected', shortList([...selected].map((id) => `<@&${id}>`))),
                pages.length > 1 && row('Page', `${page + 1} / ${pages.length}`),
                GAP,
                new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
                    .setCustomId('tasfiyah_roles_select')
                    .setPlaceholder('اختر الرولات...')
                    .setMinValues(0)
                    .setMaxValues(roleOptions.length)
                    .addOptions(roleOptions)),
                LINE,
                new ActionRowBuilder().addComponents([
                    ...(pages.length > 1 ? [
                        makeButton('tasfiyah_roles_prev', null, ButtonStyle.Secondary, { emoji: EMOJI_PREV, disabled: page === 0 }),
                        makeButton('tasfiyah_roles_next', null, ButtonStyle.Secondary, { emoji: EMOJI_NEXT, disabled: page >= pages.length - 1 })
                    ] : []),
                    makeButton('tasfiyah_roles_confirm', 'التالي', ButtonStyle.Primary, { disabled: selected.size === 0 }),
                    makeButton('tasfiyah_roles_cancel', ctx.rounds > 0 ? 'إنهاء' : 'إلغاء', ButtonStyle.Danger)
                ])
            ]
        });
    };

    ctx.queue.clear();
    await ctx.sentMessage.edit(render());
    while (true) {
        const interaction = await ctx.queue.next(SESSION_IDLE_MS);
        if (!interaction) {
            await closeSession(ctx, 'انتهت مهلة التصفية.');
            return null;
        }
        options.releaseLock.touch();
        switch (interaction.customId) {
            case 'tasfiyah_roles_select':
                pages[page].forEach((roleId) => selected.delete(roleId));
                interaction.values.forEach((roleId) => selected.add(roleId));
                break;
            case 'tasfiyah_roles_prev': page = Math.max(0, page - 1); break;
            case 'tasfiyah_roles_next': page = Math.min(pages.length - 1, page + 1); break;
            case 'tasfiyah_roles_cancel':
                await respondWithUpdate(ctx, interaction, sessionEndPayload(ctx));
                return null;
            case 'tasfiyah_roles_confirm':
                if (selected.size === 0) {
                    await interaction.reply({ content: '**❌ يجب اختيار رول واحد على الأقل.**', ephemeral: true }).catch(() => {});
                    continue;
                }
                await respondWithUpdate(ctx, interaction, notice('⏳ جاري جمع بيانات التفاعل...'));
                return [...selected];
            default: break;
        }
        await respondWithUpdate(ctx, interaction, render());
    }
}

function sessionEndPayload(ctx) {
    if (ctx.rounds === 0) return notice('تم إلغاء العملية.');
    return buildPanel({
        title: 'Finished',
        subtitle: 'انتهت جلسة التصفية.',
        color: 'success',
        blocks: [LINE, `${row('Rounds', ctx.rounds)}\n${row('Removed', ctx.totalRemoved)}`]
    });
}

async function loadMemberStats(ctx, selectedRoleIds) {
    const { guild, message } = ctx;
    if (!getDatabase()?.isInitialized) return { error: 'قاعدة البيانات غير متاحة.' };

    const history = getGuildRoleHistory(guild.id);
    if (!ctx.membersComplete) await fetchRecordedMembers(guild, selectedRoleIds, history);
    const roleSet = new Set(selectedRoleIds);
    const holders = [...guild.members.cache.values()]
        .filter((member) => !member.user?.bot && member.roles.cache.some((role) => roleSet.has(role.id)));
    if (holders.length === 0) return { error: 'لا يوجد أعضاء بهذه الرولات.' };

    const now = Date.now();
    const audit = await getAuditGrants(guild);
    const excluded = { tooNew: 0, protected: 0 };
    const eligible = [];
    for (const member of holders) {
        if (getProtectionReason(member, message.member)) {
            excluded.protected += 1;
            continue;
        }
        const heldRoleIds = selectedRoleIds.filter((roleId) => member.roles.cache.has(roleId));
        const roleAge = resolveOldestRoleAge(heldRoleIds.map((roleId) => resolveRoleAge({
            stored: history[member.id]?.[roleId],
            adds: audit.grants.get(member.id)?.get(roleId),
            coveredSince: audit.coveredSince,
            joinedAt: member.joinedTimestamp,
            now
        })));
        if (roleAge.tooNew) {
            excluded.tooNew += 1;
            continue;
        }
        eligible.push({
            member,
            roleAge,
            roleNames: heldRoleIds.map((roleId) => guild.roles.cache.get(roleId)?.name).filter(Boolean).join(', ')
        });
    }

    try {
        return { stats: await measureActivity(ctx, eligible), excluded };
    } catch (error) {
        console.error('Tasfiyah stats query failed:', error);
        return { error: 'تعذر قراءة نشاط الأعضاء، فتم إيقاف التصفية حتى لا تُحسب النشاطات صفرًا.' };
    }
}

// يحسب نشاط الأعضاء في الفترة المختارة ويرتبهم من الأقل نشاطًا. يرمي الخطأ إذا فشلت القراءة.
async function measureActivity(ctx, items) {
    const { guild, client } = ctx;
    const { type, after } = ctx.period;
    const activity = await getDatabase().getActivityBulk(items.map((item) => item.member.id), guild.id, type, after);
    return items.map((item) => {
        const row = activity.get(item.member.id);
        const sessionGuildId = client.voiceSessions?.get(item.member.id)?.guildId;
        const live = sessionGuildId && sessionGuildId !== guild.id
            ? 0
            : getLiveVoiceDuration(item.member.id, after ? after.valueOf() : 0);
        const voiceTime = (Number(row?.voiceTime) || 0) + live;
        const messages = Number(row?.messages) || 0;
        return { ...item, voiceTime, messages, score: Math.floor(voiceTime / 60000) + messages };
    }).sort((a, b) => a.score - b.score || b.roleAge.age - a.roleAge.age);
}

function describePeriod(period) {
    if (period.type !== 'after') return ACTIVITY_PERIODS[period.type].label;
    const midnight = period.after.hour() === 0 && period.after.minute() === 0;
    return `After ${period.after.format(midnight ? 'YYYY-MM-DD' : 'YYYY-MM-DD hh:mm A')}`;
}

function formatRoleAge(roleAge) {
    if (roleAge.known) return formatShortDuration(roleAge.age);
    return roleAge.age >= MIN_ROLE_AGE_MS ? `+${formatShortDuration(roleAge.age)}` : 'غير معروفة';
}

function describeFilters(filters) {
    if (filters.modes.length === 0) return 'تحديد يدوي';
    return filters.modes.map((mode) => {
        if (mode !== 'custom') return FILTER_MODES[mode].label;
        const parts = [];
        if (Number.isFinite(filters.custom.maxMessages)) parts.push(`${filters.custom.maxMessages} شات وتحت`);
        if (Number.isFinite(filters.custom.maxVoiceMs)) parts.push(`${filters.custom.maxVoiceMs / 3600000} ساعة صوت وتحت`);
        return `مخصص (${parts.join(' و ')})`;
    }).join('  +  ');
}

// تدخل نتيجة النافذة في طابور الجلسة حتى لا تتجمد القائمة لو أُغلقت النافذة بدون إرسال.
async function openModal(ctx, interaction, modal) {
    const modalId = modal.data.custom_id;
    try {
        await interaction.showModal(modal);
    } catch (error) {
        console.warn('Tasfiyah modal failed:', error?.code || error?.message);
        return;
    }
    interaction.awaitModalSubmit({
        time: 3 * 60 * 1000,
        filter: (submit) => submit.customId === modalId && submit.user.id === interaction.user.id
    }).then((submit) => {
        if (ctx.queue.closed) return submit.reply({ content: '**انتهت جلسة التصفية.**', ephemeral: true });
        ctx.queue.push(submit);
        return null;
    }).catch(() => {});
}

function buildCustomModal(interaction, current) {
    const input = (customId, label, value, placeholder) => {
        const component = new TextInputBuilder()
            .setCustomId(customId)
            .setLabel(label)
            .setPlaceholder(placeholder)
            .setStyle(TextInputStyle.Short)
            .setMaxLength(10)
            .setRequired(false);
        if (Number.isFinite(value)) component.setValue(String(value).slice(0, 10));
        return new ActionRowBuilder().addComponents(component);
    };
    return new ModalBuilder()
        .setCustomId(`tasfiyah_custom_${interaction.id}`)
        .setTitle('تصفية مخصصة')
        .addComponents(
            input('messages', 'الشات: كم رسالة وتحت؟', current?.maxMessages, 'مثال: 200 (اتركه فارغًا لتجاهله)'),
            input('voice', 'الصوت: كم ساعة وتحت؟', Number.isFinite(current?.maxVoiceMs) ? current.maxVoiceMs / 3600000 : null, 'مثال: 3 (اتركه فارغًا لتجاهله)')
        );
}

function readAfterModal(submit) {
    const result = readAfterDateModal(submit.fields);
    // تاريخ مستقبلي يعني أن نشاط الجميع صفر.
    if (result.date && result.date.valueOf() >= Date.now()) return { error: '❌ التاريخ في المستقبل. اختر تاريخًا سابقًا.' };
    return result;
}

function readCustomModal(submit) {
    const messages = parseLimit(submit.fields.getTextInputValue('messages'), { integer: true });
    const hours = parseLimit(submit.fields.getTextInputValue('voice'));
    if (Number.isNaN(messages) || Number.isNaN(hours)) return { error: '**❌ اكتب أرقامًا صحيحة فقط، مثال: 200 رسالة و 3 ساعات.**' };
    if (messages === null && hours === null) return { error: '**❌ اكتب حد الشات أو حد الصوت على الأقل.**' };
    return {
        custom: {
            maxMessages: messages,
            maxVoiceMs: hours === null ? null : Math.round(hours * 3600000)
        }
    };
}

async function runMemberRounds(ctx, selectedRoleIds) {
    const { guild, options } = ctx;
    const loaded = await loadMemberStats(ctx, selectedRoleIds);
    let stats = loaded.stats || [];
    if (loaded.error || stats.length === 0) {
        const reason = loaded.error
            || `لا يوجد أعضاء قابلون للتصفية (${loaded.excluded.tooNew} لم يكملوا يومين، ${loaded.excluded.protected} محميون).`;
        return askBackToRoles(ctx, reason);
    }

    const excluded = loaded.excluded;
    const filters = { modes: [], custom: null, match: 'any' };
    let selected = new Set();
    let page = 0;
    const pageCount = () => Math.max(1, Math.ceil(stats.length / MEMBERS_PER_PAGE));
    const pageItems = () => stats.slice(page * MEMBERS_PER_PAGE, (page + 1) * MEMBERS_PER_PAGE);
    const applyFilters = () => { selected = selectByFilters(stats, filters); };

    const render = () => {
        const items = pageItems();
        const lines = items.map((stat, index) => {
            const { member } = stat;
            return `${selected.has(member.id) ? '☑️' : '▫️'} **${page * MEMBERS_PER_PAGE + index + 1}.** <@${member.id}>\n`
                + `${row('Role', formatRoleAge(stat.roleAge))}  •  ${row('Voice', formatShortDuration(stat.voiceTime))}  •  ${row('Chat', stat.messages)}`;
        });
        const notes = [
            'Role : مدة امتلاك الرول  •  الأقل نشاطًا أولًا',
            excluded.tooNew > 0 && `لم يكملوا يومين : ${excluded.tooNew}`,
            excluded.protected > 0 && `محميون أو أعلى منك : ${excluded.protected}`,
            !ctx.membersComplete && '⚠️ تعذر تحميل كل الأعضاء، وقد تكون القائمة ناقصة'
        ].filter(Boolean).map((line) => `-# ${line}`).join('\n');
        const summary = [
            `${row('Selected', `${selected.size} / ${stats.length}`)}  •  ${row('Page', `${page + 1} / ${pageCount()}`)}`,
            row('Period', describePeriod(ctx.period)),
            ctx.rounds > 0 && `${row('Rounds', ctx.rounds)}  •  ${row('Removed', ctx.totalRemoved)}`
        ].filter(Boolean).join('\n');
        // أزرار النوع تظهر فقط عندما يكون لها معنى.
        const filterButtons = [
            filters.modes.includes('custom') && makeButton('tasfiyah_members_custom', 'تعديل المخصص', ButtonStyle.Secondary),
            filters.modes.length > 1 && makeButton('tasfiyah_members_match', filters.match === 'all' ? 'المطابقة : كل الأنواع' : 'المطابقة : أي نوع', ButtonStyle.Secondary)
        ].filter(Boolean);

        return buildPanel({
            title: options.resultTitle,
            subtitle: summary,
            thumbnail: guild.iconURL({ size: 128 }),
            blocks: [
                LINE,
                lines.join('\n\n'),
                LINE,
                `${row('Filter', describeFilters(filters))}\n${notes}`,
                new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
                    .setCustomId('tasfiyah_members_period')
                    .setPlaceholder(`Period : ${describePeriod(ctx.period)}`)
                    .addOptions(Object.entries(ACTIVITY_PERIODS).map(([value, item]) => ({
                        ...item,
                        value,
                        // After Date بدون تحديد مسبق حتى يمكن اختياره مرة ثانية لتغيير التاريخ.
                        default: value !== 'after' && value === ctx.period.type
                    })))),
                new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
                    .setCustomId('tasfiyah_members_filters')
                    .setPlaceholder('نوع التصفية (تقدر تختار أكثر من نوع)...')
                    .setMinValues(0)
                    .setMaxValues(Object.keys(FILTER_MODES).length)
                    .addOptions(Object.entries(FILTER_MODES).map(([value, mode]) => ({
                        ...mode,
                        value,
                        default: filters.modes.includes(value)
                    })))),
                filterButtons.length > 0 && new ActionRowBuilder().addComponents(filterButtons),
                new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
                    .setCustomId('tasfiyah_members_select')
                    .setPlaceholder('تحديد يدوي من هذه الصفحة...')
                    .setMinValues(0)
                    .setMaxValues(items.length)
                    .addOptions(items.map((stat) => ({
                        label: stat.member.displayName.slice(0, 100) || stat.member.id,
                        value: stat.member.id,
                        description: `Voice : ${formatShortDuration(stat.voiceTime)}  •  Chat : ${stat.messages}  •  ${stat.roleNames}`.slice(0, 100),
                        default: selected.has(stat.member.id)
                    })))),
                GAP,
                new ActionRowBuilder().addComponents(
                    makeButton('tasfiyah_members_prev', null, ButtonStyle.Secondary, { emoji: EMOJI_PREV, disabled: page === 0 }),
                    makeButton('tasfiyah_members_next', null, ButtonStyle.Secondary, { emoji: EMOJI_NEXT, disabled: page >= pageCount() - 1 }),
                    makeButton('tasfiyah_members_all', 'تحديد الكل', ButtonStyle.Secondary),
                    makeButton('tasfiyah_members_clear', 'مسح', ButtonStyle.Secondary, { disabled: selected.size === 0 && filters.modes.length === 0 })
                ),
                LINE,
                new ActionRowBuilder().addComponents(
                    makeButton('tasfiyah_members_apply', 'متابعة', ButtonStyle.Success, { disabled: selected.size === 0 }),
                    makeButton('tasfiyah_members_roles', 'الرولات', ButtonStyle.Primary),
                    makeButton('tasfiyah_members_cancel', ctx.rounds > 0 ? 'إنهاء' : 'إلغاء', ButtonStyle.Danger)
                )
            ]
        });
    };

    const changePeriod = async (interaction, period) => {
        const previous = ctx.period;
        await interaction.deferUpdate().catch(() => {});
        try {
            ctx.period = period;
            stats = await measureActivity(ctx, stats);
            page = 0;
            if (filters.modes.length > 0) applyFilters();
        } catch (error) {
            ctx.period = previous;
            console.error('Tasfiyah period query failed:', error);
            await interaction.followUp({ content: '**❌ تعذر قراءة النشاط لهذه الفترة، وبقيت الفترة السابقة.**', ephemeral: true }).catch(() => {});
        }
        await safeEditMessage(ctx.sentMessage, render());
    };

    ctx.queue.clear();
    await ctx.sentMessage.edit(render());
    while (true) {
        const interaction = await ctx.queue.next(SESSION_IDLE_MS);
        if (!interaction) {
            await closeSession(ctx, 'انتهت مهلة التصفية.');
            return 'end';
        }
        options.releaseLock.touch();

        if (interaction.isModalSubmit()) {
            const isAfter = interaction.customId.startsWith('tasfiyah_after_');
            const result = isAfter ? readAfterModal(interaction) : readCustomModal(interaction);
            if (result.error) {
                await interaction.reply({ content: result.error, ephemeral: true }).catch(() => {});
                // إعادة الرسم ترجع القائمة لوضعها الفعلي بدون قيمة صالحة.
                await safeEditMessage(ctx.sentMessage, render());
                continue;
            }
            if (isAfter) {
                await changePeriod(interaction, { type: 'after', after: result.date });
                continue;
            }
            filters.custom = result.custom;
            if (!filters.modes.includes('custom')) filters.modes.push('custom');
            applyFilters();
            await respondWithUpdate(ctx, interaction, render());
            continue;
        }

        switch (interaction.customId) {
            case 'tasfiyah_members_select':
                pageItems().forEach((stat) => selected.delete(stat.member.id));
                interaction.values.forEach((id) => selected.add(id));
                break;
            case 'tasfiyah_members_filters':
                filters.modes = [...interaction.values];
                if (filters.modes.includes('custom') && !filters.custom) {
                    filters.modes = filters.modes.filter((mode) => mode !== 'custom');
                    applyFilters();
                    await openModal(ctx, interaction, buildCustomModal(interaction, null));
                    continue;
                }
                applyFilters();
                break;
            case 'tasfiyah_members_period': {
                const [type] = interaction.values;
                if (type === 'after') await openModal(ctx, interaction, buildAfterDateModal(`tasfiyah_after_${interaction.id}`));
                else await changePeriod(interaction, { type, after: null });
                continue;
            }
            case 'tasfiyah_members_custom':
                await openModal(ctx, interaction, buildCustomModal(interaction, filters.custom));
                continue;
            case 'tasfiyah_members_match':
                filters.match = filters.match === 'all' ? 'any' : 'all';
                if (filters.modes.length > 0) applyFilters();
                break;
            case 'tasfiyah_members_all': selected = new Set(stats.map((stat) => stat.member.id)); break;
            case 'tasfiyah_members_clear':
                selected = new Set();
                filters.modes = [];
                break;
            case 'tasfiyah_members_prev': page = Math.max(0, page - 1); break;
            case 'tasfiyah_members_next': page = Math.min(pageCount() - 1, page + 1); break;
            case 'tasfiyah_members_cancel':
                await respondWithUpdate(ctx, interaction, sessionEndPayload(ctx));
                return 'end';
            case 'tasfiyah_members_roles':
                await respondWithUpdate(ctx, interaction, notice('⏳ جاري تحميل الرولات...'));
                return 'roles';
            case 'tasfiyah_members_apply': {
                if (selected.size === 0) {
                    await interaction.reply({ content: '**❌ يجب اختيار عضو واحد على الأقل.**', ephemeral: true }).catch(() => {});
                    continue;
                }
                const outcome = await previewAndApply(ctx, interaction, [...selected], selectedRoleIds);
                if (outcome.ended) return 'end';
                if (outcome.results) {
                    // الفاشلون يبقون في القائمة لإعادة المحاولة، والباقون يخرجون منها.
                    const done = new Set(outcome.results.filter((item) => item.status !== 'failed').map((item) => item.memberId));
                    ctx.rounds += 1;
                    ctx.totalRemoved += outcome.results.filter((item) => item.status === 'success').length;
                    stats = stats.filter((stat) => !done.has(stat.member.id));
                    selected = new Set();
                    filters.modes = [];
                    page = 0;
                    if (stats.length === 0) return askBackToRoles(ctx, 'اكتملت التصفية ولم يبق أعضاء في هذه القائمة.');
                }
                ctx.queue.clear();
                await ctx.sentMessage.edit(render());
                continue;
            }
            default: break;
        }
        await respondWithUpdate(ctx, interaction, render());
    }
}

async function askBackToRoles(ctx, text) {
    const { options } = ctx;
    ctx.queue.clear();
    await ctx.sentMessage.edit(buildPanel({
        title: options.resultTitle,
        subtitle: text,
        blocks: [LINE, new ActionRowBuilder().addComponents(
            makeButton('tasfiyah_members_roles', 'رولات أخرى', ButtonStyle.Primary),
            makeButton('tasfiyah_members_cancel', 'إنهاء', ButtonStyle.Danger)
        )]
    }));
    let interaction = await ctx.queue.next(SESSION_IDLE_MS);
    while (interaction?.isModalSubmit()) {
        await interaction.deferUpdate().catch(() => {});
        interaction = await ctx.queue.next(SESSION_IDLE_MS);
    }
    if (interaction?.customId === 'tasfiyah_members_roles') {
        await respondWithUpdate(ctx, interaction, notice('⏳ جاري تحميل الرولات...'));
        return 'roles';
    }
    if (interaction) await respondWithUpdate(ctx, interaction, sessionEndPayload(ctx));
    else await safeEditMessage(ctx.sentMessage, sessionEndPayload(ctx));
    return 'end';
}

// يرجع { ended } إذا انتهت الجلسة، أو {} للرجوع للقائمة، أو { results } بعد التنفيذ.
async function previewAndApply(ctx, interaction, memberIds, selectedRoleIds) {
    const { guild, message, options } = ctx;
    const protectedRoleIds = new Set(loadTasfiyahConfig().protectedRoleIds);
    const targetRoleIds = await getRemovableRoleIds(guild, [
        ...selectedRoleIds,
        ...(options.adminMode ? options.cleanupRoleIds : [])
    ], selectedRoleIds.filter((roleId) => options.administratorRoleIds.includes(roleId)));
    const roleIds = targetRoleIds.filter((roleId) => !protectedRoleIds.has(roleId));
    const blockedIds = targetRoleIds.filter((roleId) => protectedRoleIds.has(roleId));
    const administratorIds = roleIds.filter((roleId) => isAdministratorRole(guild.roles.cache.get(roleId)));
    const large = memberIds.length >= 50;

    const mentions = (ids) => shortList(ids.map((id) => `<@&${id}>`), 8);
    const buttons = [
        !options.dryRun && roleIds.length > 0 && makeButton('tasfiyah_preview_confirm', `تأكيد (${memberIds.length})`, ButtonStyle.Success),
        makeButton('tasfiyah_preview_back', 'رجوع', ButtonStyle.Secondary),
        makeButton('tasfiyah_preview_cancel', 'إلغاء', ButtonStyle.Danger)
    ].filter(Boolean);
    await respondWithUpdate(ctx, interaction, buildPanel({
        title: options.dryRun ? 'Preview' : 'Confirm',
        subtitle: options.dryRun ? 'معاينة فقط، لن يتم تعديل أي عضو.' : 'راجع البيانات قبل التأكيد.',
        color: 'danger',
        blocks: [
            LINE,
            `${row('Members', memberIds.length)}\n${shortList(memberIds.map((id) => `<@${id}>`))}`,
            GAP,
            `${row('Roles', roleIds.length)}\n${mentions(roleIds)}`,
            administratorIds.length > 0 && `${row('Administrator', administratorIds.length)}\n${mentions(administratorIds)}`,
            blockedIds.length > 0 && `${row('Protected', blockedIds.length)}\n${mentions(blockedIds)}`,
            GAP,
            row('Period', describePeriod(ctx.period)),
            row('Responsibilities', options.adminMode ? 'تنشال معهم' : 'بدون تغيير'),
            large && '⚠️ عدد كبير من الأعضاء، راجع الاختيار جيدًا.',
            LINE,
            new ActionRowBuilder().addComponents(buttons)
        ]
    }));

    let answer;
    while (true) {
        answer = await ctx.queue.next(2 * 60 * 1000);
        if (!answer) {
            await closeSession(ctx, 'انتهت مهلة المعاينة وتم إلغاء العملية تلقائيًا.');
            return { ended: true };
        }
        if (answer.customId?.startsWith('tasfiyah_preview_')) break;
        // نافذة مخصص قديمة أو ضغطة من الشاشة السابقة.
        await answer.deferUpdate().catch(() => {});
    }
    options.releaseLock.touch();
    if (answer.customId === 'tasfiyah_preview_cancel') {
        await respondWithUpdate(ctx, answer, sessionEndPayload(ctx));
        return { ended: true };
    }
    await answer.deferUpdate().catch(() => {});
    if (answer.customId === 'tasfiyah_preview_back') return {};

    // الصلاحيات قد تتغير أثناء بقاء القائمة مفتوحة.
    const executor = await guild.members.fetch({ user: message.author.id, force: true }).catch(() => null);
    const allowed = executor && (options.adminMode
        ? canUseAdminFilter(executor, loadAdminApplicationSettings())
        : hasPermission(executor, loadSettings()));
    if (!allowed || (administratorIds.length > 0 && !isBotOwner(executor.id))) {
        await closeSession(ctx, 'لم تعد تملك صلاحية تنفيذ هذه التصفية.', 'danger');
        return { ended: true };
    }
    return { results: await applyRoleRemoval(ctx, { memberIds, roleIds, blockedIds, executor }) };
}

async function applyRoleRemoval(ctx, { memberIds, roleIds, blockedIds, executor }) {
    const { guild, message, client, options, sentMessage } = ctx;
    const operationId = `TAS-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
    const startedAt = Date.now();
    const total = memberIds.length;
    const thumbnail = guild.iconURL({ dynamic: true });
    const concurrency = total <= 10 ? 2 : total <= 50 ? 4 : 6;
    const counts = { success: 0, failed: 0, skipped: 0, departed: 0, retried: 0 };
    let processed = 0;
    let lastUpdate = 0;
    let protectedSkipped = 0;

    const updateProgress = async (force = false) => {
        options.releaseLock.touch();
        const now = Date.now();
        // ديسكورد يحد تعديل الرسالة، فلا نعدلها أكثر من مرة كل ثانيتين.
        if (!force && now - lastUpdate < 2000) return;
        lastUpdate = now;
        const eta = processed > 0 ? formatEta(((now - startedAt) / processed) * (total - processed)) : 'يتم الحساب...';
        await safeEditMessage(sentMessage, buildPanel({
            title: 'Processing',
            subtitle: `${buildProgressBar(processed, total, 12)}  ${formatPercent(processed, total)}`,
            blocks: [
                LINE,
                [
                    row('Done', `${processed} / ${total}`),
                    row('Success', counts.success),
                    row('Failed', counts.failed),
                    row('Skipped', counts.skipped + counts.departed),
                    row('Time Left', eta)
                ].join('\n')
            ]
        }));
    };

    const processMember = async (memberId) => {
        let member;
        try {
            member = guild.members.cache.get(memberId) || await guild.members.fetch(memberId);
        } catch (error) {
            if (error?.code === 10007 || error?.code === 10013) return { status: 'departed', memberId, reason: 'غادر العضو السيرفر.' };
            return { status: 'failed', memberId, reason: formatFailureReason(error) };
        }
        const protection = getProtectionReason(member, executor);
        if (protection) return { status: 'skipped', memberId, reason: protection };

        protectedSkipped += blockedIds.filter((roleId) => member.roles.cache.has(roleId)).length;
        const roles = roleIds.map((roleId) => guild.roles.cache.get(roleId)).filter((role) => role && member.roles.cache.has(role.id));
        if (roles.length === 0) return { status: 'skipped', memberId, reason: 'لا يملك الرولات المحددة وقت التنفيذ.' };

        const removal = await withDiscordRetry(() => member.roles.remove(roles, `Tasfiyah by ${message.author.id}`));
        if (removal.error?.code === 10007) return { status: 'departed', memberId, reason: 'غادر العضو السيرفر.' };
        if (removal.error) return { status: 'failed', memberId, reason: formatFailureReason(removal.error) };
        return { status: 'success', memberId, member, roleIds: roles.map((role) => role.id), retried: removal.attempts > 1 };
    };

    await updateProgress(true);
    const results = await mapWithConcurrency(memberIds, concurrency, async (memberId) => {
        const result = await processMember(memberId).catch((error) => ({ status: 'failed', memberId, reason: formatFailureReason(error) }));
        counts[result.status] += 1;
        if (result.retried) counts.retried += 1;
        processed += 1;
        await updateProgress();
        return result;
    });

    const succeeded = results.filter((result) => result.status === 'success');
    let removedResponsibilities = {};
    let removedResponsibilityCount = 0;
    if (options.adminMode && succeeded.length > 0) {
        const cleanup = await removeMembersFromResponsibilities(succeeded.map((result) => result.memberId), client);
        removedResponsibilities = cleanup.removedMembers;
        removedResponsibilityCount = cleanup.removedEntries.reduce((sum, entry) => sum + entry.count, 0);
        if (cleanup.changed) await Promise.resolve(respCommand.updateEmbedMessage?.(client, guild.id)).catch(() => {});
    }

    const buildSummary = (title, dm) => {
        const embed = colorManager.createEmbed()
            .setTitle(title)
            .setThumbnail(thumbnail)
            .addFields(
                field('Operation ID', operationId, false),
                field('Executor', `<@${message.author.id}>`, true),
                field('Period', describePeriod(ctx.period), true),
                field('Members', `**${total}**`, true),
                field('Success', `**${counts.success}**`, true),
                field('Retried Success', `**${counts.retried}**`, true),
                field('Technical Failures', `**${counts.failed}**`, true),
                field('Departed', `**${counts.departed}**`, true),
                field('Skipped', `**${counts.skipped}**`, true),
                field('Protected Roles Skipped', `**${protectedSkipped}**`, true)
            )
            .setTimestamp();
        if (removedResponsibilityCount > 0) embed.addFields(field('Responsibilities Removed', `**${removedResponsibilityCount}**`, true));
        if (dm) embed.addFields(field('DM', `Sent **${dm.sent}** | Failed **${dm.failed}**`, true));
        return embed.addFields(field('Duration', formatEta(Date.now() - startedAt), true));
    };

    // كل جولة لها رسالة نتيجة وزر تراجع مستقل، فلا تلغي جولة جديدة التراجع عن السابقة.
    const canUndo = succeeded.length > 0 && saveUndoOperation(guild.id, operationId, {
        executorId: message.author.id,
        logChannelId: options.logChannelId || null,
        removedRoleEntries: succeeded.map(({ memberId, roleIds: removed }) => ({ memberId, roleIds: removed })),
        removedMembers: removedResponsibilities
    });
    const buildResult = (withUndo) => buildPanel({
        title: 'Done',
        subtitle: 'اكتملت الجولة.',
        color: counts.failed > 0 ? 'warning' : 'success',
        blocks: [
            LINE,
            [
                row('Success', counts.success),
                row('Failed', counts.failed),
                row('Skipped', counts.skipped + counts.departed),
                removedResponsibilityCount > 0 && row('Responsibilities', removedResponsibilityCount)
            ].filter(Boolean).join('\n'),
            withUndo && LINE,
            withUndo && new ActionRowBuilder().addComponents(
                makeButton(`tasfiyah_undo_${operationId}`, 'تراجع', ButtonStyle.Danger)
            )
        ]
    });
    const resultMessage = await message.channel.send(buildResult(canUndo)).catch((error) => {
        console.error('Tasfiyah result message failed:', error?.code || error?.message);
        return null;
    });
    if (canUndo) scheduleUndoExpiry(guild.id, operationId, resultMessage, buildResult(false));

    // الخاص والسجل في الخلفية حتى ترجع القائمة فورًا للجولة التالية.
    void finishInBackground(ctx, { succeeded, results, buildSummary, thumbnail })
        .catch((error) => console.error('Tasfiyah background error:', error));
    return results;
}

async function finishInBackground(ctx, { succeeded, results, buildSummary, thumbnail }) {
    const { guild, options } = ctx;
    let dm = null;
    if (loadTasfiyahConfig().sendDm && succeeded.length > 0) {
        dm = { sent: 0, failed: 0 };
        const embed = colorManager.createEmbed()
            .setTitle(options.title)
            .addFields({ name: 'Details', value: options.dmDetailsText, inline: false })
            .setTimestamp();
        // إرسال خاص جماعي سريع قد يعرّض البوت للتقييد، لذلك التزامن منخفض.
        await mapWithConcurrency(succeeded, 2, async ({ member }) => {
            try {
                await member.send({ embeds: [embed] });
                dm.sent += 1;
            } catch (error) {
                dm.failed += 1;
            }
        });
    }

    const logChannel = options.logChannelId ? guild.channels.cache.get(options.logChannelId) : null;
    if (!logChannel) return;
    await logChannel.send({ embeds: [buildSummary(options.logTitle, dm)] }).catch(() => {});
    const linesFor = (status) => results
        .filter((result) => result.status === status)
        .map((result) => `<@${result.memberId}>${result.reason ? ` — ${result.reason}` : ''}`);
    for (const [status, title] of [
        ['success', '✅ الأعضاء الذين تم تصفيتهم'],
        ['failed', '❌ الأعضاء الذين فشلوا'],
        ['skipped', '⏭️ الأعضاء الذين تم تجاوزهم'],
        ['departed', '🚪 أعضاء غادروا السيرفر']
    ]) {
        const lines = linesFor(status);
        if (lines.length === 0) continue;
        for (const embed of buildDetailEmbeds(title, lines, thumbnail)) {
            await logChannel.send({ embeds: [embed] }).catch(() => {});
        }
    }
}
