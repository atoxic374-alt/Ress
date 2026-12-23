const { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, ContainerBuilder, MessageFlags, PermissionsBitField, SectionBuilder, SeparatorBuilder, TextDisplayBuilder, ThumbnailBuilder } = require('discord.js');
const colorManager = require('../utils/colorManager.js');
const { isUserBlocked } = require('./block.js');
const allowStore = require('../utils/allowStore');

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

function buildChannelNameIndex(guild) {
    // أول قناة لكل اسم (نفس سلوك find القديم) لكن بدون مسح كامل لكل عضو.
    const index = new Map();
    for (const channel of guild.channels.cache.values()) {
        if (!index.has(channel.name)) index.set(channel.name, channel);
    }
    return index;
}

function formatLastChannelInfo(channelIndex, channelName, timestamp) {
    if (!channelName) return '**No Data**';
    const channel = channelIndex.get(channelName);
    const channelMention = channel ? `<#${channel.id}>` : `**${channelName}**`;
    return `${channelMention} - \`${formatTimeSince(timestamp)}\``;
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

const MEMBER_FETCH_TTL_MS = 15 * 60 * 1000;
const memberFetchState = new Map();

async function loadGuildMemberCache(guild) {
    // بعد أول fetch ناجح تبقى الأحداث (GuildMembers intent) تحدّث الكاش،
    // فإعادة الجلب الكامل مع كل أمر لا تزيد الدقة وتزيد الضغط فقط.
    const expectedCount = Number(guild.memberCount) || 0;
    const state = memberFetchState.get(guild.id) || {};
    const fresh = state.fetchedAt && Date.now() - state.fetchedAt < MEMBER_FETCH_TTL_MS;

    if (!fresh && expectedCount > 0 && guild.members.cache.size < expectedCount) {
        // الأوامر المتزامنة تشارك نفس الطلب بدل ما يبدأ كل واحد fetch كامل.
        // Presences are unnecessary for the rooms report; omitting them reduces payload and work.
        state.promise ??= guild.members.fetch({ withPresences: false })
            .then(() => { state.fetchedAt = Date.now(); })
            .finally(() => { state.promise = null; });
        memberFetchState.set(guild.id, state);

        try {
            await state.promise;
        } catch (fetchError) {
            console.warn('rooms: تعذر إكمال كاش أعضاء السيرفر؛ سيتم استخدام الأعضاء المحمّلين:', fetchError.message);
            return { members: guild.members.cache, error: fetchError };
        }
    }

    return { members: guild.members.cache, error: null };
}

async function getUserLastSeen(userId) {
    try {
        const { getDatabase } = require('../utils/database');
        const dbManager = getDatabase();

        // أمر عضو واحد يعرض فقط آخر صوت وآخر رسالة: استعلامان بالتوازي بدل 4 بالتسلسل.
        const [lastVoiceSession, lastMessage] = await Promise.all([
            dbManager.get(`
                SELECT end_time, channel_name
                FROM voice_sessions
                WHERE user_id = ?
                ORDER BY end_time DESC, id DESC
                LIMIT 1
            `, [userId]),
            dbManager.get(`
                SELECT last_message, channel_name
                FROM message_channels
                WHERE user_id = ?
                ORDER BY last_message DESC, rowid DESC
                LIMIT 1
            `, [userId])
        ]);

        return {
            lastVoiceTime: lastVoiceSession ? lastVoiceSession.end_time : null,
            lastVoiceChannel: lastVoiceSession ? lastVoiceSession.channel_name : null,
            lastMessageTime: lastMessage ? lastMessage.last_message : null,
            lastMessageChannel: lastMessage ? lastMessage.channel_name : null
        };
    } catch (error) {
        console.error('خطأ في جلب نشاط المستخدم:', error);
        return {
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

    // إذا لم يكن هناك منشن، تحقق من ID (فقط لو الصيغة ID صحيحة؛ بدون طلبات REST على نص عادي)
    if (!targetRole && !targetUser && args[0] && /^\d{16,20}$/.test(args[0])) {
        const id = args[0];

        // الرولات تكون كاملة في الكاش (Guilds intent) فلا حاجة لطلب REST.
        targetRole = message.guild.roles.cache.get(id) || null;

        // إذا لم يكن رول، جرب مستخدم (fetch يبدأ من الكاش أولاً)
        if (!targetRole) {
            const fetchedMember = await message.guild.members.fetch(id).catch(() => null);
            if (fetchedMember) targetUser = fetchedMember.user;
        }
    }

    if (!targetRole && !targetUser && args.length > 0) {
        const searchTerm = args.join(' ');
        const roleByName = findBestRoleMatch(message.guild.roles.cache, searchTerm);
        let memberByName = roleByName ? null : findBestMemberMatch(message.guild.members.cache, searchTerm);

        // الكاش قد يكون ناقصاً: بحث خفيف من Discord (طلب واحد) بدل الاعتماد على الكاش فقط.
        if (!roleByName && !memberByName && !/^\d{16,20}$/.test(searchTerm)) {
            const found = await message.guild.members
                .search({ query: searchTerm.slice(0, 100), limit: 10 })
                .catch(() => null);
            if (found?.size) memberByName = findBestMemberMatch(found, searchTerm);
        }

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
        const activity = await getUserLastSeen(user.id);
        const channelIndex = buildChannelNameIndex(message.guild);
        const lastVoiceInfo = formatLastChannelInfo(channelIndex, activity.lastVoiceChannel, activity.lastVoiceTime);
        const lastMessageInfo = formatLastChannelInfo(channelIndex, activity.lastMessageChannel, activity.lastMessageTime);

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
        const memberCacheResult = await loadGuildMemberCache(message.guild);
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
        const memberActivities = await loadActivitiesForMembers(memberEntries);

        let currentPage = 0;
        const itemsPerPage = 10;
        const totalPages = Math.ceil(memberActivities.length / itemsPerPage);

        const generateEmbed = (page) => {
            const start = page * itemsPerPage;
            const end = Math.min(start + itemsPerPage, memberActivities.length);
            const pageMembers = memberActivities.slice(start, end);
            const channelIndex = buildChannelNameIndex(message.guild);

            const embed = colorManager.createEmbed()
                .setTitle(`**Rooms : Admin Roles**`)
                .setDescription(`** All members :** ${memberActivities.length}${memberFetchError ? '\n\n⚠️ تعذر تحميل قائمة أعضاء السيرفر كاملة؛ يلزم تفعيل Server Members Intent حتى تظهر كل الرولات.' : ''}`)
                .setFooter({ text: `By Ahmed. | صفحة ${page + 1} من ${totalPages}`, iconURL: message.guild.iconURL({ dynamic: true }) })
                .setTimestamp();

            pageMembers.forEach((data, index) => {
                const globalRank = start + index + 1;
                const member = data.member;
                const activity = data.activity;

                const lastVoiceInfo = formatLastChannelInfo(channelIndex, activity.lastVoiceChannel, activity.lastVoiceTime);
                const lastMessageInfo = formatLastChannelInfo(channelIndex, activity.lastMessageChannel, activity.lastMessageTime);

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

        // زر التذكير مشترك؛ بقية أزرار التصفح والمنشن تظل لصاحب الأمر فقط.
        const filter = i => i.user.id === message.author.id || i.customId === 'rooms_notify';
        const collector = sentMessage.createMessageComponentCollector({ filter, time: 5 * 60 * 60 * 1000 });

        collector.on('collect', async interaction => {
            // إبقاء اللوحة صالحة طوال الانتظار، مع تجديد المهلة عند كل ضغطة.
            collector.resetTimer({ time: 5 * 60 * 60 * 1000 });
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
                    if (interaction.replied || interaction.deferred) return;

                    const reminderCooldown = getReminderCooldown(message.guild.id);
                    if (reminderCooldown.active) {
                        await interaction.reply({
                            embeds: [createReminderCooldownEmbed(message.guild, reminderCooldown.remainingMs)],
                            ephemeral: true
                        }).catch(() => {});
                        return;
                    }

                    const currentAllowConfig = allowStore.loadAllowConfig().rooms;
                    let clickingMember = interaction.member?.roles?.cache ? interaction.member : null;
                    if (!clickingMember) {
                        clickingMember = await message.guild.members.fetch(interaction.user.id).catch(() => null);
                    }
                    const canUseRooms = Boolean(
                        clickingMember?.permissions?.has?.('Administrator')
                        || currentAllowConfig.users.includes(interaction.user.id)
                        || clickingMember?.roles?.cache?.some(role => currentAllowConfig.roles.includes(role.id))
                    );
                    if (!canUseRooms) {
                        await interaction.reply({ content: '❌ ليس لديك صلاحية استخدام زر التذكير.', ephemeral: true }).catch(() => {});
                        return;
                    }

                    try {
                        // أبقِ الزر فعالًا ليعرض الكولداون لأي شخص آخر يضغطه.
                        await interaction.deferUpdate();
                        await sendNotifications({
                            interaction,
                            guild: message.guild,
                            roleName: 'Admins',
                            members: memberActivities.map(data => data.member)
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
        const memberCacheResult = await loadGuildMemberCache(message.guild);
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
        const memberActivities = await loadActivitiesForMembers(memberEntries);

        let currentPage = 0;
        const itemsPerPage = 10;
        const totalPages = Math.ceil(memberActivities.length / itemsPerPage);

        const generateEmbed = (page) => {
            const start = page * itemsPerPage;
            const end = Math.min(start + itemsPerPage, memberActivities.length);
            const pageMembers = memberActivities.slice(start, end);
            const channelIndex = buildChannelNameIndex(message.guild);

            const embed = colorManager.createEmbed()
                .setTitle(`**Rooms : ${role.name}**`)
                .setDescription(`** All members :** ${memberActivities.length}${memberFetchError ? '\n\n⚠️ تعذر تحميل قائمة السيرفر كاملة؛ المعروض هو الأعضاء المتاحون في الكاش.' : ''}`)
                .setFooter({ text: `By Ahmed. | صفحة ${page + 1} من ${totalPages}`, iconURL: message.guild.iconURL({ dynamic: true }) })
                .setTimestamp();

            pageMembers.forEach((data, index) => {
                const globalRank = start + index + 1;
                const member = data.member;
                const activity = data.activity;

                const lastVoiceInfo = formatLastChannelInfo(channelIndex, activity.lastVoiceChannel, activity.lastVoiceTime);
                const lastMessageInfo = formatLastChannelInfo(channelIndex, activity.lastMessageChannel, activity.lastMessageTime);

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

        // زر التذكير مشترك؛ بقية أزرار التصفح والمنشن تظل لصاحب الأمر فقط.
        const filter = i => i.user.id === message.author.id || i.customId === 'rooms_notify';
        const collector = sentMessage.createMessageComponentCollector({ filter, time: 5 * 60 * 60 * 1000 });

        collector.on('collect', async interaction => {
            // إبقاء اللوحة صالحة طوال الانتظار، مع تجديد المهلة عند كل ضغطة.
            collector.resetTimer({ time: 5 * 60 * 60 * 1000 });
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
                    console.log(`🔔 بدء معالجة زر التنبيه - حالة: replied=${interaction.replied}, deferred=${interaction.deferred}`);

                    if (interaction.replied || interaction.deferred) {
                        console.log('⚠️ تم تجاهل ضغطة زر تنبيه - التفاعل معالج مسبقاً');
                        return;
                    }

                    const reminderCooldown = getReminderCooldown(message.guild.id);
                    if (reminderCooldown.active) {
                        await interaction.reply({
                            embeds: [createReminderCooldownEmbed(message.guild, reminderCooldown.remainingMs)],
                            ephemeral: true
                        }).catch(() => {});
                        return;
                    }

                    const currentAllowConfig = allowStore.loadAllowConfig().rooms;
                    let clickingMember = interaction.member?.roles?.cache ? interaction.member : null;
                    if (!clickingMember) {
                        clickingMember = await message.guild.members.fetch(interaction.user.id).catch(() => null);
                    }
                    const canUseRooms = Boolean(
                        clickingMember?.permissions?.has?.('Administrator')
                        || currentAllowConfig.users.includes(interaction.user.id)
                        || clickingMember?.roles?.cache?.some(role => currentAllowConfig.roles.includes(role.id))
                    );
                    if (!canUseRooms) {
                        await interaction.reply({ content: '❌ ليس لديك صلاحية استخدام زر التذكير.', ephemeral: true }).catch(() => {});
                        return;
                    }

                    try {
                        // أبقِ الزر فعالًا ليعرض الكولداون لأي شخص آخر يضغطه.
                        await interaction.deferUpdate();
                        await sendNotifications({
                            interaction,
                            guild: message.guild,
                            roleName: role.name,
                            members: memberActivities.map(data => data.member)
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
                        console.log('🔓 انتهت معالجة ضغطة زر التذكير');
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

const fs = require('fs');
const { getGuildBannerHexFast } = require('../utils/guildBannerColor');
const { colorToNumber } = require('../utils/structuredContainer');
const { getDataFilePath } = require('../utils/storagePaths');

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
    dbManager = dbManager || require('../utils/database').getDatabase();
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

            // Steady per-operation pacing; discord.js still applies route/global rate limits itself.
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
        } else await interaction.followUp({ content: finalMessage, ephemeral: true });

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
        } else await interaction.followUp({ content: failureMessage, ephemeral: true }).catch(() => {});
        return { successCount, failedCount, skippedCount, rateLimitedCount, error };
    } finally {
        activeNotificationGuilds.delete(guildId);
    }
}


module.exports = {
    name,
    execute
};