const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    ContainerBuilder,
    MessageFlags,
    PermissionsBitField,
    SectionBuilder,
    SeparatorBuilder,
    TextDisplayBuilder,
    ThumbnailBuilder
} = require('discord.js');
const fs = require('fs');
const colorManager = require('./colorManager');
const { getGuildBannerHexFast } = require('./guildBannerColor');
const { colorToNumber } = require('./structuredContainer');
const { getDataFilePath } = require('./storagePaths');

const ACTIVITY_QUERY_BATCH_SIZE = 300;
const DM_INTERVAL_MS = 2000;
const PROGRESS_EVERY = 5;
const REMINDER_COOLDOWN_MS = 5 * 60 * 60 * 1000;
const REMINDER_COOLDOWN_PATH = getDataFilePath('roomsReminderCooldowns.json');
const activeNotificationGuilds = new Set();
const lastVoiceChannelByGuild = new Map();
let reminderCooldownStore = null;

function loadReminderCooldownStore() {
    if (reminderCooldownStore) return reminderCooldownStore;
    try {
        const parsed = JSON.parse(fs.readFileSync(REMINDER_COOLDOWN_PATH, 'utf8'));
        reminderCooldownStore = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed
            : { guilds: {} };
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        reminderCooldownStore = { guilds: {} };
    }
    if (!reminderCooldownStore.guilds || typeof reminderCooldownStore.guilds !== 'object' || Array.isArray(reminderCooldownStore.guilds)) {
        reminderCooldownStore.guilds = {};
    }
    return reminderCooldownStore;
}

