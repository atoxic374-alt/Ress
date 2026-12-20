const { getBotConfigPath, getDataDir } = require('../utils/storagePaths');
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, RoleSelectMenuBuilder, AuditLogEvent, PermissionFlagsBits } = require('discord.js');
const fs = require('fs');
const path = require('path');
const colorManager = require('../utils/colorManager.js');
const { isUserBlocked } = require('./block.js');
const { isChannelBlocked } = require('./chatblock.js');
const { getDatabase } = require('../utils/database.js');
const promoteManager = require('../utils/promoteManager');
const moment = require('moment-timezone');
const respCommand = require('./resp.js');

const name = 'تصفيه';

const dataDir = typeof getDataDir === 'function' ? getDataDir() : path.join(__dirname, '..', 'data');
const interactiveRolesPath = path.join(dataDir, 'interactiveRoles.json');
const adminApplicationsPath = path.join(dataDir, 'adminApplications.json');
const responsibilitiesPath = path.join(dataDir, 'responsibilities.json');
const roleGrantHistoryPath = path.join(dataDir, 'roleGrantHistory.json');
const undoOperationsPath = path.join(dataDir, 'tasfiyahUndo.json');
const tasfiyahConfigPath = path.join(dataDir, 'tasfiyahConfig.json');
let cachedAdminApplications = null;
let cachedAdminApplicationsMtime = null;
let cachedResponsibilities = null;
let cachedResponsibilitiesMtime = null;
const activeTasfiyahGuilds = new Map();
const auditGrantCacheStore = new Map();
const activeUndoOperations = new Map();

// Rate-limit / cooldown settings for single-user & multi-user spam protection
const USER_COOLDOWN_MS = 10 * 1000;
const GUILD_COOLDOWN_MS = 5 * 1000;
const GUILD_RUN_COOLDOWN_MS = 30 * 1000;
const COOLDOWN_NOTICE_MS = 5 * 1000;
const userCommandCooldowns = new Map();
const guildCommandCooldowns = new Map();
const guildRunCooldowns = new Map();
const cooldownNoticeTimestamps = new Map();

function pruneExpiredCooldowns(map, now) {
    if (map.size < 200) return;
    for (const [key, expiresAt] of map.entries()) {
        if (expiresAt <= now) map.delete(key);
    }
}

