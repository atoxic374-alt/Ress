const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const colorManager = require('../utils/colorManager.js');
const { isUserBlocked } = require('./block.js');
const allowStore = require('../utils/allowStore');
const roomsActivity = require('../utils/roomsActivity');

const name = 'rooms';
const monitoredRestInstances = new WeakSet();

function attachRateLimitMonitor(client) {
    const rest = client?.rest;
    if (!rest || typeof rest.on !== 'function' || monitoredRestInstances.has(rest)) return;
    monitoredRestInstances.add(rest);
    rest.on('rateLimited', info => {
        console.warn(`[Discord REST rate limit] scope=${info?.scope || 'unknown'} global=${Boolean(info?.global)} retryAfter=${Number(info?.retryAfter) || 0}ms route=${info?.route || 'unknown'} method=${info?.method || 'unknown'}`);
    });
}

function formatTimeSince(timestamp) {
    if (!timestamp) return 'No Data';

    const now = Date.now();
    const diff = now - new Date(timestamp).getTime();

    const days = Math.floor(diff / (1000 * 60 * 60 * 24));
    const hours = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
    const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
    const seconds = Math.floor((diff % (1000 * 60)) / 1000);

    const parts = [];
    if (days > 0) parts.push(`${days}d`);
    if (hours > 0) parts.push(`${hours}h`);
    if (minutes > 0 && days === 0) parts.push(`${minutes}m`);
    if (seconds > 0 && days === 0 && hours === 0) parts.push(`${seconds}s`);

    return parts.length > 0 ? parts.join(' ') + ' ago' : 'Now';
}

function formatDuration(milliseconds) {
    if (!milliseconds || milliseconds <= 0) return '**لا يوجد**';

    const totalSeconds = Math.floor(milliseconds / 1000);
    const totalMinutes = Math.floor(totalSeconds / 60);
    const totalHours = Math.floor(totalMinutes / 60);
    const days = Math.floor(totalHours / 24);

    const hours = totalHours % 24;
    const minutes = totalMinutes % 60;

    const parts = [];
    if (days > 0) parts.push(`**${days}** d`);
    if (hours > 0) parts.push(`**${hours}** h`);
    if (minutes > 0) parts.push(`**${minutes}** m`);

    return parts.length > 0 ? parts.join(' و ') : '**أقل من دقيقة**';
}

function normalizeName(value) {
    return (value || '').toLowerCase().replace(/\s+/g, '');
}

function findBestRoleMatch(roles, searchTerm) {
    const normalizedSearch = normalizeName(searchTerm);
    return roles.find(role => normalizeName(role.name) === normalizedSearch)
        || roles.find(role => normalizeName(role.name).startsWith(normalizedSearch))
        || roles.find(role => normalizeName(role.name).includes(normalizedSearch));
}

function findBestMemberMatch(members, searchTerm) {
    const normalizedSearch = normalizeName(searchTerm);
    const getDisplayName = member => normalizeName(member.displayName);
    const getUsername = member => normalizeName(member.user.username);
    return members.find(member => getDisplayName(member) === normalizedSearch || getUsername(member) === normalizedSearch)
        || members.find(member => getDisplayName(member).startsWith(normalizedSearch) || getUsername(member).startsWith(normalizedSearch))
        || members.find(member => getDisplayName(member).includes(normalizedSearch) || getUsername(member).includes(normalizedSearch));
}

async function loadGuildMemberCache(guild) {
    let members = guild.members.cache;
    let error = null;
    const expectedCount = Number(guild.memberCount) || 0;

    if (expectedCount > 0 && members.size < expectedCount) {
        try {
            // Presences are unnecessary for the rooms report; omitting them reduces payload and work.
            members = await guild.members.fetch({ withPresences: false });
        } catch (fetchError) {
            error = fetchError;
            console.warn('rooms: تعذر إكمال كاش أعضاء السيرفر؛ سيتم استخدام الأعضاء المحمّلين:', fetchError.message);
        }
    }

    return { members, error };
}