function saveReminderCooldownStore() {
    const temporaryPath = `${REMINDER_COOLDOWN_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(temporaryPath, `${JSON.stringify(reminderCooldownStore, null, 2)}\n`, 'utf8');
    fs.renameSync(temporaryPath, REMINDER_COOLDOWN_PATH);
}

function getReminderCooldown(guildId, now = Date.now()) {
    const store = loadReminderCooldownStore();
    const lastReminderAt = Number(store.guilds[String(guildId)] || 0);
    const remainingMs = Math.max(0, lastReminderAt + REMINDER_COOLDOWN_MS - now);
    return { active: remainingMs > 0, remainingMs, lastReminderAt };
}

function reserveReminderCooldown(guildId, now = Date.now()) {
    const store = loadReminderCooldownStore();
    const key = String(guildId);
    const status = getReminderCooldown(key, now);
    if (status.active) return { ...status, reserved: false };

    store.guilds[key] = now;
    // Keep the shared store bounded while retaining all active cooldowns.
    for (const [storedGuildId, timestamp] of Object.entries(store.guilds)) {
        if (!Number.isFinite(Number(timestamp)) || now - Number(timestamp) > 7 * 24 * 60 * 60 * 1000) {
            delete store.guilds[storedGuildId];
        }
    }
    try {
        saveReminderCooldownStore();
    } catch (error) {
        delete store.guilds[key];
        throw error;
    }
    return { active: false, remainingMs: 0, lastReminderAt: now, reserved: true };
}

function formatCooldownRemaining(remainingMs) {
    const totalMinutes = Math.max(1, Math.ceil(Math.max(0, remainingMs) / 60000));
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return [hours ? `${hours}h` : null, minutes ? `${minutes}m` : null].filter(Boolean).join(' ') || '1m';
}

function createReminderCooldownEmbed(guild, remainingMs) {
    const embed = colorManager.createEmbed()
        .setTitle('⏳ Reminder Cooldown')
        .setDescription('التذكير غير متاح الآن. انتظر حتى ينتهي الوقت الموضح أدناه ثم جرّب مرة أخرى.')
        .addFields(
            { name: 'الحالة :', value: 'قيد الانتظار', inline: true },
            { name: 'الوقت المتبقي :', value: `**${formatCooldownRemaining(remainingMs)}**`, inline: true }
        )
        .setFooter({ text: `${guild?.name || 'السيرفر'} • Rooms` });

    const guildIcon = guild?.iconURL?.({ extension: 'png', size: 128 });
    if (guildIcon) embed.setThumbnail(guildIcon);
    return embed;
}

function placeholders(count) {
    return Array.from({ length: count }, () => '(?)').join(', ');
}

function wait(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

async function editStatusMessage(interaction, statusMessage, content) {
    if (statusMessage?.id && typeof interaction?.webhook?.editMessage === 'function') {
        return interaction.webhook.editMessage(statusMessage.id, { content });
    }
    if (typeof statusMessage?.edit === 'function') {
        return statusMessage.edit({ content });
    }
    throw new Error('تعذر العثور على مسار صالح لتحديث رسالة تقدم rooms.');
}

function isRateLimitError(error) {
    return Number(error?.status) === 429
        || Number(error?.code) === 429
        || Number(error?.rawError?.code) === 429
        || Number(error?.rawError?.status) === 429;
}

function getRetryAfterMs(error) {
    const retryAfterMs = Number(error?.retryAfter);
    if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) return retryAfterMs;

    const retryAfterSeconds = Number(error?.rawError?.retry_after ?? error?.retry_after);
    if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) return retryAfterSeconds * 1000;

    return 2000;
}

function getJoinableVoiceChannels(guild) {
    const everyoneRole = guild.roles?.everyone || guild.roles?.cache?.get(guild.id);
    return [...(guild.channels?.cache?.values?.() || [])].filter(channel => {
        if (channel.type !== ChannelType.GuildVoice) return false;
        if (!everyoneRole || typeof channel.permissionsFor !== 'function') return true;
        try {
            const permissions = channel.permissionsFor(everyoneRole);
            return Boolean(permissions?.has(PermissionsBitField.Flags.ViewChannel)
                && permissions?.has(PermissionsBitField.Flags.Connect));
        } catch {
            return false;
        }
    });
}

function chooseVoiceChannel(guild, channels) {
    const candidates = Array.isArray(channels) ? channels : getJoinableVoiceChannels(guild);
    if (!candidates.length) return null;

    const previousId = lastVoiceChannelByGuild.get(String(guild.id));
    const alternatives = candidates.length > 1
        ? candidates.filter(channel => channel.id !== previousId)
        : candidates;
    const selected = alternatives[Math.floor(Math.random() * alternatives.length)] || candidates[0];
    lastVoiceChannelByGuild.set(String(guild.id), selected.id);
    return selected;
}

function createReminderComponents(guild, roleName, voiceChannel) {
    const accentColor = getGuildBannerHexFast(guild, colorManager.getColor?.() || '#5865F2');
    const iconUrl = guild.iconURL?.({ extension: 'png', size: 128 });
    const header = new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent('## Remind'));
    const container = new ContainerBuilder()
        .setAccentColor(colorToNumber(accentColor, 0x5865F2));
    if (iconUrl) {
        header.setThumbnailAccessory(new ThumbnailBuilder()
            .setURL(iconUrl)
            .setDescription('Server icon'));
        container.addSectionComponents(header);
    } else {
        container.addTextDisplayComponents(new TextDisplayBuilder().setContent('## Remind'));
    }

    const now = new Date();
    const dateLabel = new Intl.DateTimeFormat('en-GB-u-ca-gregory', {
        weekday: 'short',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        timeZone: 'Asia/Riyadh'
    }).format(now);
    const timeLabel = new Intl.DateTimeFormat('en-US-u-ca-gregory', {
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
        timeZone: 'Asia/Riyadh'
    }).format(now);
    const timestamp = `${dateLabel} · ${timeLabel} (UTC+3)`;
    container.addSeparatorComponents(new SeparatorBuilder())
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(
            'متى ناوي تخش الفويسات؟ نحتاج تفاعلك بالفويسات لاهنت'
        ))
        .addSeparatorComponents(new SeparatorBuilder())
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(
            `### To\n${String(roleName || 'Admins').slice(0, 100)}`
        ))
        .addSeparatorComponents(new SeparatorBuilder())
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# By Ahmed · ${timestamp}`));

    const components = [container];
    if (voiceChannel) {
        const joinButton = new ButtonBuilder()
            .setLabel('Join')
            .setStyle(ButtonStyle.Link)
            .setURL(`https://discord.com/channels/${guild.id}/${voiceChannel.id}`);
        components.push(new ActionRowBuilder().addComponents(joinButton));
    }
    return components;
}