function checkTasfiyahCooldown(guildId, userId, isRunMode = false) {
    const now = Date.now();
    pruneExpiredCooldowns(userCommandCooldowns, now);
    pruneExpiredCooldowns(guildCommandCooldowns, now);
    pruneExpiredCooldowns(guildRunCooldowns, now);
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

    if (isRunMode) {
        const runRemaining = (guildRunCooldowns.get(guildId) || 0) - now;
        if (runRemaining > 0) {
            return { blocked: true, reason: 'run', remainingSec: Math.max(1, Math.ceil(runRemaining / 1000)) };
        }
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

function updatePersistedUndo(guildId, patch) {
    const data = readUndoOperations();
    const current = data[guildId] || {};
    data[guildId] = { ...current, ...patch };
    writeUndoOperations(data);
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

function invalidateUndoOperation(guildId) {
    const operation = activeUndoOperations.get(guildId);
    if (!operation) return;
    updatePersistedUndo(guildId, { status: 'replaced', updatedAt: Date.now() });
    operation.collector?.stop('replaced');
    operation.message?.edit({ components: [] }).catch(() => {});
    activeUndoOperations.delete(guildId);
}

function registerUndoOperation(guildId, operation) {
    invalidateUndoOperation(guildId);
    const expiresAt = Date.now() + 10 * 60 * 1000;
    const record = { ...operation, expiresAt };
    const cleanup = setTimeout(() => {
        if (activeUndoOperations.get(guildId) === record) {
            activeUndoOperations.delete(guildId);
            updatePersistedUndo(guildId, { status: 'expired', updatedAt: Date.now() });
            record.collector?.stop('expired');
            record.message?.edit({ components: [] }).catch(() => {});
        }
    }, 10 * 60 * 1000);
    cleanup.unref?.();
    record.cleanup = () => {
        clearTimeout(cleanup);
        if (activeUndoOperations.get(guildId) === record) activeUndoOperations.delete(guildId);
    };
        updatePersistedUndo(guildId, {
        operationId: record.operationId || record.token,
        executorId: record.executorId,
        messageId: record.message?.id,
        logChannelId: record.logChannelId || null,
        removedRoleEntries: (record.removedRoleEntries || []).map((entry) => ({
            memberId: entry.memberId,
            roleIds: entry.roleIds,
            removedAt: entry.removedAt || Date.now()
        })),
        removedMembers: record.removedMembers || {},
        createdAt: Date.now(),
        expiresAt,
        status: 'active'
    });
    activeUndoOperations.set(guildId, record);
    return record;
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

    const protectedRoleIds = new Set(loadTasfiyahConfig().protectedRoleIds);
    let success = 0;
    const failed = [];
    const concurrency = removedRoleEntries.length <= 10 ? 2 : removedRoleEntries.length <= 50 ? 4 : 6;

    await mapWithConcurrency(removedRoleEntries, concurrency, async (entry) => {
        const member = guild.members.cache.get(entry.memberId) || await guild.members.fetch(entry.memberId).catch(() => null);
        if (!member) {
            failed.push({ memberId: entry.memberId, reason: 'تعذر جلب العضو.' });
            return;
        }

        const restorableRoles = entry.roleIds
            .filter((roleId) => !protectedRoleIds.has(String(roleId)))
            .map((roleId) => guild.roles.cache.get(roleId))
            .filter((role) => role && !role.managed && role.position < botHighestPosition && !member.roles.cache.has(role.id));

        if (restorableRoles.length === 0) {
            failed.push({ memberId: entry.memberId, reason: 'لا توجد رولات قابلة للإرجاع حاليًا.' });
            return;
        }

        try {
            await member.roles.add(restorableRoles, 'Tasfiyah undo');
            success += 1;
        } catch (error) {
            failed.push({ memberId: entry.memberId, reason: formatFailureReason(error) });
        }
    });

    const responsibilityResult = await restoreMembersToResponsibilities(removedMembers, client);
    if (responsibilityResult.restored > 0 && typeof respCommand.updateEmbedMessage === 'function' && client) {
        await respCommand.updateEmbedMessage(client, guild.id).catch(() => {});
    }
    return { success, failed, responsibilityResult };
}

function acquireTasfiyahLock(guildId) {
    if (!guildId || activeTasfiyahGuilds.has(guildId)) return null;
    const token = `${guildId}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const leaseDuration = 20 * 60 * 1000;
    let released = false;
    let expiryTimer;
    const renew = () => {
        if (released) return;
        if (activeTasfiyahGuilds.get(guildId)?.token !== token) {
            clearInterval(heartbeat);
            return;
        }
        clearTimeout(expiryTimer);
        expiryTimer = setTimeout(() => {
            if (activeTasfiyahGuilds.get(guildId)?.token === token) {
                activeTasfiyahGuilds.delete(guildId);
            }
            clearInterval(heartbeat);
        }, leaseDuration);
        expiryTimer.unref?.();
    };
    const heartbeat = setInterval(renew, 30 * 1000);
    heartbeat.unref?.();
    activeTasfiyahGuilds.set(guildId, { token, renew });
    renew();
    const release = (options = {}) => {
        if (released) return;
        released = true;
        clearTimeout(expiryTimer);
        clearInterval(heartbeat);
        if (activeTasfiyahGuilds.get(guildId)?.token === token) {
            activeTasfiyahGuilds.delete(guildId);
        }
        if (!options?.skipCooldown) {
            guildRunCooldowns.set(guildId, Date.now() + GUILD_RUN_COOLDOWN_MS);
        }
    };
    release.touch = renew;
    release.token = token;
    return release;
}

async function validateTasfiyahPermissions(message, logChannelId = null) {
    const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
    if (!botMember) return ['تعذر العثور على عضو البوت داخل السيرفر.'];

    const missing = [];
    if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles)) missing.push('ManageRoles');
    const executionPermissions = message.channel.permissionsFor(botMember);
    if (!executionPermissions?.has(PermissionFlagsBits.ViewChannel)) missing.push('ViewChannel في قناة التنفيذ');
    if (!executionPermissions?.has(PermissionFlagsBits.SendMessages)) missing.push('SendMessages في قناة التنفيذ');
    if (!executionPermissions?.has(PermissionFlagsBits.EmbedLinks)) missing.push('EmbedLinks في قناة التنفيذ');

    if (logChannelId) {
        const logChannel = message.guild.channels.cache.get(logChannelId)
            || await message.guild.channels.fetch(logChannelId).catch(() => null);
        if (!logChannel) {
            missing.push('قناة السجل غير موجودة');
        } else {
            const logPermissions = logChannel.permissionsFor(botMember);
            if (!logPermissions?.has(PermissionFlagsBits.ViewChannel)) missing.push('ViewChannel في قناة السجل');
            if (!logPermissions?.has(PermissionFlagsBits.SendMessages)) missing.push('SendMessages في قناة السجل');
            if (!logPermissions?.has(PermissionFlagsBits.EmbedLinks)) missing.push('EmbedLinks في قناة السجل');
        }
    }
    return missing;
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
    const approvers = settings?.settings?.approvers;
    if (!approvers) return false;

    if (approvers.type === 'owners') {
        return isBotOwner;
    }

    if (approvers.type === 'roles') {
        const config = loadTasfiyahConfig();
        const configuredRoles = config.adminApprovers.length > 0 ? config.adminApprovers : approvers.list;
        return member.roles.cache.some(role => configuredRoles.includes(role.id));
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

function isOwnerOrBotOwner(member) {
    return Boolean(member && (member.guild?.ownerId === member.id || getBotOwners().includes(String(member.id))));
}

function getApproverRoleIds(settings) {
    const approvers = settings?.settings?.approvers;
    if (Array.isArray(approvers)) return approvers.map(String);
    if (approvers?.type === 'roles' && Array.isArray(approvers.list)) return approvers.list.map(String);
    return [];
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

async function getRemovableRoleIds(guild, roleIds = []) {
    const uniqueRoleIds = [...new Set(Array.isArray(roleIds) ? roleIds : [])];
    if (uniqueRoleIds.length === 0) return [];

    // جلب رتبة البوت مرة واحدة ثم فحص جميع الرولات محليًا بسرعة.
    const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
    const botHighestPosition = botMember?.roles?.highest?.position;
    if (!Number.isFinite(botHighestPosition)) return [];

    return uniqueRoleIds.filter((roleId) => {
        const role = guild.roles.cache.get(roleId);
        return Boolean(role && !role.managed && !isAdministratorRole(role) && role.position < botHighestPosition);
    });
}

function formatDuration(milliseconds) {
    if (!milliseconds || milliseconds <= 0) return '0';

    const totalSeconds = Math.floor(milliseconds / 1000);
    const totalMinutes = Math.floor(totalSeconds / 60);
    const totalHours = Math.floor(totalMinutes / 60);
    const days = Math.floor(totalHours / 24);

    const hours = totalHours % 24;
    const minutes = totalMinutes % 60;

    const parts = [];
    if (days > 0) parts.push(`${days}d`);
    if (hours > 0) parts.push(`${hours}h`);
    if (minutes > 0) parts.push(`${minutes}m`);

    return parts.length > 0 ? parts.join(' and ') : 'أقل من دقيقة';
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

async function getMemberRoleAgeText(guild, memberId, roleIds = [], auditGrantCache = null, history = {}) {
    try {
        if (!guild || !guild.id || !memberId || !Array.isArray(roleIds) || roleIds.length === 0) {
            return 'N/A';
        }

        const userHistory = history?.[guild.id]?.[memberId];
        const now = Date.now();
        const storedAges = Object.values(roleIds
            .map((roleId) => Number(userHistory?.[roleId] || 0))
            .filter((stamp) => Number.isFinite(stamp) && stamp > 0 && stamp <= now)
            .map((stamp) => now - stamp));

        const auditAges = (auditGrantCache && typeof auditGrantCache === 'object')
            ? roleIds
                .map((roleId) => Number(auditGrantCache?.[memberId]?.[roleId] || 0))
                .filter((stamp) => Number.isFinite(stamp) && stamp > 0 && stamp <= now)
                .map((stamp) => now - stamp)
            : [];

        const allReliableAges = [...storedAges, ...auditAges];
        if (allReliableAges.length === 0) {
            return 'N/A';
        }

        // نعرض الأقدم دائمًا حتى لا يتجدد العمر عند سحب/إعادة إعطاء الرول لاحقًا
        return formatShortDuration(Math.max(...allReliableAges));
    } catch (error) {
        console.error('Error while reading role grant history:', error);
        return 'N/A';
    }
}

async function buildAuditGrantCache(guild, roleIds = [], memberIds = [], maxPages = 12) {
    const cache = {};

    try {
        if (!guild || !Array.isArray(roleIds) || roleIds.length === 0 || !Array.isArray(memberIds) || memberIds.length === 0) {
            return cache;
        }

        const safeRoleIds = [...new Set(roleIds)].filter((id) => typeof id === 'string');
        const safeMemberIds = [...new Set(memberIds)].filter((id) => typeof id === 'string');
        const roleSet = new Set(safeRoleIds);
        const memberSet = new Set(safeMemberIds);
        const pendingMembers = new Set(safeMemberIds);
        const cacheKey = `${guild.id}:${[...safeRoleIds].sort().join(',')}:${[...safeMemberIds].sort().join(',')}`;
        const cached = auditGrantCacheStore.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) return cached.value;

        let before = null;
        const pageLimit = Math.min(12, Math.max(1, Number(maxPages) || 12));
        const fetchAuditPage = async (cursor) => {
            try {
                return await Promise.race([
                    guild.fetchAuditLogs({
                        type: AuditLogEvent.MemberRoleUpdate,
                        limit: 100,
                        ...(cursor ? { before: cursor } : {})
                    }),
                    new Promise((resolve) => setTimeout(() => resolve(null), 5000))
                ]);
            } catch (error) {
                console.warn('Tasfiyah audit log unavailable:', error.code || error.message);
                return null;
            }
        };

        for (let page = 0; page < pageLimit; page += 1) {
            const logs = await fetchAuditPage(before);

            if (!logs || !logs.entries || logs.entries.size === 0) break;

            for (const entry of logs.entries.values()) {
                const targetId = entry?.target?.id;
                if (!targetId || !memberSet.has(targetId)) continue;

                const addedChange = (entry.changes || []).find((change) => change?.key === '$add' && Array.isArray(change.new));
                if (!addedChange) continue;

                const addedRoles = addedChange.new
                    .map((item) => item?.id)
                    .filter((id) => id && roleSet.has(id));

                if (addedRoles.length === 0) continue;

                if (!cache[targetId]) cache[targetId] = {};
                const createdAt = Number(entry.createdTimestamp);
                if (!Number.isFinite(createdAt) || createdAt <= 0 || createdAt > Date.now()) continue;

                for (const roleId of addedRoles) {
                    if (!cache[targetId][roleId] || createdAt < cache[targetId][roleId]) {
                        cache[targetId][roleId] = createdAt;
                    }
                }

                const foundRolesCount = Object.keys(cache[targetId] || {}).length;
                if (foundRolesCount >= roleSet.size) {
                    pendingMembers.delete(targetId);
                }
            }

            before = logs.entries.last()?.id;
            if (!before) break;
            if (pendingMembers.size === 0) break;
        }

        auditGrantCacheStore.set(cacheKey, { value: cache, expiresAt: Date.now() + 60 * 1000 });
        if (auditGrantCacheStore.size > 100) {
            const oldestKey = auditGrantCacheStore.keys().next().value;
            if (oldestKey) auditGrantCacheStore.delete(oldestKey);
        }
        return cache;
    } catch (error) {
        console.error('Error while building audit grant cache:', error);
        return {};
    }
}

function getLiveVoiceDuration(userId, fromTimestamp) {
    if (global.client && global.client.voiceSessions && global.client.voiceSessions.has(userId)) {
        const session = global.client.voiceSessions.get(userId);
        if (session && !session.isAFK) {
            const now = Date.now();
            const candidateStarts = [
                session.lastTrackedTime,
                session.startTime,
                session.sessionStartTime
            ]
                .map(Number)
                .filter((value) => Number.isFinite(value) && value > 0 && value <= now);
            const safeFromTimestamp = Number(fromTimestamp);
            const effectiveFrom = Number.isFinite(safeFromTimestamp) && safeFromTimestamp > 0
                ? Math.min(safeFromTimestamp, now)
                : 0;
            const liveStart = candidateStarts[0];
            if (!Number.isFinite(liveStart)) return 0;

            const effectiveStart = Math.max(liveStart, effectiveFrom);
            const duration = now - effectiveStart;
            return Number.isFinite(duration) && duration > 0 ? duration : 0;
        }
    }
    return 0;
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

async function collectMembersForRoles(guild, roleIds = [], options = {}) {
    const selectedRoleIds = new Set(roleIds.map(String));
    if (selectedRoleIds.size === 0) return new Map();

    const membersMap = new Map();
    const refreshMembers = Boolean(options.refreshMembers);
    const roleGrantHistory = options.roleGrantHistory || {};

    if (refreshMembers) {
        // جلب كامل صريح فقط عند طلب `تصفيه refresh`.
        const allMembers = await guild.members.fetch();
        for (const member of allMembers.values()) {
            if (member.user?.bot) continue;
            const hasSelectedRole = member.roles.cache.some((role) => selectedRoleIds.has(String(role.id)));
            if (hasSelectedRole) membersMap.set(member.id, member);
        }
        return membersMap;
    }

    // الوضع الافتراضي: استخدام الكاش + جلب انتقائي (Targeted Fetch) للآيديات المسجّلة فقط.
    for (const member of guild.members.cache.values()) {
        if (member.user?.bot) continue;
        const hasSelectedRole = member.roles.cache.some((role) => selectedRoleIds.has(String(role.id)));
        if (hasSelectedRole) membersMap.set(member.id, member);
    }

    const guildHistory = roleGrantHistory?.[guild.id] || {};
    const missingCandidateIds = [];
    for (const [userId, rolesObj] of Object.entries(guildHistory)) {
        if (membersMap.has(userId) || guild.members.cache.has(userId)) continue;
        if (!rolesObj || typeof rolesObj !== 'object') continue;
        const hasRecordedSelectedRole = Object.keys(rolesObj).some((rId) => selectedRoleIds.has(String(rId)));
        if (hasRecordedSelectedRole) missingCandidateIds.push(userId);
    }

    for (const chunk of chunkArray(missingCandidateIds, 100)) {
        try {
            const fetched = await guild.members.fetch({ user: chunk });
            for (const member of fetched.values()) {
                if (member.user?.bot) continue;
                const hasSelectedRole = member.roles.cache.some((role) => selectedRoleIds.has(String(role.id)));
                if (hasSelectedRole) membersMap.set(member.id, member);
            }
        } catch (error) {
            console.warn('Tasfiyah targeted member fetch batch failed:', error?.code || error?.message);
        }
    }

    return membersMap;
}

function getSmartLowestMemberIds(stats = []) {
    if (!Array.isArray(stats) || stats.length === 0) return new Set();

    const voiceValues = stats.map((stat) => Math.max(0, Number(stat.voiceTime) || 0)).sort((a, b) => a - b);
    const messageValues = stats.map((stat) => Math.max(0, Number(stat.messages) || 0)).sort((a, b) => a - b);
    const protectionIndex = Math.floor((stats.length - 1) * 0.7);
    const strongVoiceThreshold = voiceValues[protectionIndex] || 0;
    const strongMessageThreshold = messageValues[protectionIndex] || 0;
    const maxVoice = voiceValues[voiceValues.length - 1] || 0;
    const maxMessages = messageValues[messageValues.length - 1] || 0;

    const ranked = stats.map((stat) => {
        const voiceTime = Math.max(0, Number(stat.voiceTime) || 0);
        const messages = Math.max(0, Number(stat.messages) || 0);
        const voiceRatio = maxVoice > 0 ? voiceTime / maxVoice : 0;
        const messageRatio = maxMessages > 0 ? messages / maxMessages : 0;
        return {
            id: stat.member.id,
            activityScore: (voiceRatio * 0.5) + (messageRatio * 0.5),
            protected: (strongVoiceThreshold > 0 && voiceTime >= strongVoiceThreshold)
                || (strongMessageThreshold > 0 && messages >= strongMessageThreshold)
        };
    }).sort((a, b) => a.activityScore - b.activityScore);

    const targetCount = Math.max(1, Math.ceil(stats.length * 0.2));
    return new Set(
        ranked
            .filter((item) => !item.protected)
            .slice(0, targetCount)
            .map((item) => item.id)
    );
}

const SMART_MODE_LABELS = {
    smart: 'Smart selection chooses the lowest 20% and protects members with strong voice or chat activity.',
    messages: 'الأقل رسائل: يحدد أقل 20% من الأعضاء في عدد الرسائل.',
    voice: 'الأقل صوت: يحدد أقل 20% من الأعضاء في وقت الصوت.',
    zero: 'صفر نشاط: يحدد الأعضاء اللي عندهم 0 صوت و 0 رسائل.',
    zero_messages: 'صفر رسائل: يحدد الأعضاء اللي عندهم 0 رسائل.',
    zero_voice: 'صفر صوت: يحدد الأعضاء اللي عندهم 0 صوت.'
};

function getLowestMemberIdsByMode(stats = [], mode = 'smart') {
    if (!Array.isArray(stats) || stats.length === 0) return new Set();
    if (mode === 'smart') return getSmartLowestMemberIds(stats);

    const targetCount = Math.max(1, Math.ceil(stats.length * 0.2));
    if (mode === 'messages') {
        return new Set(
            [...stats]
                .sort((a, b) => (Math.max(0, Number(a.messages) || 0) - Math.max(0, Number(b.messages) || 0)))
                .slice(0, targetCount)
                .map((stat) => stat.member.id)
        );
    }
    if (mode === 'voice') {
        return new Set(
            [...stats]
                .sort((a, b) => (Math.max(0, Number(a.voiceTime) || 0) - Math.max(0, Number(b.voiceTime) || 0)))
                .slice(0, targetCount)
                .map((stat) => stat.member.id)
        );
    }
    if (mode === 'zero') {
        return new Set(
            stats
                .filter((stat) => (Number(stat.voiceTime) || 0) <= 0 && (Number(stat.messages) || 0) <= 0)
                .map((stat) => stat.member.id)
        );
    }
    if (mode === 'zero_messages') {
        return new Set(
            stats
                .filter((stat) => (Number(stat.messages) || 0) <= 0)
                .map((stat) => stat.member.id)
        );
    }
    if (mode === 'zero_voice') {
        return new Set(
            stats
                .filter((stat) => (Number(stat.voiceTime) || 0) <= 0)
                .map((stat) => stat.member.id)
        );
    }
    return getSmartLowestMemberIds(stats);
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

async function removeRolesWithRetry(member, roles, reason, maxRetries = 2) {
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        try {
            await member.roles.remove(roles, reason);
            return { success: true, retried: attempt > 0, attempts: attempt + 1 };
        } catch (error) {
            if (!isRetryableDiscordError(error) || attempt >= maxRetries) {
                return { success: false, retried: attempt > 0, attempts: attempt + 1, error };
            }
            await wait(getRetryDelay(error, attempt));
        }
    }
    return { success: false, retried: true, attempts: maxRetries + 1, error: new Error('انتهت محاولات الحذف.') };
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
    return { name: `**${label}**`, value: String(value ?? 'N/A'), inline };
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
    const adminRoleLines = promoteManager.getAdminRoles()
        .map((roleId) => message.guild.roles.cache.get(roleId))
        .filter((role) => isLetterRole(role) && !isAdministratorRole(role))
        .map((role) => `${role.name} (${role.members.size} members)`);
    const adminRoleChunks = adminRoleLines.length > 0 ? chunkLines(adminRoleLines, 950) : ['**None**'];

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
            field('Usage', '`تصفيه` للتفاعلي أو `تصفيه admin` للإداري، `تصفيه refresh` للجلب الكامل، `تصفيه dm on/off`.', false)
        )
        .setTimestamp();
}

function buildRoleFields(roleIds, guild, fieldName = 'Roles') {
    const roleMentions = formatRoleMentions(roleIds, guild);
    const chunks = chunkLines(roleMentions === 'لا يوجد' ? [] : roleMentions.split('، '), 950);
    return chunks.map((chunk, index) => ({
        name: chunks.length > 1 ? `${fieldName} (${index + 1}/${chunks.length})` : fieldName,
        value: chunk,
        inline: false
    }));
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
    const data = readUndoOperations();
    const operation = data[interaction.guildId];
    const operationId = interaction.customId.replace('tasfiyah_undo_', '');
    const activeOperation = activeUndoOperations.get(interaction.guildId);
    if (activeOperation?.message?.id === operationId) return false;
    if (!operation || operation.messageId !== operationId || operation.status !== 'active') {
        await interaction.reply({ content: '**انتهت صلاحية عملية التراجع أو تم استخدامها.**', ephemeral: true }).catch(() => {});
        return true;
    }
    if (Number(operation.expiresAt) <= Date.now()) {
        updatePersistedUndo(interaction.guildId, { status: 'expired', updatedAt: Date.now() });
        await interaction.reply({ content: '**انتهت صلاحية عملية التراجع.**', ephemeral: true }).catch(() => {});
        return true;
    }
    if (interaction.user.id !== operation.executorId) {
        await interaction.reply({ content: '**هذا الزر متاح لمنفذ التصفية فقط.**', ephemeral: true }).catch(() => {});
        return true;
    }

    updatePersistedUndo(interaction.guildId, { status: 'used', updatedAt: Date.now() });
    await interaction.deferUpdate().catch(() => {});
    const undoResult = await undoRemovedRoles(
        interaction.guild,
        operation.removedRoleEntries || [],
        operation.removedMembers || {},
        client
    );
    const failedCount = undoResult.failed.length + (undoResult.responsibilityResult?.failed?.length || 0);
    const undoEmbed = colorManager.createEmbed()
        .setTitle(failedCount === 0 ? '↩️ **تم التراجع**' : '⚠️ **تم التراجع جزئيًا**')
        .setDescription('تمت محاولة استعادة بيانات عملية التصفية المحفوظة.')
        .addFields(
            field('Members Restored', `**${undoResult.success}**`, true),
            field('Responsibilities Restored', `**${undoResult.responsibilityResult?.restored || 0}**`, true),
            field('Restore Failures', `**${failedCount}**`, true)
        )
        .setTimestamp();
    await safeEditMessage(interaction.message, { embeds: [undoEmbed], components: [] });
    updatePersistedUndo(interaction.guildId, { status: 'completed', updatedAt: Date.now() });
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

        const isAdminMode = args?.[0]?.toLowerCase() === 'admin';
        const isConfigMode = args?.[0]?.toLowerCase() === 'col';
        const isStatusMode = args?.[0]?.toLowerCase() === 'status';
        const isProtectMode = args?.[0]?.toLowerCase() === 'protect';
        const isDmMode = args?.[0]?.toLowerCase() === 'dm';
        const extraModes = (args || []).slice(1).map((value) => String(value).toLowerCase());
        const isDryRun = extraModes.includes('preview') || extraModes.includes('dry-run');
        const refreshMembers = extraModes.includes('refresh');
        const isRunMode = !isStatusMode && !isConfigMode && !isProtectMode && !isDmMode;

        const cooldownState = checkTasfiyahCooldown(message.guild.id, message.author.id, isRunMode);
        if (cooldownState.blocked) {
            if (shouldSendCooldownNotice(message.guild.id, message.author.id)) {
                const reasonText = cooldownState.reason === 'run'
                    ? 'تم إنهاء عملية تصفية للتو في هذا السيرفر.'
                    : cooldownState.reason === 'guild'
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
            const promoteSettings = promoteManager.getSettings();
            const adminLogChannelId = adminSettings?.requestChannel
                || adminSettings?.settings?.requestChannel
                || promoteSettings?.logChannel
                || null;
            const adminRoles = promoteManager.getAdminRoles()
                .filter((roleId) => message.guild.roles.cache.has(roleId));

            if (!canUseAdminFilter(message.member, adminSettings)) {
                await message.reply('**❌ لا تملك صلاحية لاستخدام تصفية الإدارة.**');
                return;
            }

            if (adminRoles.length === 0) {
                await message.reply('**❌ لا توجد رولات إدارية محددة في Adminroles.**');
                return;
            }

            const missingPermissions = await validateTasfiyahPermissions(message, adminLogChannelId);
            if (missingPermissions.length > 0) {
                await message.reply(`**❌ لا يمكن بدء التصفية. الصلاحيات/المتطلبات الناقصة:**\n${missingPermissions.map((item) => `• ${item}`).join('\n')}`);
                return;
            }

            const releaseLock = acquireTasfiyahLock(message.guild.id);
            if (!releaseLock) {
                await message.reply('**⏳ توجد تصفية قيد التنفيذ على هذا السيرفر. انتظر حتى تنتهي.**');
                return;
            }
            invalidateUndoOperation(message.guild.id);
            const letterAdminRoles = adminRoles.filter((roleId) => {
                const role = message.guild.roles.cache.get(roleId);
                return isLetterRole(role) && !isAdministratorRole(role);
            });
            if (letterAdminRoles.length === 0) {
                releaseLock({ skipCooldown: true });
                await message.reply('**❌ لا توجد رولات إدارية حرفية قابلة للتصفية (تم تجاهل رولات Administrator).**');
                return;
            }
            const visualAdminRoles = adminRoles.filter((roleId) => {
                const role = message.guild.roles.cache.get(roleId);
                return !isLetterRole(role) && !isAdministratorRole(role);
            });
            await startRoleSelection(message, client, letterAdminRoles, null, {
                title: 'Admin Letter Roles',
                description: '**اختر رولًا حرفيًا أو أكثر لتحديد الأعضاء. ستتم إزالة الرول الحرفي والرول الظاهري منهم (ما عدا Administrator).**',
                logChannelId: promoteSettings?.logChannel,
                logTitle: 'Admin filter log',
                removeAllAdminRoles: true,
                allAdminRoleIds: [...new Set([...visualAdminRoles, ...letterAdminRoles])],
                resultTitle: 'Admin roles',
                dmDetailsText: 'تمت تصفيتك وإزالة رولك الإداري الحرفي والظاهري.',
                removeResponsibilitiesOnSuccess: true,
                dryRun: isDryRun,
                refreshMembers,
                releaseLock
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

        const missingPermissions = await validateTasfiyahPermissions(message, settings?.settings?.requestChannel || null);
        if (missingPermissions.length > 0) {
            await message.reply(`**❌ لا يمكن بدء التصفية. الصلاحيات/المتطلبات الناقصة:**\n${missingPermissions.map((item) => `• ${item}`).join('\n')}`);
            return;
        }

        const releaseLock = acquireTasfiyahLock(message.guild.id);
        if (!releaseLock) {
            await message.reply('**⏳ توجد تصفية قيد التنفيذ على هذا السيرفر. انتظر حتى تنتهي.**');
            return;
        }
        invalidateUndoOperation(message.guild.id);
        await startRoleSelection(message, client, interactiveRoleIds, settings, {
            logChannelId: settings?.settings?.requestChannel,
            resultTitle: 'Active roles',
            dmDetailsText: 'تم تصفيتك وازاله رولك التفاعلي.',
            dryRun: isDryRun,
            refreshMembers,
            releaseLock
        });
    }
};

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
        saveTasfiyahConfig({ ...config, protectedRoleIds });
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
            const nextConfig = {
                ...config,
                interactiveApprovers: selected.interactive || config.interactiveApprovers,
                adminApprovers: selected.admin || config.adminApprovers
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

async function startRoleSelection(message, client, roleIds, settings, options = {}) {
    const removableRoleIds = await getRemovableRoleIds(message.guild, roleIds);
    if (removableRoleIds.length === 0) {
        await message.reply('**❌ لا توجد رولات قابلة للإزالة من رتبة البوت.**');
        options.releaseLock?.();
        return;
    }

    const rolePages = chunkArray(removableRoleIds, 25);
    let currentRolePage = 0;
    const selectedRolesByPage = new Map();
    const {
        title = 'Active Roles',
        description = '**اختر الرولات التفاعلية التي تريد تصفيتها **',
        logChannelId = settings?.settings?.requestChannel || null,
        logTitle = ' Active log',
        removeAllAdminRoles = false,
        allAdminRoleIds = null,
        releaseLock = null,
        refreshMembers = false,
        dryRun = false
    } = options;

    const buildRoleSelectionEmbed = () => {
        const selectedRoleIds = Array.from(selectedRolesByPage.values())
            .flatMap((set) => Array.from(set));
        const selectedMentions = selectedRoleIds.length > 0
            ? selectedRoleIds.map((id) => `<@&${id}>`).join('، ')
            : 'لا يوجد';

        return colorManager.createEmbed()
            .setTitle(title)
            .setDescription(description)
            .setThumbnail(message.guild.iconURL({ dynamic: true }))
            .addFields(
                field('Selected Roles', selectedMentions, false),
                field('Page', `**${currentRolePage + 1} / ${rolePages.length}**`, true),
            )
            .setTimestamp();
    };

    const buildRoleMenu = () => {
        const roleOptions = rolePages[currentRolePage].map((roleId) => {
            const role = message.guild.roles.cache.get(roleId);
            const pageSelected = selectedRolesByPage.get(currentRolePage) || new Set();
            return {
                label: role ? role.name.slice(0, 100) : roleId,
                value: roleId,
                description: role ? `Members : ${role.members.size} | ID : ${roleId}`.slice(0, 100) : 'Role not found',
                default: pageSelected.has(roleId)
            };
        });

        return new StringSelectMenuBuilder()
            .setCustomId('tasfiyah_roles_select')
            .setPlaceholder('اختر الرولات...')
            .setMinValues(0)
            .setMaxValues(roleOptions.length || 1)
            .addOptions(roleOptions);
    };

    const buildRoleButtons = () => {
        const prevButton = new ButtonBuilder()
            .setCustomId('tasfiyah_roles_prev')
            .setEmoji('<:emoji_13:1429263136136888501>')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(currentRolePage === 0);

        const nextButton = new ButtonBuilder()
            .setCustomId('tasfiyah_roles_next')
            .setEmoji('<:emoji_14:1429263186539974708>')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(currentRolePage >= rolePages.length - 1);

        const confirmButton = new ButtonBuilder()
            .setCustomId('tasfiyah_roles_confirm')
            .setLabel('Done')
            .setEmoji('<:emoji_7:1465221394966253768>')
            .setStyle(ButtonStyle.Primary);

        const cancelButton = new ButtonBuilder()
            .setCustomId('tasfiyah_roles_cancel')
            .setLabel('Cancel')
            .setEmoji('<:emoji_7:1465221361839505622>')
            .setStyle(ButtonStyle.Danger);

        return new ActionRowBuilder().addComponents(prevButton, nextButton, confirmButton, cancelButton);
    };

    const roleMenuRow = new ActionRowBuilder().addComponents(buildRoleMenu());
    const roleButtonsRow = buildRoleButtons();

    const sentMessage = await message.channel.send({
        embeds: [buildRoleSelectionEmbed()],
        components: [roleMenuRow, roleButtonsRow]
    });

    const filter = (interaction) => interaction.user.id === message.author.id && interaction.message.id === sentMessage.id;
    const collector = sentMessage.createMessageComponentCollector({ filter, time: 10 * 60 * 1000 });

    collector.on('collect', async (interaction) => {
        try {
            if (interaction.customId === 'tasfiyah_roles_select') {
                selectedRolesByPage.set(currentRolePage, new Set(interaction.values));
            } else if (interaction.customId === 'tasfiyah_roles_prev' && currentRolePage > 0) {
                currentRolePage -= 1;
            } else if (interaction.customId === 'tasfiyah_roles_next' && currentRolePage < rolePages.length - 1) {
                currentRolePage += 1;
            } else if (interaction.customId === 'tasfiyah_roles_cancel') {
                collector.stop('cancelled');
                await interaction.update({ content: '**تم إلغاء العملية.**', embeds: [], components: [] });
                return;
            } else if (interaction.customId === 'tasfiyah_roles_confirm') {
                const selectedRoleIds = Array.from(selectedRolesByPage.values())
                    .flatMap((set) => Array.from(set));

                if (selectedRoleIds.length === 0) {
                    await interaction.reply({ content: '**❌ يجب اختيار رول واحد على الأقل.**', ephemeral: true });
                    return;
                }

                collector.stop('confirmed');
                await interaction.update({ content: '**⏳ انتظر للمعالجة...**', embeds: [], components: [] });
                await startMemberSelection(sentMessage, message, client, selectedRoleIds, {
                    logChannelId,
                    logTitle,
                    removeAllAdminRoles,
                    allAdminRoleIds,
                    releaseLock,
                    refreshMembers,
                    dryRun
                });
                return;
            }

            collector.resetTimer();
            const updatedMenuRow = new ActionRowBuilder().addComponents(buildRoleMenu());
            const updatedButtonsRow = buildRoleButtons();
            await interaction.update({
                embeds: [buildRoleSelectionEmbed()],
                components: [updatedMenuRow, updatedButtonsRow]
            });
        } catch (error) {
            console.error('Error in tasfiyah role collector:', error);
        }
    });

    collector.on('end', async (_, reason) => {
        if (reason === 'confirmed') return;
        releaseLock?.();
        safeEditMessage(sentMessage, { components: [] }).catch(() => {});
    });
}

async function startMemberSelection(sentMessage, message, client, selectedRoleIds, options = {}) {
    const dbManager = getDatabase();
    const releaseLock = options.releaseLock;
    if (!dbManager || !dbManager.isInitialized) {
        await safeEditMessage(sentMessage, { content: '**❌ قاعدة البيانات غير متاحة.**', embeds: [], components: [] });
        releaseLock?.();
        return;
    }

    // إعادة التحقق لحماية العملية من تغيّر الرتب أثناء التفاعل مع القوائم.
    const removableRoleIds = await getRemovableRoleIds(message.guild, selectedRoleIds);
    if (removableRoleIds.length === 0) {
        await safeEditMessage(sentMessage, {
            content: '**❌ لم تعد الرولات المحددة قابلة للإزالة من رتبة البوت.**',
            embeds: [],
            components: []
        });
        releaseLock?.();
        return;
    }
    selectedRoleIds = removableRoleIds;

    const loadingEmbed = colorManager.createEmbed()
        .setTitle('⏳ **تجهيز بيانات التفاعل**')
        .setDescription('**جاري جمع بيانات الأعضاء، الرجاء الانتظار...**')
        .setThumbnail(message.guild.iconURL({ dynamic: true }))
        .setTimestamp();

    await safeEditMessage(sentMessage, { content: null, embeds: [loadingEmbed], components: [] });

    let roleGrantHistory = {};
    try {
        if (fs.existsSync(roleGrantHistoryPath)) {
            roleGrantHistory = JSON.parse(fs.readFileSync(roleGrantHistoryPath, 'utf8'));
        }
    } catch (historyError) {
        console.error('Error reading role grant history once in tasfiyah:', historyError);
    }

    let membersMap;
    try {
        membersMap = await collectMembersForRoles(message.guild, selectedRoleIds, {
            refreshMembers: Boolean(options.refreshMembers),
            roleGrantHistory
        });
    } catch (error) {
        console.error('Error collecting tasfiyah members:', error);
        await safeEditMessage(sentMessage, {
            content: '**❌ تعذر جلب أعضاء الرولات بشكل موثوق. حاول مرة أخرى.**',
            embeds: [],
            components: []
        });
        releaseLock?.();
        return;
    }

    const members = Array.from(membersMap.values());
    if (members.length === 0) {
        await safeEditMessage(sentMessage, { content: '**❌ لا يوجد أعضاء بهذه الرولات.**', embeds: [], components: [] });
        releaseLock?.();
        return;
    }

    const now = moment().tz('Asia/Riyadh');
    const monthStart = now.clone().startOf('month').valueOf();

    const concurrencyLimit = members.length >= 200 ? 20 : members.length >= 80 ? 15 : 10;
    const auditGrantCache = await buildAuditGrantCache(
        message.guild,
        selectedRoleIds,
        members.map((member) => member.id),
        members.length <= 100 ? 4 : members.length <= 500 ? 8 : 12
    );

    let processed = 0;
    let statsProgressPromise = Promise.resolve();
    const startedAt = Date.now();
    const memberStats = await mapWithConcurrency(members, concurrencyLimit, async (member) => {
        const stats = await dbManager.getMonthlyStats(member.id, message.guild.id);
        const liveDuration = getLiveVoiceDuration(member.id, monthStart);
        const storedVoiceTime = Number(stats?.voiceTime);
        const storedMessages = Number(stats?.messages);
        const safeStoredVoiceTime = Number.isFinite(storedVoiceTime) && storedVoiceTime > 0
            ? Math.min(storedVoiceTime, Date.now() - monthStart)
            : 0;
        const safeMessages = Number.isFinite(storedMessages) && storedMessages > 0
            ? Math.floor(Math.min(storedMessages, 10_000_000))
            : 0;
        const voiceTime = safeStoredVoiceTime + liveDuration;
        const messages = safeMessages;
        processed += 1;

        if (processed % 15 === 0 || processed === members.length) {
            const elapsed = Date.now() - startedAt;
            const avgPerItem = elapsed / processed;
            const remaining = Math.max(0, members.length - processed);
            const eta = avgPerItem * remaining;
            const bar = buildProgressBar(processed, members.length, 14);
            const progressEmbed = colorManager.createEmbed()
                .setTitle('⏳ **تجهيز بيانات التفاعل**')
                .setDescription(`**تمت معالجة ${processed} / ${members.length} عضو (${formatPercent(processed, members.length)})**\n${bar}\n**⏱️ الوقت المتبقي :** ${formatEta(eta)}`)
                .setThumbnail(message.guild.iconURL({ dynamic: true }))
                .setTimestamp();
            statsProgressPromise = statsProgressPromise
                .then(() => safeEditMessage(sentMessage, { embeds: [progressEmbed] }))
                .catch(() => {});
        }

        return {
            member,
            voiceTime,
            messages,
            score: Math.floor(voiceTime / 60000) + messages,
            matchedRoleNames: selectedRoleIds
                .filter((roleId) => member.roles.cache.has(roleId))
                .map((roleId) => message.guild.roles.cache.get(roleId)?.name)
                .filter(Boolean),
            roleAgeText: await getMemberRoleAgeText(message.guild, member.id, selectedRoleIds, auditGrantCache, roleGrantHistory)
        };
    });

    const cleanedStats = memberStats.filter((stat) => stat && stat.member);
    const memberSnapshot = new Map(cleanedStats.map((stat) => [stat.member.id, stat.member]));
    cleanedStats.sort((a, b) => b.score - a.score);

    if (cleanedStats.length === 0) {
        await safeEditMessage(sentMessage, { content: '**❌ لا يوجد نشاط لهذا الرول.**', embeds: [], components: [] });
        releaseLock?.();
        return;
    }

    const pageSize = 10;
    const totalPages = Math.ceil(cleanedStats.length / pageSize);
    let currentPage = 0;
    const selectedMembersByPage = new Map();

    let activeSmartMode = 'smart';

    const buildSmartFilterMenu = () => new StringSelectMenuBuilder()
        .setCustomId('tasfiyah_members_smart_mode')
        .setPlaceholder('تحديد تلقائي (الأقل نشاط / رسائل / صوت)...')
        .addOptions([
            { label: 'الأقل نشاط (ذكي 20%)', description: 'أقل 20% مع حماية النشطين صوت أو رسائل', value: 'smart', default: activeSmartMode === 'smart' },
            { label: 'الأقل رسائل (20%)', description: 'تحديد أقل 20% في عدد الرسائل', value: 'messages', default: activeSmartMode === 'messages' },
            { label: 'الأقل صوت (20%)', description: 'تحديد أقل 20% في وقت الصوت', value: 'voice', default: activeSmartMode === 'voice' },
            { label: 'صفر نشاط (0 صوت و 0 رسائل)', description: 'الأعضاء بدون أي صوت أو رسائل', value: 'zero', default: activeSmartMode === 'zero' },
            { label: 'صفر رسائل', description: 'الأعضاء اللي رسائلهم 0', value: 'zero_messages', default: activeSmartMode === 'zero_messages' },
            { label: 'صفر صوت', description: 'الأعضاء اللي صوتهم 0', value: 'zero_voice', default: activeSmartMode === 'zero_voice' }
        ]);

    const applySmartSelection = (mode) => {
        activeSmartMode = mode;
        const matchedIds = getLowestMemberIdsByMode(cleanedStats, mode);
        selectedMembersByPage.clear();
        for (let pageIndex = 0; pageIndex < totalPages; pageIndex += 1) {
            const start = pageIndex * pageSize;
            const pageData = cleanedStats.slice(start, start + pageSize);
            selectedMembersByPage.set(
                pageIndex,
                new Set(pageData
                    .filter((stat) => matchedIds.has(stat.member.id))
                    .map((stat) => stat.member.id))
            );
        }
    };

    const buildMembersEmbed = () => {
        const start = currentPage * pageSize;
        const pageData = cleanedStats.slice(start, start + pageSize);
        const description = pageData.map((stat, idx) => {
            const rank = start + idx + 1;
            const voiceTimeFormatted = formatDuration(stat.voiceTime);
            const matchedRoles = stat.matchedRoleNames?.join(', ') || 'N/A';
            return `**#${rank}** - <@${stat.member.id}> **[\`${stat.roleAgeText}\`]**\n**Roles :** ${matchedRoles}\n**<:emoji_85:1442986413510627530> :** ${voiceTimeFormatted} | **<:emoji_85:1442986444712054954> :** **${stat.messages}**`;
        }).join('\n\n');

        const selectedCount = Array.from(selectedMembersByPage.values())
            .reduce((count, set) => count + set.size, 0);
        const selectedIds = new Set(
            Array.from(selectedMembersByPage.values()).flatMap((set) => Array.from(set))
        );
        const selectedNames = cleanedStats
            .filter((stat) => selectedIds.has(stat.member.id))
            .map((stat) => `<@${stat.member.id}>`);
        const selectedPreview = selectedNames.length > 0
            ? `${selectedNames.slice(0, 20).join('، ')}${selectedNames.length > 20 ? ` … و${selectedNames.length - 20} آخرين` : ''}`
            : '**لا يوجد**';
        const safeSelectedPreview = selectedPreview.length > 1000
            ? `${selectedPreview.slice(0, 999)}…`
            : selectedPreview;

        return colorManager.createEmbed()
            .setTitle('Active roles')
            .setDescription(description || '**لا يوجد بيانات**')
            .setThumbnail(message.guild.iconURL({ dynamic: true }))
            .addFields(
                field('Selected Members', `**${selectedCount}**`, true),
                field('Page', `**${currentPage + 1} / ${totalPages}**`, true),
                field('Current Selection', safeSelectedPreview, false),
                field('Selection Mode', `**${SMART_MODE_LABELS[activeSmartMode] || SMART_MODE_LABELS.smart}**`, false),
                field('Note', '**Selection and smart selection include all pages.**', false)
            )
            .setTimestamp();
    };

    const buildMembersMenu = () => {
        const start = currentPage * pageSize;
        const pageData = cleanedStats.slice(start, start + pageSize);
        const pageSelected = selectedMembersByPage.get(currentPage) || new Set();
        const options = pageData.map((stat) => ({
            label: stat.member.displayName.slice(0, 100),
            value: stat.member.id,
            description: `Roles : ${(stat.matchedRoleNames?.join(', ') || 'N/A')} | Voice : ${formatShortDuration(stat.voiceTime)} | Chat : ${stat.messages}`.slice(0, 100),
            default: pageSelected.has(stat.member.id)
        }));

        return new StringSelectMenuBuilder()
            .setCustomId('tasfiyah_members_select')
            .setPlaceholder('اختر الأعضاء للتصفية...')
            .setMinValues(0)
            .setMaxValues(options.length || 1)
            .addOptions(options);
    };

    const buildMembersButtons = () => {
        const selectAllButton = new ButtonBuilder()
            .setCustomId('tasfiyah_members_select_all')
            .setLabel('تحديد الكل')
            .setStyle(ButtonStyle.Secondary);

        const clearAllButton = new ButtonBuilder()
            .setCustomId('tasfiyah_members_clear_all')
            .setLabel('إزالة الكل')
            .setStyle(ButtonStyle.Secondary);

        const selectLowestButton = new ButtonBuilder()
            .setCustomId('tasfiyah_members_select_lowest')
            .setLabel('الأقل نشاط')
            .setStyle(ButtonStyle.Secondary);

        const prevButton = new ButtonBuilder()
            .setCustomId('tasfiyah_members_prev')
               .setEmoji('<:emoji_13:1429263136136888501>')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(currentPage === 0);

        const nextButton = new ButtonBuilder()
            .setCustomId('tasfiyah_members_next')
                 .setEmoji('<:emoji_14:1429263186539974708>')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(currentPage >= totalPages - 1);

        const applyButton = new ButtonBuilder()
            .setCustomId('tasfiyah_members_apply')
            .setLabel('Confirm')
             .setEmoji('<:emoji_7:1465221394966253768>')
            .setStyle(ButtonStyle.Success);

        const cancelButton = new ButtonBuilder()
            .setCustomId('tasfiyah_members_cancel')
            .setLabel('Cancel')
              .setEmoji('<:emoji_7:1465221361839505622>')
            .setStyle(ButtonStyle.Danger);

        return [
            new ActionRowBuilder().addComponents(buildSmartFilterMenu()),
            new ActionRowBuilder().addComponents(selectAllButton, clearAllButton, selectLowestButton),
            new ActionRowBuilder().addComponents(prevButton, nextButton, applyButton, cancelButton)
        ];
    };

    await safeEditMessage(sentMessage, {
        embeds: [buildMembersEmbed()],
        components: [new ActionRowBuilder().addComponents(buildMembersMenu()), ...buildMembersButtons()]
    });

    const filter = (interaction) => interaction.user.id === message.author.id && interaction.message.id === sentMessage.id;
    const collector = sentMessage.createMessageComponentCollector({ filter, time: 10 * 60 * 1000 });

    collector.on('collect', async (interaction) => {
        try {
            if (interaction.customId === 'tasfiyah_members_select') {
                selectedMembersByPage.set(currentPage, new Set(interaction.values));
            } else if (interaction.customId === 'tasfiyah_members_select_all') {
                const start = currentPage * pageSize;
                const pageData = cleanedStats.slice(start, start + pageSize);
                selectedMembersByPage.set(currentPage, new Set(pageData.map((stat) => stat.member.id)));
            } else if (interaction.customId === 'tasfiyah_members_clear_all') {
                selectedMembersByPage.set(currentPage, new Set());
            } else if (interaction.customId === 'tasfiyah_members_smart_mode') {
                const mode = interaction.values?.[0] || 'smart';
                applySmartSelection(mode);
            } else if (interaction.customId === 'tasfiyah_members_select_lowest') {
                applySmartSelection(activeSmartMode);
            } else if (interaction.customId === 'tasfiyah_members_prev' && currentPage > 0) {
                currentPage -= 1;
            } else if (interaction.customId === 'tasfiyah_members_next' && currentPage < totalPages - 1) {
                currentPage += 1;
            } else if (interaction.customId === 'tasfiyah_members_cancel') {
                collector.stop('cancelled');
                await interaction.update({ content: '**تم إلغاء العملية.**', embeds: [], components: [] });
                return;
            } else if (interaction.customId === 'tasfiyah_members_apply') {
                const selectedMemberIds = Array.from(selectedMembersByPage.values())
                    .flatMap((set) => Array.from(set));

                if (selectedMemberIds.length === 0) {
                    await interaction.reply({ content: '**❌ يجب اختيار عضو واحد على الأقل.**', ephemeral: true });
                    return;
                }

                collector.stop('apply');
                await interaction.deferUpdate().catch(() => {});
                await startRemovalPreview(sentMessage, message, client, selectedMemberIds, selectedRoleIds, {
                    ...options,
                    memberSnapshot
                });
                return;
            }

            collector.resetTimer();
            await interaction.update({
                embeds: [buildMembersEmbed()],
                components: [new ActionRowBuilder().addComponents(buildMembersMenu()), ...buildMembersButtons()]
            });
        } catch (error) {
            console.error('Error in tasfiyah members collector:', error);
            if (!interaction.replied && !interaction.deferred) {
                await interaction.reply({
                    content: '**❌ تعذر تحديث قائمة الأعضاء. أعد المحاولة، وإذا تكرر الخطأ أخبر المسؤول.**',
                    ephemeral: true
                }).catch(() => {});
            }
        }
    });

    collector.on('end', async (_, reason) => {
        if (reason === 'apply') return;
        releaseLock?.();
        safeEditMessage(sentMessage, { components: [] }).catch(() => {});
    });
}