async function getUserActivity(userId) {
    try {
        const { getDatabase } = require('../utils/database');
        const dbManager = getDatabase();

        const stats = await dbManager.getUserStats(userId);
        const weeklyStats = await dbManager.getWeeklyStats(userId);

        const lastVoiceSession = await dbManager.get(`
            SELECT end_time, channel_name 
            FROM voice_sessions 
            WHERE user_id = ? 
            ORDER BY end_time DESC 
            LIMIT 1
        `, [userId]);

        const lastMessage = await dbManager.get(`
            SELECT last_message, channel_name 
            FROM message_channels 
            WHERE user_id = ? 
            ORDER BY last_message DESC 
            LIMIT 1
        `, [userId]);

        const activeSessions = (global.client && global.client.voiceSessions) || new Map();
        let liveDuration = 0;
        if (activeSessions.has(userId)) {
            const session = activeSessions.get(userId);
            if (session && !session.isAFK) {
                const liveStart = session.lastTrackedTime || session.startTime || session.sessionStartTime;
                liveDuration = Math.max(0, Date.now() - liveStart);
            }
        }

        return {
            totalMessages: stats.totalMessages || 0,
            totalVoiceTime: (stats.totalVoiceTime || 0) + liveDuration,
            weeklyMessages: weeklyStats.weeklyMessages || 0,
            weeklyVoiceTime: (weeklyStats.weeklyTime || 0) + liveDuration,
            lastVoiceTime: lastVoiceSession ? lastVoiceSession.end_time : null,
            lastVoiceChannel: lastVoiceSession ? lastVoiceSession.channel_name : null,
            lastMessageTime: lastMessage ? lastMessage.last_message : null,
            lastMessageChannel: lastMessage ? lastMessage.channel_name : null
        };
    } catch (error) {
        console.error('خطأ في جلب نشاط المستخدم:', error);
        return {
            totalMessages: 0,
            totalVoiceTime: 0,
            weeklyMessages: 0,
            weeklyVoiceTime: 0,
            lastVoiceTime: null,
            lastVoiceChannel: null,
            lastMessageTime: null,
            lastMessageChannel: null
        };
    }
}

async function execute(message, args, { client, BOT_OWNERS, ADMIN_ROLES }) {
    attachRateLimitMonitor(client);
    if (isUserBlocked(message.author.id)) {
        const blockedEmbed = colorManager.createEmbed()
            .setDescription('**🚫 أنت محظور من استخدام أوامر البوت**\n**للاستفسار، تواصل مع إدارة السيرفر**')
            .setThumbnail(client.user.displayAvatarURL({ format: 'png', size: 128 }));
        await message.channel.send({ embeds: [blockedEmbed] });
        return;
    }

    const member = await message.guild.members.fetch(message.author.id);
    const hasAdministrator = member.permissions.has('Administrator');
    const allowConfig = allowStore.loadAllowConfig().rooms;
    const hasAllowedRole = member.roles.cache.some(role => allowConfig.roles.includes(role.id));
    const hasAllowedUser = allowConfig.users.includes(member.id);

    if (!hasAdministrator && !hasAllowedRole && !hasAllowedUser) {
        await message.react('❌');
        return;
    }

    // التحقق من أمر admin
    if (args[0] && args[0].toLowerCase() === 'admin') {
        await showAdminRolesActivity(message, client, ADMIN_ROLES);
        return;
    }

    let targetRole = message.mentions.roles.first();
    let targetUser = message.mentions.users.first();

    // إذا لم يكن هناك منشن، تحقق من ID
    if (!targetRole && !targetUser && args[0]) {
        const id = args[0];

        // محاولة البحث عن رول بالـ ID
        try {
            targetRole = await message.guild.roles.fetch(id);
        } catch (error) {
            // ليس رول، جرب مستخدم
        }

        // إذا لم يكن رول، جرب مستخدم
        if (!targetRole) {
            try {
                const fetchedMember = await message.guild.members.fetch(id);
                targetUser = fetchedMember.user;
            } catch (error) {
                // ليس مستخدم أيضاً
            }
        }
    }

    if (!targetRole && !targetUser && args.length > 0) {
        const searchTerm = args.join(' ');
        const roleByName = findBestRoleMatch(message.guild.roles.cache, searchTerm);
        const memberByName = findBestMemberMatch(message.guild.members.cache, searchTerm);

        if (roleByName) {
            targetRole = roleByName;
        } else if (memberByName) {
            targetUser = memberByName.user;
        }
    }

    if (!targetRole && !targetUser) {
        const embed = colorManager.createEmbed()
            .setTitle('**Rooms System**')
            .setDescription('**الرجاء منشن رول أو عضو أو كتابة ID أو الاسم**\n\n**أمثلة :**\n`rooms @Role`\n`rooms @User`\n`rooms 636930315503534110`\n`rooms اسم-العضو`\n`rooms admin` - لعرض جميع الأدمن')
            .setThumbnail(client.user.displayAvatarURL({ format: 'png', size: 128 }));

        await message.channel.send({ embeds: [embed] });
        return;
    }

    if (targetUser) {
        await showUserActivity(message, targetUser, client);
    } else {
        await showRoleActivity(message, targetRole, client);
    }
}