/**
 * Fetches only the activity fields used by the rooms leaderboard. The old
 * implementation issued several DB requests for every member; this performs
 * three bounded queries per up-to-300 members instead.
 */
async function loadActivitiesForMembers(memberEntries, dbManager = null) {
    dbManager = dbManager || require('./database').getDatabase();
    const entries = Array.from(memberEntries || []).filter(([, member]) => member?.id && !member.user?.bot);
    const activitiesById = new Map();
    const voiceSessions = (global.client && global.client.voiceSessions) || new Map();

    for (let offset = 0; offset < entries.length; offset += ACTIVITY_QUERY_BATCH_SIZE) {
        const batch = entries.slice(offset, offset + ACTIVITY_QUERY_BATCH_SIZE);
        const ids = batch.map(([userId]) => String(userId));
        const inClause = ids.map(() => '?').join(', ');
        const requestedRows = placeholders(ids.length);

        const [totals, lastVoices, lastMessages] = await Promise.all([
            dbManager.all(
                `SELECT user_id, total_messages, total_voice_time FROM user_totals WHERE user_id IN (${inClause})`,
                ids
            ),
            dbManager.all(
                `WITH requested(user_id) AS (VALUES ${requestedRows})
                 SELECT requested.user_id, voice.end_time, voice.channel_name
                 FROM requested
                 LEFT JOIN voice_sessions AS voice ON voice.id = (
                     SELECT latest.id FROM voice_sessions AS latest
                     WHERE latest.user_id = requested.user_id
                     ORDER BY latest.end_time DESC, latest.id DESC
                     LIMIT 1
                 )`,
                ids
            ),
            dbManager.all(
                `WITH requested(user_id) AS (VALUES ${requestedRows})
                 SELECT requested.user_id, channel.last_message, channel.channel_name
                 FROM requested
                 LEFT JOIN message_channels AS channel ON channel.rowid = (
                     SELECT latest.rowid FROM message_channels AS latest
                     WHERE latest.user_id = requested.user_id
                     ORDER BY latest.last_message DESC, latest.rowid DESC
                     LIMIT 1
                 )`,
                ids
            )
        ]);

        const totalsById = new Map((totals || []).map(row => [String(row.user_id), row]));
        const voicesById = new Map((lastVoices || []).map(row => [String(row.user_id), row]));
        const messagesById = new Map((lastMessages || []).map(row => [String(row.user_id), row]));

        for (const [userIdValue, member] of batch) {
            const userId = String(userIdValue);
            const totalsRow = totalsById.get(userId) || {};
            const voiceRow = voicesById.get(userId) || {};
            const messageRow = messagesById.get(userId) || {};
            const session = voiceSessions.get(userId);
            let liveDuration = 0;

            if (session && !session.isAFK) {
                const liveStart = session.lastTrackedTime || session.startTime || session.sessionStartTime;
                if (Number.isFinite(Number(liveStart))) {
                    liveDuration = Math.max(0, Date.now() - Number(liveStart));
                }
            }

            const activity = {
                totalMessages: Number(totalsRow.total_messages) || 0,
                totalVoiceTime: (Number(totalsRow.total_voice_time) || 0) + liveDuration,
                lastVoiceTime: voiceRow.end_time ?? null,
                lastVoiceChannel: voiceRow.channel_name ?? null,
                lastMessageTime: messageRow.last_message ?? null,
                lastMessageChannel: messageRow.channel_name ?? null
            };

            activitiesById.set(userId, {
                member,
                activity,
                totalActivity: activity.totalMessages + (activity.totalVoiceTime / 60000),
                xp: Math.floor(activity.totalMessages / 10)
            });
        }
    }

    return [...activitiesById.values()].sort((a, b) => b.totalActivity - a.totalActivity);
}