async function startRemovalPreview(sentMessage, message, client, selectedMemberIds, selectedRoleIds, options = {}) {
    const memberIds = [...new Set(selectedMemberIds)];
    const removalRoleIds = options.removeAllAdminRoles && Array.isArray(options.allAdminRoleIds)
        ? [...new Set(options.allAdminRoleIds)]
        : [...new Set(selectedRoleIds)];
    const protectedRoleIds = new Set(loadTasfiyahConfig().protectedRoleIds);
    const removableRoleIds = removalRoleIds.filter((roleId) => !protectedRoleIds.has(roleId));
    const roleMentions = formatRoleMentions(removableRoleIds, message.guild);
    const memberPreview = memberIds.slice(0, 10).map((memberId) => `<@${memberId}>`).join('، ');
    const isLargeOperation = memberIds.length >= 50;
    const previewEmbed = colorManager.createEmbed()
        .setTitle(options.dryRun ? 'Tasfiyah Dry Run' : 'Tasfiyah Preview')
        .setDescription('هذه معاينة نهائية للعملية. راجع البيانات ثم اختر Confirm أو Cancel.')
        .addFields(
            field('Members', `**${memberIds.length}**`, true),
            field('Member Preview', `${memberPreview}${memberIds.length > 10 ? ` … و${memberIds.length - 10} more` : ''}`, false),
            field('Roles', roleMentions, false),
            field('Protected Roles', protectedRoleIds.size > 0 ? formatRoleMentions(removalRoleIds.filter((roleId) => protectedRoleIds.has(roleId)), message.guild) : '**None**', false),
            field('Operation', options.removeAllAdminRoles ? 'Administrative cleanup' : 'Interactive cleanup', true),
            field('Responsibilities', options.removeResponsibilitiesOnSuccess ? 'Will be removed after successful cleanup' : 'No changes', true),
            field('Warning', isLargeOperation ? '**Large operation** : سيتم تعديل عدد كبير من الأعضاء، راجع الاختيار بعناية.' : 'سيتم تعديل الأعضاء بعد التأكيد.', false)
        )
        .setTimestamp();
    if (options.dryRun) {
        previewEmbed.addFields(field('Execution', 'Dry Run فقط : لم يتم تعديل أي عضو.', false));
        await safeEditMessage(sentMessage, { content: '**Dry Run completed.**', embeds: [previewEmbed], components: [] });
        options.releaseLock?.();
        return;
    }
    const confirmButton = new ButtonBuilder()
        .setCustomId('tasfiyah_preview_confirm')
        .setLabel(isLargeOperation ? 'Confirm large operation' : 'Confirm')
        .setStyle(ButtonStyle.Success);
    const cancelButton = new ButtonBuilder()
        .setCustomId('tasfiyah_preview_cancel')
        .setLabel('Cancel')
        .setStyle(ButtonStyle.Danger);
    await safeEditMessage(sentMessage, {
        content: null,
        embeds: [previewEmbed],
        components: [new ActionRowBuilder().addComponents(confirmButton, cancelButton)]
    });

    let finished = false;
    const collector = sentMessage.createMessageComponentCollector({
        filter: (interaction) => interaction.user.id === message.author.id && interaction.message.id === sentMessage.id,
        time: 2 * 60 * 1000,
        max: 1
    });
    collector.on('collect', async (interaction) => {
        finished = true;
        if (interaction.customId === 'tasfiyah_preview_cancel') {
            await interaction.update({ content: '**تم إلغاء العملية.**', embeds: [], components: [] });
            options.releaseLock?.();
            collector.stop('cancelled');
            return;
        }
        const freshExecutor = await message.guild.members.fetch({ user: message.author.id, force: true }).catch(() => message.member);
        const stillAllowed = options.removeAllAdminRoles
            ? canUseAdminFilter(freshExecutor, loadAdminApplicationSettings())
            : hasPermission(freshExecutor, loadSettings());
        if (!stillAllowed) {
            await interaction.update({ content: '**❌ لم تعد تملك صلاحية تنفيذ هذه التصفية.**', embeds: [], components: [] });
            options.releaseLock?.();
            collector.stop('unauthorized');
            return;
        }
        await interaction.update({ content: '**⏳ جاري تنفيذ التصفية...**', embeds: [], components: [] });
        collector.stop('confirmed');
        await applyRoleRemoval(sentMessage, message, client, memberIds, selectedRoleIds, {
            ...options,
            executor: freshExecutor
        });
    });
    collector.on('end', (_, reason) => {
        if (!finished || reason === 'time') {
            options.releaseLock?.();
            safeEditMessage(sentMessage, { content: '**انتهت مهلة المعاينة وتم إلغاء العملية تلقائيًا.**', embeds: [], components: [] }).catch(() => {});
        }
    });
}