async function showUserActivity(message, user, client) {
    try {
        const member = await message.guild.members.fetch(user.id);
        const activity = await getUserActivity(user.id);

        let lastVoiceInfo = '**No Data**';
        if (activity.lastVoiceChannel) {
            const voiceChannel = message.guild.channels.cache.find(ch => ch.name === activity.lastVoiceChannel);
            const channelMention = voiceChannel ? `<#${voiceChannel.id}>` : `**${activity.lastVoiceChannel}**`;
            const timeAgo = formatTimeSince(activity.lastVoiceTime);
            lastVoiceInfo = `${channelMention} - \`${timeAgo}\``;
        }

        let lastMessageInfo = '**No Data**';
        if (activity.lastMessageChannel) {
            const textChannel = message.guild.channels.cache.find(ch => ch.name === activity.lastMessageChannel);
            const channelMention = textChannel ? `<#${textChannel.id}>` : `**${activity.lastMessageChannel}**`;
            const timeAgo = formatTimeSince(activity.lastMessageTime);
            lastMessageInfo = `${channelMention} - \`${timeAgo}\``;
        }

        const embed = colorManager.createEmbed()
            .setTitle(`**User Activity**`)
            .setThumbnail(user.displayAvatarURL({ dynamic: true }))
            .setDescription(`** User :** ${user}`)
            .addFields([
                { name: '**<:emoji_7:1429246526949036212> Last voice room **', value: lastVoiceInfo, inline: false },
                { name: '**<:emoji_8:1429246555726020699> Last Text Room**', value: lastMessageInfo, inline: false }
            ])
            .setFooter({ text: `By Ahmed.`, iconURL: message.guild.iconURL({ dynamic: true }) })
            .setTimestamp();

        await message.channel.send({ embeds: [embed] });
    } catch (error) {
        console.error('خطأ في عرض نشاط المستخدم:', error);
        await message.channel.send({ content: '**حدث خطأ أثناء جلب البيانات**' });
    }
}