async function sendNotifications({ interaction, guild, roleName, members, voiceChannels }) {
    const guildId = String(guild.id);
    const cooldown = getReminderCooldown(guildId);
    if (cooldown.active) {
        await interaction.followUp({
            embeds: [createReminderCooldownEmbed(guild, cooldown.remainingMs)],
            ephemeral: true
        }).catch(() => {});
        return { cooldown: true, remainingMs: cooldown.remainingMs };
    }

    if (activeNotificationGuilds.has(guildId)) {
        await interaction.followUp({ content: '⏳ توجد عملية تنبيه أخرى جارية في هذا السيرفر؛ لم أبدأ عملية ثانية.', ephemeral: true }).catch(() => {});
        return { busy: true };
    }

    const eligibleMembers = members.filter(member => !member.voice?.channelId);
    const skippedCount = members.length - eligibleMembers.length;
    if (eligibleMembers.length === 0) {
        await interaction.followUp({
            content: 'لا يوجد أعضاء مؤهلون للتذكير حاليًا؛ لم يتم تفعيل الكولداون.',
            ephemeral: true
        }).catch(() => {});
        return { noEligibleMembers: true, skippedCount };
    }

    let reservation;
    try {
        reservation = reserveReminderCooldown(guildId);
    } catch (error) {
        console.error('rooms: تعذر حفظ كولداون زر التذكير:', error?.message || error);
        await interaction.followUp({
            content: '❌ تعذر حفظ كولداون زر التذكير؛ لم أرسل التذكيرات. حاول لاحقًا.',
            ephemeral: true
        }).catch(() => {});
        return { error, cooldownStoreFailed: true };
    }
    if (!reservation.reserved) {
        await interaction.followUp({
            embeds: [createReminderCooldownEmbed(guild, reservation.remainingMs)],
            ephemeral: true
        }).catch(() => {});
        return { cooldown: true, remainingMs: reservation.remainingMs };
    }

    activeNotificationGuilds.add(guildId);

    const voiceChannel = chooseVoiceChannel(guild, voiceChannels);
    const components = createReminderComponents(guild, roleName, voiceChannel);
    let successCount = 0;
    let failedCount = 0;
    let rateLimitedCount = 0;
    let processedCount = 0;
    let statusMessage;
    let stoppedByRateLimit = false;
    let unprocessedCount = 0;
    const buildStatus = (heading, includePrivacyNote = false) => [
        heading,
        `Sended to : ${successCount}/${eligibleMembers.length}`,
        `Done : ${processedCount}`,
        `Failed : ${failedCount}`,
        `Skipped : ${skippedCount}`,
        `Rate Limited : ${rateLimitedCount}`,
        stoppedByRateLimit ? `Unprocessed : ${unprocessedCount}` : '',
        `Total : ${members.length}`,
        voiceChannel ? `Join Room : ${voiceChannel.name}` : 'Join Room : لا يوجد روم صوتي عام متاح',
        includePrivacyNote ? 'لن تُرسل الرسالة لمن لا يستقبل الخاص.' : ''
    ].filter(Boolean).join('\n');

    try {
        statusMessage = await interaction.followUp({
            content: buildStatus('⏳ **ROOMS REMINDER**', true),
            ephemeral: true
        });

        for (const member of eligibleMembers) {
            let blockedByRateLimit = false;
            let stopAfterCurrent = false;

            try {
                await member.send({
                    components,
                    flags: MessageFlags.IsComponentsV2,
                    allowedMentions: { parse: [] }
                });
                successCount += 1;
            } catch (error) {
                if (Number(error?.code) === 50007 || Number(error?.rawError?.code) === 50007) {
                    // The user's privacy settings do not allow DMs; count without logging per recipient.
                    failedCount += 1;
                } else if (isRateLimitError(error)) {
                    blockedByRateLimit = true;
                    rateLimitedCount += 1;
                    const retryAfterMs = getRetryAfterMs(error);
                    await wait(retryAfterMs);
                    try {
                        await member.send({ components, flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
                        successCount += 1;
                    } catch (retryError) {
                        if (isRateLimitError(retryError)) {
                            rateLimitedCount += 1;
                            stoppedByRateLimit = true;
                            stopAfterCurrent = true;
                        } else {
                            failedCount += 1;
                        }
                    }
                } else {
                    failedCount += 1;
                    if (failedCount <= 3) {
                        console.warn(`rooms: تعذر إرسال تنبيه خاص (${error?.code || error?.status || 'خطأ'}): ${error?.message || 'unknown error'}`);
                    }
                }
            }

            processedCount += 1;
            if (stopAfterCurrent) {
                unprocessedCount = eligibleMembers.length - processedCount;
            }
            if (statusMessage && (processedCount % PROGRESS_EVERY === 0 || processedCount === eligibleMembers.length || stopAfterCurrent)) {
                try {
                    await editStatusMessage(
                        interaction,
                        statusMessage,
                        buildStatus(stoppedByRateLimit ? '⛔ **STOPPED SAFELY**' : '⏳ **IN PROGRESS**')
                    );
                    console.info(`rooms: تم تحديث حالة الإرسال ${processedCount}/${eligibleMembers.length}`);
                } catch (editError) {
                    console.warn('rooms: تعذر تحديث رسالة التقدم:', editError?.message || editError);
                }
            }

            if (stopAfterCurrent) break;

            // Pace each operation; discord.js also applies its route/global REST rate-limit queue.
            if (processedCount < eligibleMembers.length && !blockedByRateLimit) {
                await wait(DM_INTERVAL_MS);
            }
        }

        const percentage = Math.round((successCount / Math.max(eligibleMembers.length, 1)) * 100);
        const finalMessage = `${buildStatus(stoppedByRateLimit ? '⛔ **STOPPED SAFELY**' : '✅ **DONE**')}\nSuccess Rate : ${percentage}%`;

        if (statusMessage) {
            try {
                await editStatusMessage(interaction, statusMessage, finalMessage);
            } catch (editError) {
                console.warn('rooms: تعذر تحديث الحالة النهائية:', editError?.message || editError);
            }
        }
        else await interaction.followUp({ content: finalMessage, ephemeral: true });

        return { successCount, failedCount, skippedCount, rateLimitedCount };
    } catch (error) {
        console.error('rooms: فشل سير عملية الإشعارات:', error?.message || error);
        unprocessedCount = Math.max(0, eligibleMembers.length - processedCount);
        const failureMessage = buildStatus('❌ **STOPPED SAFELY**');
        if (statusMessage) {
            try {
                await editStatusMessage(interaction, statusMessage, failureMessage);
            } catch (editError) {
                console.warn('rooms: تعذر تحديث حالة الخطأ:', editError?.message || editError);
            }
        }
        else await interaction.followUp({ content: failureMessage, ephemeral: true }).catch(() => {});
        return { successCount, failedCount, skippedCount, rateLimitedCount, error };
    } finally {
        activeNotificationGuilds.delete(guildId);
    }
}

module.exports = {
    loadActivitiesForMembers,
    sendNotifications,
    getJoinableVoiceChannels,
    getReminderCooldown,
    formatCooldownRemaining,
    createReminderCooldownEmbed
};