async function applyRoleRemoval(sentMessage, message, client, selectedMemberIds, selectedRoleIds, options = {}) {
    try {
        return await applyRoleRemovalInternal(sentMessage, message, client, selectedMemberIds, selectedRoleIds, options);
    } catch (error) {
        console.error('Tasfiyah fatal execution error:', error);
        invalidateUndoOperation(message.guild.id);
        await safeEditMessage(sentMessage, {
            content: '**❌ توقفت التصفية بسبب خطأ غير متوقع. تم تحرير القفل ويمكن المحاولة مرة أخرى.**',
            embeds: [],
            components: []
        }).catch(() => {});
        return { success: false, error };
    } finally {
        options.releaseLock?.();
    }
}

async function applyRoleRemovalInternal(sentMessage, message, client, selectedMemberIds, selectedRoleIds, options = {}) {
    const totalMembers = new Set(selectedMemberIds).size;
    const operationId = `TAS-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
    const operationStartedAt = Date.now();
    selectedMemberIds = [...new Set(selectedMemberIds)];
    let successCount = 0;
    let failedCount = 0;
    let skippedCount = 0;
    let departedCount = 0;
    let retriedSuccessCount = 0;
    let dmSentCount = 0;
    let dmFailedCount = 0;
    const successMemberIds = [];
    const removedRoleEntries = [];
    let removedMembersForUndo = {};
    const failedMembers = [];
    const skippedMembers = [];
    const departedMembers = [];
    const executor = options.executor || message.member;
    const isGuildOwner = message.guild.ownerId === message.author.id;
    const botOwnersSet = new Set(getBotOwners().map(String));
    const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
    const botHighestPosition = botMember?.roles?.highest?.position ?? -1;
    const logChannelId = options.logChannelId || null;
    const logTitle = options.logTitle || ' Active log';
    const removeAllAdminRoles = options.removeAllAdminRoles || false;
    const removeResponsibilitiesOnSuccess = options.removeResponsibilitiesOnSuccess || false;
    const allAdminRoleIds = Array.isArray(options.allAdminRoleIds) ? options.allAdminRoleIds : [];
    const tasfiyahConfig = loadTasfiyahConfig();
    const protectedRoleIds = new Set(tasfiyahConfig.protectedRoleIds);
    const sendDmEnabled = tasfiyahConfig.sendDm !== false;
    let protectedRolesSkippedCount = 0;
    const resultTitle = options.resultTitle || 'Active roles';
    const dmDetailsText = options.dmDetailsText || 'تم تصفيتك وازاله رولك التفاعلي.';
    const releaseLock = options.releaseLock;
    const memberSnapshot = options.memberSnapshot instanceof Map ? options.memberSnapshot : new Map();
    const resultStore = [];

    const concurrencyLimit = totalMembers <= 10
        ? 2
        : totalMembers <= 30
            ? 4
            : totalMembers <= 80
                ? 6
                : totalMembers <= 150
                    ? 8
                    : 10;

    const progressEmbed = colorManager.createEmbed()
        .setTitle('🧹 **بدء تنفيذ التصفية**')
        .setDescription(
            `**Members :** ${totalMembers}\n` +
            '**Processed :** 0 / ' + totalMembers + ' (0%)\n' +
            '**Success :** 0 | **Retried :** 0 | **Technical Failures :** 0 | **Departed :** 0 | **Skipped :** 0\n' +
            `**Concurrency :** ${concurrencyLimit} members في نفس الوقت\n` +
            '**Estimated Time :** يتم الحساب بعد بدء المعالجة...'
        )
        .setThumbnail(message.guild.iconURL({ dynamic: true }))
        .setTimestamp();

    await safeEditMessage(sentMessage, { embeds: [progressEmbed], components: [] });

    let processed = 0;
    const startedAt = Date.now();
    let lastProgressUpdate = 0;
    let progressUpdatePromise = Promise.resolve();
    const updateProgress = async (force = false) => {
        releaseLock?.touch?.();
        const now = Date.now();
        if (!force && processed !== totalMembers && processed % 5 !== 0 && now - lastProgressUpdate < 1000) return;
        if (!force && now - lastProgressUpdate < 750) return;
        lastProgressUpdate = now;

        const elapsed = Date.now() - startedAt;
        const avgPerItem = processed > 0 ? elapsed / processed : 0;
        const remaining = Math.max(0, totalMembers - processed);
        const eta = avgPerItem * remaining;
        const liveSuccessCount = resultStore.filter((result) => result?.status === 'success').length;
        const liveRetriedSuccessCount = resultStore.filter((result) => result?.status === 'success' && result.retried).length;
        const liveFailedCount = resultStore.filter((result) => result?.status === 'failed').length;
        const liveSkippedCount = resultStore.filter((result) => result?.status === 'skipped').length;
        const liveDepartedCount = resultStore.filter((result) => result?.status === 'departed').length;
        const bar = buildProgressBar(processed, totalMembers, 14);
        const updateEmbed = colorManager.createEmbed()
            .setTitle(processed >= totalMembers ? '✅ **اكتملت التصفية**' : '🧹 **تنفيذ التصفية**')
            .setDescription(
                `**Members :** ${totalMembers}\n` +
                `**Processed :** ${processed} / ${totalMembers} (${formatPercent(processed, totalMembers)})\n` +
                `**Success :** ${liveSuccessCount} | **Retried :** ${liveRetriedSuccessCount} | **Technical Failures :** ${liveFailedCount} | **Departed :** ${liveDepartedCount} | **Skipped :** ${liveSkippedCount}\n` +
                `${bar}\n` +
                `**Concurrency :** ${concurrencyLimit} members في نفس الوقت\n` +
                `**ETA :** ${processed > 0 ? formatEta(eta) : 'يتم الحساب...'}\n` +
                `**Speed :** ${processed > 0 ? `${(processed / Math.max(elapsed / 1000, 1)).toFixed(1)} members/sec` : 'يتم الحساب...'}`
            )
            .setThumbnail(message.guild.iconURL({ dynamic: true }))
            .setTimestamp();
        progressUpdatePromise = progressUpdatePromise
            .then(() => safeEditMessage(sentMessage, { embeds: [updateEmbed], components: [] }))
            .catch((error) => console.error('Tasfiyah progress update error:', error));
        await progressUpdatePromise;
    };

    const processMember = async (memberId) => {
        let member;
        try {
            member = memberSnapshot.get(memberId) || await message.guild.members.fetch(memberId);
        } catch (error) {
            if (error?.code === 10007 || error?.code === 10013) {
                return { status: 'departed', memberId, reason: 'غادر العضو السيرفر.' };
            }
            console.error(`Error fetching member ${memberId}:`, error);
            return { status: 'failed', memberId, reason: 'تعذر جلب العضو.' };
        }

        if (member.id === message.guild.ownerId || botOwnersSet.has(String(member.id))) {
            return { status: 'skipped', memberId, reason: 'محمي: مالك السيرفر أو البوت.' };
        }

        const roleSource = removeAllAdminRoles ? allAdminRoleIds : selectedRoleIds;
        const skippedProtectedForMember = roleSource.filter((roleId) =>
            protectedRoleIds.has(String(roleId)) && member.roles.cache.has(roleId)
        );
        if (skippedProtectedForMember.length > 0) {
            protectedRolesSkippedCount += skippedProtectedForMember.length;
        }
        const rolesToRemove = roleSource
            .map((roleId) => message.guild.roles.cache.get(roleId))
            .filter((role) => role
                && !role.managed
                && !isAdministratorRole(role)
                && !protectedRoleIds.has(role.id)
                && role.position < botHighestPosition
                && member.roles.cache.has(role.id));

        if (!isGuildOwner && executor && member.roles.highest.comparePositionTo(executor.roles.highest) >= 0) {
            return { status: 'skipped', memberId, reason: 'عضو أعلى أو مساوي لرتبة المنفذ.' };
        }

        if (rolesToRemove.length === 0) {
            return { status: 'skipped', memberId, reason: 'لا يملك الرولات المحددة وقت التنفيذ.' };
        }

        try {
            const removalResult = await removeRolesWithRetry(member, rolesToRemove, 'Tasfiyah roles filter');
            if (!removalResult.success) {
                return { status: 'failed', memberId, reason: formatFailureReason(removalResult.error), retried: removalResult.retried };
            }
            return {
                status: 'success',
                memberId,
                roleIds: rolesToRemove.map((role) => role.id),
                removedAt: Date.now(),
                retried: removalResult.retried,
                member
            };
        } catch (error) {
            console.error(`Error removing roles from ${memberId}:`, error);
            return { status: 'failed', memberId, reason: formatFailureReason(error) };
        }
    };

    await updateProgress(true);
    const orderedMemberTasks = selectedMemberIds.map((memberId, index) => ({ memberId, index }));
    await mapWithConcurrency(orderedMemberTasks, concurrencyLimit, async (task) => {
        const result = await processMember(task.memberId);
        result.order = task.index;
        resultStore[task.index] = result;
        try {
            processed += 1;
            await updateProgress();
        } catch (progressError) {
            console.error('Tasfiyah progress aggregation error:', progressError);
        }
        return result;
    });
    await updateProgress(true);

    for (const result of resultStore) {
        if (!result) continue;
        if (result.status === 'success') {
            successCount += 1;
            if (result.retried) retriedSuccessCount += 1;
            successMemberIds.push(result.memberId);
            removedRoleEntries.push({
                memberId: result.memberId,
                roleIds: result.roleIds,
                removedAt: result.removedAt,
                member: result.member
            });
        } else if (result.status === 'failed') {
            failedCount += 1;
            failedMembers.push({ memberId: result.memberId, reason: result.reason });
        } else if (result.status === 'skipped') {
            skippedCount += 1;
            skippedMembers.push({ memberId: result.memberId, reason: result.reason });
        } else if (result.status === 'departed') {
            departedCount += 1;
            departedMembers.push({ memberId: result.memberId, reason: result.reason });
        }
    }

    const dmConcurrency = removedRoleEntries.length <= 10
        ? 2
        : removedRoleEntries.length <= 50
            ? 4
            : removedRoleEntries.length <= 150
                ? 6
                : 8;
    if (sendDmEnabled && removedRoleEntries.length > 0) {
        const dmEmbedData = colorManager.createEmbed()
            .setTitle(resultTitle)
            .addFields(
                { name: 'Details', value: dmDetailsText, inline: false }
            )
            .setTimestamp();
        await mapWithConcurrency(removedRoleEntries, dmConcurrency, async (entry) => {
            const member = entry.member || message.guild.members.cache.get(entry.memberId) || await message.guild.members.fetch(entry.memberId).catch(() => null);
            if (!member) {
                dmFailedCount += 1;
                return;
            }
            const dmEmbed = EmbedBuilder.from(dmEmbedData);
            try {
                await member.send({ embeds: [dmEmbed] });
                dmSentCount += 1;
            } catch (error) {
                dmFailedCount += 1;
                console.warn(`Tasfiyah DM failed for ${entry.memberId}:`, error.code || error.message);
            }
        });
    }

    const resultEmbed = colorManager.createEmbed()
        .setTitle('✅ Done')
        .setDescription('**تم الانتهاء من تنفيذ التصفية.**')
        .setThumbnail(message.guild.iconURL({ dynamic: true }))
        .addFields(
            field('Operation ID', operationId, false),
            field('Members', `**${totalMembers}**`, true),
            field('Success', `**${successCount}**`, true),
            field('Retried Success', `**${retriedSuccessCount}**`, true),
            field('Technical Failures', `**${failedCount}**`, true),
            field('Departed', `**${departedCount}**`, true),
            field('Skipped', `**${skippedCount}**`, true),
            field('Protected Roles Skipped', `**${protectedRolesSkippedCount}**`, true),
            field('DM Sent', `**${dmSentCount}**`, true),
            field('DM Failed', `**${dmFailedCount}**`, true),
            field('Duration', formatEta(Date.now() - operationStartedAt), true)
        )
        .setTimestamp();

    if (removeResponsibilitiesOnSuccess && successMemberIds.length > 0) {
        const responsibilityCleanup = await removeMembersFromResponsibilities(successMemberIds, client);

        if (responsibilityCleanup.changed) {
            removedMembersForUndo = responsibilityCleanup.removedMembers || {};
            const removedCount = responsibilityCleanup.removedEntries
                .reduce((sum, entry) => sum + entry.count, 0);
            resultEmbed.addFields({
                name: '**Responsibilities Removed**',
                value: `**${removedCount}**`,
                inline: true
            });

            if (typeof respCommand.updateEmbedMessage === 'function') {
                await respCommand.updateEmbedMessage(client, message.guild.id);
            }
        }
    }

    const thumbnail = message.guild.iconURL({ dynamic: true });
    const undoButton = removedRoleEntries.length > 0
        ? new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`tasfiyah_undo_${sentMessage.id}`)
                .setLabel('تراجع عن التصفية')
                .setStyle(ButtonStyle.Danger)
        )
        : null;
    await safeEditMessage(sentMessage, { embeds: [resultEmbed], components: undoButton ? [undoButton] : [] });

    if (undoButton) {
        const undoCollector = sentMessage.createMessageComponentCollector({
            filter: (interaction) => interaction.customId === `tasfiyah_undo_${sentMessage.id}`
                && interaction.user.id === message.author.id,
            time: 10 * 60 * 1000,
            max: 1
        });
        const undoOperation = registerUndoOperation(message.guild.id, {
            message: sentMessage,
            collector: undoCollector,
            executorId: message.author.id,
            token: sentMessage.id,
            operationId,
            logChannelId,
            removedRoleEntries,
            removedMembers: removedMembersForUndo
        });
        undoCollector.on('collect', async (interaction) => {
            if (activeUndoOperations.get(message.guild.id) !== undoOperation
                || undoOperation.expiresAt <= Date.now()
                || undoOperation.used) {
                await interaction.reply({ content: '**انتهت صلاحية زر التراجع أو تم استبداله.**', ephemeral: true }).catch(() => {});
                return;
            }
            undoOperation.used = true;
            updatePersistedUndo(message.guild.id, { status: 'used', updatedAt: Date.now() });
            await interaction.deferUpdate().catch(() => {});
            const undoResult = await undoRemovedRoles(message.guild, removedRoleEntries, removedMembersForUndo, client);
            const undoHasFailures = undoResult.failed.length > 0
                || (undoResult.responsibilityResult?.failed?.length || 0) > 0;
            const undoEmbed = colorManager.createEmbed()
                .setTitle(!undoHasFailures ? '↩️ **تم التراجع**' : '⚠️ **تم التراجع جزئيًا**')
                .setDescription('تمت محاولة إعادة الرولات التي أزيلت في هذه العملية فقط.')
                .addFields(
                    field('Members Restored', `**${undoResult.success}**`, true),
                    field('Restore Failures', `**${undoResult.failed.length}**`, true),
                    field('Responsibilities Restored', `**${undoResult.responsibilityResult?.restored || 0}**`, true)
                )
                .setTimestamp();
            await safeEditMessage(sentMessage, { embeds: [undoEmbed], components: [] }).catch(() => {});
            updatePersistedUndo(message.guild.id, { status: 'completed', updatedAt: Date.now() });
            undoOperation.cleanup();
            const failedResponsibilityLines = (undoResult.responsibilityResult?.failed || [])
                .filter((item) => item.memberId)
                .map((item) => `<@${item.memberId}> — ${item.reason}`);
            if (undoResult.failed.length > 0 || failedResponsibilityLines.length > 0) {
                const failedUndoLines = undoResult.failed
                    .filter((item) => item.memberId)
                    .map((item) => `<@${item.memberId}> — ${item.reason}`)
                    .concat(failedResponsibilityLines);
                const undoLogChannel = logChannelId ? message.guild.channels.cache.get(logChannelId) : null;
                for (const embed of buildDetailEmbeds('⚠️ تعذر التراجع عن بعض الأعضاء', failedUndoLines, thumbnail)) {
                    if (undoLogChannel) await undoLogChannel.send({ embeds: [embed] }).catch(() => {});
                }
            }
        });
        undoCollector.on('end', (_, reason) => {
            if (activeUndoOperations.get(message.guild.id) === undoOperation && reason !== 'limit') {
                undoOperation.cleanup();
            }
            if (reason !== 'limit') safeEditMessage(sentMessage, { components: [] }).catch(() => {});
        });
    }

    const successLines = removedRoleEntries.map((entry) => `<@${entry.memberId}>`);
    const failureLines = failedMembers.map((item) => `<@${item.memberId}> — ${item.reason}`);
    const skippedLines = skippedMembers.map((item) => `<@${item.memberId}> — ${item.reason}`);
    const departedLines = departedMembers.map((item) => `<@${item.memberId}> — ${item.reason}`);
    const detailEmbeds = [];
    if (successLines.length > 0) {
        detailEmbeds.push(...buildDetailEmbeds('✅ الأعضاء الذين تم تصفيتهم', successLines, thumbnail));
    }
    if (failureLines.length > 0) {
        detailEmbeds.push(...buildDetailEmbeds('❌ الأعضاء الذين فشلوا', failureLines, thumbnail));
    }
    if (skippedLines.length > 0) {
        detailEmbeds.push(...buildDetailEmbeds('⏭️ الأعضاء الذين تم تجاوزهم', skippedLines, thumbnail));
    }
    if (departedLines.length > 0) {
        detailEmbeds.push(...buildDetailEmbeds('🚪 أعضاء غادروا السيرفر', departedLines, thumbnail));
    }

    if (logChannelId) {
        const logChannel = message.guild.channels.cache.get(logChannelId);
        if (logChannel) {
            const logEmbed = colorManager.createEmbed()
                .setTitle(logTitle)
                .setThumbnail(message.guild.iconURL({ dynamic: true }))
                .addFields(
                    field('Operation ID', operationId, false),
                    field('Executor', `<@${message.author.id}>`, true),
                    field('Members', `**${totalMembers}**`, true),
                    field('Success', `**${successCount}**`, true),
                    field('Retried Success', `**${retriedSuccessCount}**`, true),
                    field('Technical Failures', `**${failedCount}**`, true),
                    field('Departed', `**${departedCount}**`, true),
                    field('Skipped', `**${skippedCount}**`, true),
                    field('Protected Roles Skipped', `**${protectedRolesSkippedCount}**`, true),
                    field('DM Sent', `**${dmSentCount}**`, true),
                    field('DM Failed', `**${dmFailedCount}**`, true),
                    field('Duration', formatEta(Date.now() - operationStartedAt), true)
                )
                .setTimestamp();
            await logChannel.send({ embeds: [logEmbed] }).catch(() => {});
            for (const embed of detailEmbeds) {
                await logChannel.send({ embeds: [embed] }).catch(() => {});
            }
        }
    }

    releaseLock?.();
}