async function showAdminRolesActivity(message, client, ADMIN_ROLES) {
    try {
        const adminRoleIds = [...new Set((Array.isArray(ADMIN_ROLES) ? ADMIN_ROLES : [])
            .map(roleId => String(roleId).replace(/[<@&>]/g, '').trim())
            .filter(roleId => /^\d{16,20}$/.test(roleId)))];

        if (!adminRoleIds.length) {
            await message.channel.send({ content: '**لا توجد رولات معرفة في adminRoles.json أو أن IDs الرولات غير صحيحة.**' });
            return;
        }

        // Reuse the complete cache when available; fetch members once, without presences, otherwise.
        const [memberCacheResult, voiceChannels] = await Promise.all([
            loadGuildMemberCache(message.guild),
            Promise.resolve().then(() => roomsActivity.getJoinableVoiceChannels(message.guild))
        ]);
        const { members: fetchedMembers, error: memberFetchError } = memberCacheResult;
        const roles = await Promise.all(adminRoleIds.map(async roleId => {
            try {
                return message.guild.roles.cache.get(roleId) || await message.guild.roles.fetch(roleId);
            } catch (error) {
                console.warn(`rooms: تعذر جلب الرول ${roleId}:`, error.message);
                return null;
            }
        }));

        // جمع جميع الأعضاء من جميع رولات الأدمن وإزالة التكرار بين الرولات
        const allAdminMembers = new Map();

        for (const role of roles.filter(Boolean)) {
            const roleMembers = fetchedMembers
                ? fetchedMembers.filter(member => member.roles.cache.has(role.id))
                : role.members;
            for (const [memberId, member] of roleMembers) {
                if (!member.user?.bot) {
                    allAdminMembers.set(memberId, member);
                }
            }
        }

        if (allAdminMembers.size === 0) {
            const embed = colorManager.createEmbed()
                .setDescription(memberFetchError
                    ? '**تعذر تحميل أعضاء السيرفر. فعّل Server Members Intent من بوابة Discord ثم أعد تشغيل البوت.**'
                    : '**لم يتم العثور على أعضاء في الرولات المسجلة في adminRoles.json. تحقق من IDs الرولات.**')
                .setThumbnail(client.user.displayAvatarURL({ format: 'png', size: 128 }));
            await message.channel.send({ embeds: [embed] });
            return;
        }

        const memberEntries = [...allAdminMembers.entries()];
        const memberActivities = await roomsActivity.loadActivitiesForMembers(memberEntries);

        let currentPage = 0;
        const itemsPerPage = 10;
        const totalPages = Math.ceil(memberActivities.length / itemsPerPage);

        const generateEmbed = (page) => {
            const start = page * itemsPerPage;
            const end = Math.min(start + itemsPerPage, memberActivities.length);
            const pageMembers = memberActivities.slice(start, end);

            const embed = colorManager.createEmbed()
                .setTitle(`**Rooms : Admin Roles**`)
                .setDescription(`** All members :** ${memberActivities.length}${memberFetchError ? '\n\n⚠️ تعذر تحميل قائمة أعضاء السيرفر كاملة؛ يلزم تفعيل Server Members Intent حتى تظهر كل الرولات.' : ''}`)
                .setFooter({ text: `By Ahmed. | صفحة ${page + 1} من ${totalPages}`, iconURL: message.guild.iconURL({ dynamic: true }) })
                .setTimestamp();

            pageMembers.forEach((data, index) => {
                const globalRank = start + index + 1;
                const member = data.member;
                const activity = data.activity;

                let lastVoiceInfo = '**No Data**';
                if (activity.lastVoiceChannel) {
                    const voiceChannel = message.guild.channels.cache.find(ch => ch.name === activity.lastVoiceChannel);
                    const channelMention = voiceChannel ? `<#${voiceChannel.id}>` : `**${activity.lastVoiceChannel}**`;
                    const timeAgo = formatTimeSince(activity.lastVoiceTime);
                    lastVoiceInfo = `${channelMention} - \`${timeAgo}\``;
                }

                let lastMessageInfo = '**No Data**';
                if (activity.lastMessageChannel) {
                    const textChannel = message.guild.channels.cache.find(ch => ch.name === activity.lastMessageChannel);
                    const channelMention = textChannel ? `<#${textChannel.id}>` : `**${activity.lastMessageChannel}**`;
                    const timeAgo = formatTimeSince(activity.lastMessageTime);
                    lastMessageInfo = `${channelMention} - \`${timeAgo}\``;
                }

                embed.addFields([{
                    name: `**#${globalRank} - ${member.displayName}**`,
                    value: `> **<:emoji_7:1429246526949036212> Last Voice :** ${lastVoiceInfo}\n` +
                           `> **<:emoji_8:1429246555726020699> Last Text :** ${lastMessageInfo}`,
                    inline: false
                }]);
            });

            return embed;
        };

        const generateButtons = (page) => {
            const row1 = new ActionRowBuilder();

            const leftButton = new ButtonBuilder()
                .setCustomId('rooms_previous')
                .setEmoji('<:emoji_13:1429263136136888501>')
                .setStyle(ButtonStyle.Primary)
                .setDisabled(page === 0);

            const rightButton = new ButtonBuilder()
                .setCustomId('rooms_next')
                .setEmoji('<:emoji_14:1429263186539974708>')
                .setStyle(ButtonStyle.Primary)
                .setDisabled(page === totalPages - 1);

            row1.addComponents(leftButton, rightButton);

            const row2 = new ActionRowBuilder();

            const mentionButton = new ButtonBuilder()
                .setCustomId('rooms_mention')
                .setLabel('Mention')
.setEmoji('<:emoji_52:1430734157885210654>')
                .setStyle(ButtonStyle.Secondary);

            const notifyButton = new ButtonBuilder()
                .setCustomId('rooms_notify')
                .setLabel('Notify')
.setEmoji('<:emoji_53:1430740078321209365>')
                .setStyle(ButtonStyle.Secondary);

            row2.addComponents(mentionButton, notifyButton);

            return [row1, row2];
        };

        const sentMessage = await message.channel.send({
            embeds: [generateEmbed(currentPage)],
            components: generateButtons(currentPage)
        });

        const filter = i => i.user.id === message.author.id;
        const collector = sentMessage.createMessageComponentCollector({ filter, time: 300000 });

        let isNotifyInProgress = false;

        collector.on('collect', async interaction => {
            console.log(`🔘 تم الضغط على زر: ${interaction.customId} من قبل ${interaction.user.tag}`);

            try {
                if (interaction.customId === 'rooms_previous') {
                    if (interaction.replied || interaction.deferred) return;
                    currentPage = Math.max(0, currentPage - 1);
                    await interaction.update({
                        embeds: [generateEmbed(currentPage)],
                        components: generateButtons(currentPage)
                    });
                } else if (interaction.customId === 'rooms_next') {
                    if (interaction.replied || interaction.deferred) return;
                    currentPage = Math.min(totalPages - 1, currentPage + 1);
                    await interaction.update({
                        embeds: [generateEmbed(currentPage)],
                        components: generateButtons(currentPage)
                    });
                } else if (interaction.customId === 'rooms_mention') {
                    if (interaction.replied || interaction.deferred) return;
                    
                    // فلترة الأعضاء - استبعاد الموجودين في الرومات الصوتية
                    // Voice state is already available on the loaded member cache; avoid one REST fetch per person.
                    const membersToMention = memberActivities
                        .filter(data => !data.member.voice?.channelId)
                        .map(data => data.member.id);
                    
                    // تقسيم المنشنات إلى مجموعات لتجنب تجاوز حد 2000 حرف
                    const mentions = membersToMention.map(id => `<@${id}>`);
                    const mentionChunks = [];
                    let currentChunk = '';
                    
                    for (const mention of mentions) {
                        if ((currentChunk + mention + ' ').length > 1900) { // ترك مساحة آمنة
                            mentionChunks.push(currentChunk.trim());
                            currentChunk = mention + ' ';
                        } else {
                            currentChunk += mention + ' ';
                        }
                    }
                    if (currentChunk.trim()) {
                        mentionChunks.push(currentChunk.trim());
                    }

                    const skippedCount = memberActivities.length - membersToMention.length;
                    const mentionEmbed = colorManager.createEmbed()
                        .setTitle(`**Admin Roles**`)
                        .setDescription(`**تم منشن ${membersToMention.length} عضو من رولات الأدمن**\n**تم استبعاد ${skippedCount} عضو (في الرومات الصوتية)**\n**عدد الرسائل:** ${mentionChunks.length}`)
                        .setThumbnail(client.user.displayAvatarURL({ format: 'png', size: 128 }))
                        .setFooter({ text: 'By Ahmed.' })
                        .setTimestamp();

                    // إرسال المنشن بشكل منفصل حتى لا تختفي القائمة عند تحديث الأزرار.
                    await interaction.reply({
                        content: mentionChunks[0] || 'لا يوجد أعضاء للمنشن (جميعهم في الرومات الصوتية)',
                        embeds: [mentionEmbed]
                    });
                    
                    // إرسال باقي الرسائل كرسائل منفصلة
                    for (let i = 1; i < mentionChunks.length; i++) {
                        await interaction.channel.send({
                            content: mentionChunks[i]
                        });
                    }
                } else if (interaction.customId === 'rooms_notify') {
                    console.log(`🔔 بدء معالجة زر التنبيه للأدمن - حالة: replied=${interaction.replied}, deferred=${interaction.deferred}, inProgress=${isNotifyInProgress}`);

                    if (interaction.replied || interaction.deferred) {
                        console.log('⚠️ تم تجاهل ضغطة زر تنبيه - التفاعل معالج مسبقاً');
                        await interaction.reply({ 
                            content: '**⏳ يوجد عملية إرسال تنبيهات جارية حالياً، الرجاء الانتظار**', 
                            ephemeral: true 
                        }).catch(() => {});
                        return;
                    }

                    if (isNotifyInProgress) {
                        console.log('⚠️ عملية تنبيه قيد التنفيذ بالفعل');
                        await interaction.reply({ 
                            content: '**⏳ يوجد عملية إرسال تنبيهات جارية حالياً، الرجاء الانتظار**', 
                            ephemeral: true 
                        }).catch(() => {});
                        return;
                    }

                    isNotifyInProgress = true;
                    console.log('✅ تم تعيين isNotifyInProgress = true');

                    try {
                        const updatedButtons = generateButtons(currentPage);
                        const notifyButtonRow = updatedButtons[1];
                        const notifyButton = notifyButtonRow.components.find(btn => btn.data.custom_id === 'rooms_notify');
                        if (notifyButton) {
                            notifyButton.setLabel('Notified').setEmoji('<:emoji_42:1430334150057001042>').setDisabled(true).setStyle(ButtonStyle.Secondary);
                        }

                        await interaction.update({
                            embeds: [generateEmbed(currentPage)],
                            components: updatedButtons
                        });

                        await roomsActivity.sendNotifications({
                            interaction,
                            guild: message.guild,
                            roleName: 'Admins',
                            members: memberActivities.map(data => data.member),
                            voiceChannels
                        });
                    } catch (notifyError) {
                        console.error('❌ خطأ في معالج التنبيه:', notifyError);
                        try {
                            await interaction.followUp({
                                content: `**❌ حدث خطأ أثناء إرسال التنبيهات**\n\n**السبب:** ${notifyError.message || 'خطأ غير معروف'}`,
                                ephemeral: true
                            });
                        } catch (editError) {
                            console.error('خطأ في إرسال رسالة الخطأ:', editError);
                        }
                    } finally {
                        isNotifyInProgress = false;
                        console.log('🔓 تم إعادة تعيين isNotifyInProgress = false');
                    }
                }
            } catch (error) {
                console.error('خطأ في معالج الأزرار:', error);
                if (!interaction.replied && !interaction.deferred) {
                    await interaction.reply({ content: '**حدث خطأ أثناء معالجة الطلب**', ephemeral: true });
                }
            }
        });

        collector.on('end', () => {
            sentMessage.edit({ components: [] }).catch(console.error);
        });

    } catch (error) {
        console.error('خطأ في عرض نشاط الأدمن:', error);
        await message.channel.send({ content: '**حدث خطأ أثناء جلب البيانات**' });
    }
}

async function showRoleActivity(message, role, client) {
    try {
        const [memberCacheResult, voiceChannels] = await Promise.all([
            loadGuildMemberCache(message.guild),
            Promise.resolve().then(() => roomsActivity.getJoinableVoiceChannels(message.guild))
        ]);
        const { members: guildMembers, error: memberFetchError } = memberCacheResult;
        const members = guildMembers.filter(member => member.roles.cache.has(role.id));

        if (members.size === 0) {
            const embed = colorManager.createEmbed()
                .setDescription('**No one in the role**')
                .setThumbnail(client.user.displayAvatarURL({ format: 'png', size: 128 }));
            await message.channel.send({ embeds: [embed] });
            return;
        }

        const memberEntries = [...members.entries()].filter(([, member]) => !member.user.bot);
        const memberActivities = await roomsActivity.loadActivitiesForMembers(memberEntries);

        let currentPage = 0;
        const itemsPerPage = 10;
        const totalPages = Math.ceil(memberActivities.length / itemsPerPage);

        const generateEmbed = (page) => {
            const start = page * itemsPerPage;
            const end = Math.min(start + itemsPerPage, memberActivities.length);
            const pageMembers = memberActivities.slice(start, end);

            const embed = colorManager.createEmbed()
                .setTitle(`**Rooms : ${role.name}**`)
                .setDescription(`** All members :** ${memberActivities.length}${memberFetchError ? '\n\n⚠️ تعذر تحميل قائمة السيرفر كاملة؛ المعروض هو الأعضاء المتاحون في الكاش.' : ''}`)
                .setFooter({ text: `By Ahmed. | صفحة ${page + 1} من ${totalPages}`, iconURL: message.guild.iconURL({ dynamic: true }) })
                .setTimestamp();

            pageMembers.forEach((data, index) => {
                const globalRank = start + index + 1;
                const member = data.member;
                const activity = data.activity;

                let lastVoiceInfo = '**No Data**';
                if (activity.lastVoiceChannel) {
                    const voiceChannel = message.guild.channels.cache.find(ch => ch.name === activity.lastVoiceChannel);
                    const channelMention = voiceChannel ? `<#${voiceChannel.id}>` : `**${activity.lastVoiceChannel}**`;
                    const timeAgo = formatTimeSince(activity.lastVoiceTime);
                    lastVoiceInfo = `${channelMention} - \`${timeAgo}\``;
                }

                let lastMessageInfo = '**No Data**';
                if (activity.lastMessageChannel) {
                    const textChannel = message.guild.channels.cache.find(ch => ch.name === activity.lastMessageChannel);
                    const channelMention = textChannel ? `<#${textChannel.id}>` : `**${activity.lastMessageChannel}**`;
                    const timeAgo = formatTimeSince(activity.lastMessageTime);
                    lastMessageInfo = `${channelMention} - \`${timeAgo}\``;
                }

                embed.addFields([{
                    name: `**#${globalRank} - ${member.displayName}**`,
                    value: `> **<:emoji_7:1429246526949036212> Last Voice :** ${lastVoiceInfo}\n` +
                           `> **<:emoji_8:1429246555726020699> Last Text :** ${lastMessageInfo}`,
                    inline: false
                }]);
            });

            return embed;
        };

        const generateButtons = (page) => {
            const row1 = new ActionRowBuilder();

            const leftButton = new ButtonBuilder()
                .setCustomId('rooms_previous')
                .setEmoji('<:emoji_13:1429263136136888501>')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(page === 0);

            const rightButton = new ButtonBuilder()
                .setCustomId('rooms_next')
                .setEmoji('<:emoji_14:1429263186539974708>')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(page === totalPages - 1);

            row1.addComponents(leftButton, rightButton);

            const row2 = new ActionRowBuilder();

            const mentionButton = new ButtonBuilder()
                .setCustomId('rooms_mention')
                .setLabel('Mention')
.setEmoji('<:emoji_52:1430734157885210654>')
                .setStyle(ButtonStyle.Secondary);

            const notifyButton = new ButtonBuilder()
                .setCustomId('rooms_notify')
                .setLabel('Notify')
.setEmoji('<:emoji_53:1430740078321209365>')
                .setStyle(ButtonStyle.Secondary);

            row2.addComponents(mentionButton, notifyButton);

            return [row1, row2];
        };

        const sentMessage = await message.channel.send({
            embeds: [generateEmbed(currentPage)],
            components: generateButtons(currentPage)
        });

        const filter = i => i.user.id === message.author.id;
        const collector = sentMessage.createMessageComponentCollector({ filter, time: 300000 });

        let isNotifyInProgress = false;

        collector.on('collect', async interaction => {
            console.log(`🔘 تم الضغط على زر: ${interaction.customId} من قبل ${interaction.user.tag}`);

            try {
                if (interaction.customId === 'rooms_previous') {
                    if (interaction.replied || interaction.deferred) return;
                    currentPage = Math.max(0, currentPage - 1);
                    await interaction.update({
                        embeds: [generateEmbed(currentPage)],
                        components: generateButtons(currentPage)
                    });
                } else if (interaction.customId === 'rooms_next') {
                    if (interaction.replied || interaction.deferred) return;
                    currentPage = Math.min(totalPages - 1, currentPage + 1);
                    await interaction.update({
                        embeds: [generateEmbed(currentPage)],
                        components: generateButtons(currentPage)
                    });
                } else if (interaction.customId === 'rooms_mention') {
                    if (interaction.replied || interaction.deferred) return;
                    
                    // فلترة الأعضاء - استبعاد الموجودين في الرومات الصوتية
                    // Voice state is already available on the loaded member cache; avoid one REST fetch per person.
                    const membersToMention = memberActivities
                        .filter(data => !data.member.voice?.channelId)
                        .map(data => data.member.id);
                    
                    // تقسيم المنشنات إلى مجموعات لتجنب تجاوز حد 2000 حرف
                    const mentions = membersToMention.map(id => `<@${id}>`);
                    const mentionChunks = [];
                    let currentChunk = '';
                    
                    for (const mention of mentions) {
                        if ((currentChunk + mention + ' ').length > 1900) { // ترك مساحة آمنة
                            mentionChunks.push(currentChunk.trim());
                            currentChunk = mention + ' ';
                        } else {
                            currentChunk += mention + ' ';
                        }
                    }
                    if (currentChunk.trim()) {
                        mentionChunks.push(currentChunk.trim());
                    }

                    const skippedCount = memberActivities.length - membersToMention.length;
                    const mentionEmbed = colorManager.createEmbed()
                        .setTitle(`**Mention: ${role.name}**`)
                        .setDescription(`**تم منشن ${membersToMention.length} عضو من الرول**\n**تم استبعاد ${skippedCount} عضو (في الرومات الصوتية)**\n**عدد الرسائل:** ${mentionChunks.length}`)
                        .setThumbnail(client.user.displayAvatarURL({ format: 'png', size: 128 }))
                        .setFooter({ text: 'By Ahmed.' })
                        .setTimestamp();

                    // إرسال المنشن بشكل منفصل حتى لا تختفي القائمة عند تحديث الأزرار.
                    await interaction.reply({
                        content: mentionChunks[0] || 'لا يوجد أعضاء للمنشن (جميعهم في الرومات الصوتية)',
                        embeds: [mentionEmbed]
                    });
                    
                    // إرسال باقي الرسائل كرسائل منفصلة
                    for (let i = 1; i < mentionChunks.length; i++) {
                        await interaction.channel.send({
                            content: mentionChunks[i]
                        });
                    }
                } else if (interaction.customId === 'rooms_notify') {
                    console.log(`🔔 بدء معالجة زر التنبيه - حالة: replied=${interaction.replied}, deferred=${interaction.deferred}, inProgress=${isNotifyInProgress}`);

                    if (interaction.replied || interaction.deferred) {
                        console.log('⚠️ تم تجاهل ضغطة زر تنبيه - التفاعل معالج مسبقاً');
                        return;
                    }

                    if (isNotifyInProgress) {
                        console.log('⚠️ عملية تنبيه قيد التنفيذ بالفعل');
                        await interaction.reply({ 
                            content: '**⏳ يوجد عملية إرسال تنبيهات جارية حالياً، الرجاء الانتظار**', 
                            ephemeral: true 
                        }).catch(() => {});
                        return;
                    }

                    isNotifyInProgress = true;
                    console.log('✅ تم تعيين isNotifyInProgress = true');

                    try {
                        // تغيير نص الزر إلى "تم التنبيه" وتعطيله
                        const updatedButtons = generateButtons(currentPage);
                        const notifyButtonRow = updatedButtons[1];
                        const notifyButton = notifyButtonRow.components.find(btn => btn.data.custom_id === 'rooms_notify');
                        if (notifyButton) {
                            notifyButton.setLabel('Notified').setEmoji('<:emoji_42:1430334150057001042>').setDisabled(true).setStyle(ButtonStyle.Secondary);
                        }

                        await interaction.update({
                            embeds: [generateEmbed(currentPage)],
                            components: updatedButtons
                        });

                        await roomsActivity.sendNotifications({
                            interaction,
                            guild: message.guild,
                            roleName: role.name,
                            members: memberActivities.map(data => data.member),
                            voiceChannels
                        });
                    } catch (notifyError) {
                        console.error('❌ خطأ في معالج التنبيه:', notifyError);
                        try {
                            await interaction.followUp({
                                content: `**❌ حدث خطأ أثناء إرسال التنبيهات**\n\n**السبب:** ${notifyError.message || 'خطأ غير معروف'}`,
                                ephemeral: true
                            });
                        } catch (editError) {
                            console.error('خطأ في إرسال رسالة الخطأ:', editError);
                        }
                    } finally {
                        isNotifyInProgress = false;
                        console.log('🔓 تم إعادة تعيين isNotifyInProgress = false');
                    }
                }
            } catch (error) {
                console.error('خطأ في معالج الأزرار:', error);
                if (!interaction.replied && !interaction.deferred) {
                    await interaction.reply({ content: '**حدث خطأ أثناء معالجة الطلب**', ephemeral: true });
                }
            }
        });

        collector.on('end', () => {
            sentMessage.edit({ components: [] }).catch(console.error);
        });

    } catch (error) {
        console.error('خطأ في عرض نشاط الرول:', error);
        await message.channel.send({ content: '**حدث خطأ أثناء جلب البيانات**' });
    }
}

module.exports = {
    name,
    execute
};
