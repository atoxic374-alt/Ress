const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const colorManager = require('../utils/colorManager.js');
const { logEvent } = require('../utils/logs_system.js');
const { loadOwners, saveOwners, normalizeIds, isOwnerMember } = require('../utils/ownersStore');

const name = 'owners';

function getStoredOwners() {
    return loadOwners();
}

function persistOwners(owners) {
    try {
        const saved = saveOwners(owners);
        global.BOT_OWNERS = [...saved.users];
        global.BOT_OWNER_ROLES = [...saved.roles];
        if (global.updateBotOwners) global.updateBotOwners([...saved.users]);
        if (global.updateBotOwnerRoles) global.updateBotOwnerRoles([...saved.roles]);
        else if (global.reloadBotOwners) global.reloadBotOwners();
        return saved;
    } catch (error) {
        console.error('خطأ في حفظ owners.json:', error);
        return null;
    }
}

function parseOwnerTargets(message) {
    const users = [...(message.mentions?.users?.keys?.() || [])].map(String);
    const roles = [...(message.mentions?.roles?.keys?.() || [])].map(String);
    const tokens = String(message.content || '').split(/\s+/).filter(Boolean);
    for (const token of tokens) {
        const userMention = token.match(/^<@!?(\d{16,20})>$/);
        const roleMention = token.match(/^<@&(\d{16,20})>$/);
        if (userMention) users.push(userMention[1]);
        else if (roleMention) roles.push(roleMention[1]);
        else if (/^\d{16,20}$/.test(token)) users.push(token);
    }
    return { users: normalizeIds(users), roles: normalizeIds(roles) };
}

function getOwnerEntries(owners = getStoredOwners()) {
    return [
        ...(owners.users || []).map(id => ({ type: 'user', id: String(id) })),
        ...(owners.roles || []).map(id => ({ type: 'role', id: String(id) }))
    ];
}

function ownerMention(entry) {
    return entry?.type === 'role' ? `<@&${entry.id}>` : `<@${entry.id}>`;
}

// Helper function to check if a user is blocked
function isUserBlocked(userId) {
    // This is a placeholder. In a real scenario, you would load blocked users from a file or database.
    // For now, we'll assume no users are blocked.
    // Example: return blockedUserIds.includes(userId);
    return false;
}

async function execute(message, args, { client, scheduleSave, BOT_OWNERS, BOT_OWNER_ROLES = [] }) {
    // فحص البلوك أولاً
    if (isUserBlocked(message.author.id)) {
        const blockedEmbed = colorManager.createEmbed()
            .setDescription('**🚫 أنت محظور من استخدام أوامر البوت**\n**للاستفسار، تواصل مع إدارة السيرفر**')
            .setThumbnail(client.user.displayAvatarURL({ format: 'png', size: 128 }));

        await message.channel.send({ embeds: [blockedEmbed] });
        return;
    }

    // إعادة تحميل المالكين من الملف للتأكد من أحدث البيانات
    if (global.reloadBotOwners) {
        global.reloadBotOwners();
    }
    const liveOwnerUsers = Array.isArray(global.BOT_OWNERS) ? global.BOT_OWNERS : BOT_OWNERS;
    const liveOwnerRoles = Array.isArray(global.BOT_OWNER_ROLES) ? global.BOT_OWNER_ROLES : BOT_OWNER_ROLES;

    // معالجات قوية للسيرفرات الكبيرة
    const MAX_CONCURRENT_OPERATIONS = 10;
    const activeOperations = new Set();
    const rateLimitMap = new Map();

    // Only current bot owners can manage other owners
    if (!isOwnerMember(message.member || message.author, { users: liveOwnerUsers, roles: liveOwnerRoles })) {
        console.log(`❌ المستخدم ${message.author.id} ليس مالك. المالكين الحاليين:`, liveOwnerUsers);
        await message.react('❌');
        return;
    }

    const storedOwners = getStoredOwners();
    const ownerEntries = [
        ...storedOwners.users.map(id => `<@${id}>`),
        ...storedOwners.roles.map(id => `<@&${id}>`)
    ];
    const botAvatarURL = client.user.displayAvatarURL({ dynamic: true });
    const embedColor = colorManager.getColor(botAvatarURL);

    // Create main menu embed
    const embed = new EmbedBuilder()
        .setTitle('Owners sys')
        .setDescription(`**The owners :**\n${ownerEntries.length > 0 ? ownerEntries.join('\n') : 'No owners'}`)
        .setColor(embedColor)
        .setThumbnail('https://cdn.discordapp.com/attachments/1373799493111386243/1400390916564582400/318aaf0d30ab2b543f644fd161a185d9-removebg-preview.png?ex=688d1fec&is=688bce6c&hm=aec603b47db79f12933573867075bfcdc1bbd8d40471cc2ded2bade36ef3a372&')
        .setFooter({ text: 'Choose' });

    // Create buttons
    const addButton = new ButtonBuilder()
        .setCustomId('owners_add')
        .setLabel('Add owner')
        .setStyle(ButtonStyle.Success)
        .setEmoji('<:emoji_87:1442988617294413864>');

    const removeButton = new ButtonBuilder()
        .setCustomId('owners_remove')
        .setLabel('Delete owner')
        .setStyle(ButtonStyle.Danger)
        .setEmoji('<:emoji_88:1442988669836202086>');

    const listButton = new ButtonBuilder()
        .setCustomId('owners_list')
        .setLabel('list')
        .setStyle(ButtonStyle.Secondary)
        .setEmoji('<:emoji_88:1442988704481280123>');

    const row = new ActionRowBuilder().addComponents(addButton, removeButton, listButton);

    const sentMessage = await message.channel.send({ embeds: [embed], components: [row] });

    // Create collector for buttons
    const filter = i => i.user.id === message.author.id && i.message.id === sentMessage.id;
    const collector = message.channel.createMessageComponentCollector({ filter, time: 300000 });

    collector.on('collect', async interaction => {
        // معالجات قوية للتفاعلات
        const operationId = `owners_${interaction.user.id}_${Date.now()}`;

        try {
            // التحقق من صلاحية التفاعل
            if (!interaction || !interaction.isRepliable()) {
                console.log('تفاعل غير صالح في owners');
                return;
            }

            // منع التفاعلات المتكررة
            if (interaction.replied || interaction.deferred) {
                console.log('تم تجاهل تفاعل متكرر في owners');
                return;
            }

            // فحص عمر التفاعل
            const now = Date.now();
            const interactionAge = now - interaction.createdTimestamp;

            if (interactionAge > 14 * 60 * 1000) {
                console.log('تم تجاهل تفاعل منتهي الصلاحية في owners');
                return;
            }

            if (interaction.customId === 'owners_add') {
                const addEmbed = new EmbedBuilder()
                    .setDescription('**يرجى ارسال المنشن او الايدي**')
                    .setColor(embedColor)
                    .setThumbnail('https://cdn.discordapp.com/attachments/1373799493111386243/1400645490118234132/download__8_-removebg-preview.png?ex=688d6443&is=688c12c3&hm=217945651e6a5f649ede7719b4572da60d009a8aa461a507b72e2f82ea59a4cd&');

                await interaction.reply({ embeds: [addEmbed], ephemeral: true });

                // Create message collector
                const messageFilter = m => m.author.id === interaction.user.id;
                const messageCollector = interaction.channel.createMessageCollector({ 
                    filter: messageFilter, 
                    time: 60000, 
                    max: 1 
                });

                messageCollector.on('collect', async (msg) => {
                    try {
                        await msg.delete().catch(() => {});

                        const targets = parseOwnerTargets(msg);
                        if (!targets.users.length && !targets.roles.length) {
                            const errorEmbed = new EmbedBuilder()
                                .setDescription('**أرسل منشن مستخدم أو منشن رول، ويمكنك إرسال أكثر من واحد في نفس الرسالة.**')
                                .setColor(embedColor)
                                .setThumbnail('https://cdn.discordapp.com/attachments/1373799493111386243/1400390144795738175/download__2_-removebg-preview.png?ex=688d1f34&is=688bcdb4&hm=40da8d91a92062c95eb9d48f307697ec0010860aca64dd3f8c3c045f3c2aa13a&');

                            return interaction.followUp({ embeds: [errorEmbed], ephemeral: true });
                        }

                        const currentOwners = getStoredOwners();
                        const newUsers = targets.users.filter(id => !currentOwners.users.includes(id));
                        const newRoles = targets.roles.filter(id => !currentOwners.roles.includes(id));
                        if (!newUsers.length && !newRoles.length) {
                            const alreadyEmbed = new EmbedBuilder()
                                .setDescription('**ذا اونر اصلا**')
                                .setColor(embedColor)
                                .setThumbnail('https://cdn.discordapp.com/attachments/1373799493111386243/1400390888416608286/download__3_-removebg-preview.png?ex=688d1fe5&is=688bce65&hm=55055a587668561ce27baf0665663f801e14662d4bf849351564a563b1e53b41&');

                            return interaction.followUp({ embeds: [alreadyEmbed], ephemeral: true });
                        }

                        try {
                            const users = [];
                            for (const userId of newUsers) {
                                const user = await client.users.fetch(userId);
                                users.push({ id: userId, name: user.username });
                            }
                            const roles = [];
                            for (const roleId of newRoles) {
                                const role = await message.guild.roles.fetch(roleId).catch(() => null);
                                if (!role) throw new Error(`الرول غير موجود: ${roleId}`);
                                roles.push({ id: roleId, name: role.name });
                            }
                            const savedOwners = persistOwners({
                                users: [...currentOwners.users, ...newUsers],
                                roles: [...currentOwners.roles, ...newRoles]
                            });
                            if (!savedOwners) throw new Error('فشل في حفظ owners.json');

                            scheduleSave();

                            // Log the event
                            logEvent(client, message.guild, {
                                type: 'ADMIN_ACTIONS',
                                title: 'Bot Owner Added',
                                description: `A new bot owner has been added`,
                                user: message.author,
                                fields: [
                                    { name: 'Added Owners', value: [...users.map(user => `<@${user.id}> (${user.name})`), ...roles.map(role => `<@&${role.id}> (${role.name})`)].join('\n'), inline: true }
                                ]
                            });

                            const successEmbed = new EmbedBuilder()
                                .setDescription(`**✅ تمت إضافة ${users.length + roles.length} أونر بنجاح**\n${[...newUsers.map(id => `<@${id}>`), ...newRoles.map(id => `<@&${id}>`)].join(' ، ')}`)
                                .setColor(embedColor)
                                .setThumbnail('https://cdn.discordapp.com/attachments/1373799493111386243/1400645490118234132/download__8_-removebg-preview.png?ex=688d6443&is=688c12c3&hm=217945651e6a5f649ede7719b4572da60d009a8aa461a507b72e2f82ea59a4cd&');

                            await interaction.followUp({ embeds: [successEmbed], ephemeral: true });

                            // Update main menu
                            const newEmbed = new EmbedBuilder()
                                .setTitle('owners sys')
                                .setDescription(`** owners :**\n${[...savedOwners.users.map(id => `<@${id}>`), ...savedOwners.roles.map(id => `<@&${id}>`)].join('\n') || 'No owners'}`)
                                .setColor(embedColor)
                                .setThumbnail('https://cdn.discordapp.com/attachments/1373799493111386243/1400390916564582400/318aaf0d30ab2b543f644fd161a185d9-removebg-preview.png?ex=688d1fec&is=688bce6c&hm=aec603b47db79f12933573867075bfcdc1bbd8d40471cc2ded2bade36ef3a372&')
                                .setFooter({ text: 'Choose' });

                            await sentMessage.edit({ embeds: [newEmbed], components: [row] });

                        } catch (error) {
                            const notFoundEmbed = new EmbedBuilder()
                                .setDescription('**لم يتم العثور على هذا الشخص!**')
                                .setColor(embedColor)
                                .setThumbnail('https://cdn.discordapp.com/attachments/1373799493111386243/1400390888416608286/download__3_-removebg-preview.png?ex=688d1fe5&is=688bce65&hm=55055a587668561ce27baf0665663f801e14662d4bf849351564a563b1e53b41&');

                            await interaction.followUp({ embeds: [notFoundEmbed], ephemeral: true });
                        }
                    } catch (error) {
                        console.error('Error processing owner addition:', error);
                        await interaction.followUp({ content: '**حدث خطأ أثناء إضافة الاونر.**', ephemeral: true });
                    }
                });

                messageCollector.on('end', (collected) => {
                    if (collected.size === 0) {
                        interaction.followUp({ content: '**انتهت مهلة الانتظار.**', ephemeral: true }).catch(() => {});
                    }
                });

            } else if (interaction.customId === 'owners_remove') {
                const currentOwners = getStoredOwners();
                const ownerEntries = getOwnerEntries(currentOwners);
                if (ownerEntries.length <= 1) {
                    const errorEmbed = new EmbedBuilder()
                        .setDescription('**لازم واحد عالاقل اونر**')
                        .setColor(embedColor)
                        .setThumbnail('https://cdn.discordapp.com/attachments/1373799493111386243/1400390888416608286/download__3_-removebg-preview.png?ex=688d1fe5&is=688bce65&hm=55055a587668561ce27baf0665663f801e14662d4bf849351564a563b1e53b41&');

                    return interaction.reply({ embeds: [errorEmbed], ephemeral: true });
                }

                let ownersList = '**اختر رقم المالك الذي تريد حذفه:**\n\n';
                for (let i = 0; i < ownerEntries.length; i++) {
                    const entry = ownerEntries[i];
                    if (entry.type === 'role') {
                        const role = await message.guild.roles.fetch(entry.id).catch(() => null);
                        ownersList += `${i + 1}. ${role ? `رول: ${role.name}` : 'رول غير موجود'} (${ownerMention(entry)})\n`;
                    } else {
                        try {
                            const user = await client.users.fetch(entry.id);
                            ownersList += `${i + 1}. ${user.username} (${ownerMention(entry)})\n`;
                        } catch (error) {
                            ownersList += `${i + 1}. مستخدم غير موجود (${ownerMention(entry)})\n`;
                        }
                    }
                }
                ownersList += '\n**send number :**';

                const removeEmbed = new EmbedBuilder()
                    .setDescription(ownersList)
                    .setColor(embedColor)
                    .setThumbnail('https://cdn.discordapp.com/attachments/1373799493111386243/1400661744682139690/download__1_-removebg-preview.png?ex=688d7366&is=688c21e6&hm=5635fe92ec3d4896d9ca065b9bb8ee11a5923b9e5d75fe94b753046e7e8b24eb&');

                await interaction.reply({ embeds: [removeEmbed], ephemeral: true });

                // Create message collector for numbers
                const messageFilter = m => m.author.id === interaction.user.id;
                const messageCollector = interaction.channel.createMessageCollector({ 
                    filter: messageFilter, 
                    time: 60000, 
                    max: 1 
                });

                messageCollector.on('collect', async (msg) => {
                    try {
                        await msg.delete().catch(() => {});

                        const num = parseInt(msg.content.trim());
                        if (isNaN(num) || num < 1 || num > ownerEntries.length) {
                            const errorEmbed = new EmbedBuilder()
                                .setDescription('**رقم غير صحيح !**')
                                .setColor(embedColor)
                                .setThumbnail('https://cdn.discordapp.com/attachments/1373799493111386243/1400390888416608286/download__3_-removebg-preview.png?ex=688d1fe5&is=688bce65&hm=55055a587668561ce27baf0665663f801e14662d4bf849351564a563b1e53b41&');

                            return interaction.followUp({ embeds: [errorEmbed], ephemeral: true });
                        }

                        const removedEntry = ownerEntries[num - 1];

                        // Prevent removing self if it's the last owner
                        if (ownerEntries.length <= 1) {
                            const errorEmbed = new EmbedBuilder()
                                .setDescription('**لا يمكنك ازاله اخر اونر**')
                                .setColor(embedColor)
                                .setThumbnail('https://cdn.discordapp.com/attachments/1373799493111386243/1400390888416608286/download__3_-removebg-preview.png?ex=688d1fe5&is=688bce65&hm=55055a587668561ce27baf0665663f801e14662d4bf849351564a563b1e53b41&');

                            return interaction.followUp({ embeds: [errorEmbed], ephemeral: true });
                        }

                        const nextOwners = {
                            users: currentOwners.users.filter(id => !(removedEntry.type === 'user' && String(id) === removedEntry.id)),
                            roles: currentOwners.roles.filter(id => !(removedEntry.type === 'role' && String(id) === removedEntry.id))
                        };
                        const savedOwners = persistOwners(nextOwners);
                        if (!savedOwners) throw new Error('فشل في حفظ owners.json');
                        BOT_OWNERS.splice(0, BOT_OWNERS.length, ...savedOwners.users);
                        console.log(`✅ تم حذف ${ownerMention(removedEntry)} من الأونرات.`);
                        scheduleSave();
                        logEvent(client, message.guild, {
                            type: 'ADMIN_ACTIONS',
                            title: 'Bot Owner Removed',
                            description: 'A bot owner user or role has been removed',
                            user: message.author,
                            fields: [{ name: 'Removed Owner', value: ownerMention(removedEntry), inline: true }]
                        });
                        const successEmbed = new EmbedBuilder()
                            .setDescription(`**✅ تم حذف ${ownerMention(removedEntry)} من الأونرات**`)
                            .setColor(embedColor)
                            .setThumbnail('https://cdn.discordapp.com/attachments/1370645486272057364/download__7_-removebg-preview.png');
                        await interaction.followUp({ embeds: [successEmbed], ephemeral: true });

                        // Update main menu
                        const newEmbed = new EmbedBuilder()
                            .setTitle('Owners sys')
                            .setDescription(`**Owners :**\n${getOwnerEntries(getStoredOwners()).map((entry, i) => `${i + 1}. ${ownerMention(entry)}`).join('\n') || 'no owners'}`)
                            .setColor(embedColor)
                            .setThumbnail('https://cdn.discordapp.com/attachments/1373799493111386243/1400390916564582400/318aaf0d30ab2b543f644fd161a185d9-removebg-preview.png?ex=688d1fec&is=688bce6c&hm=aec603b47db79f12933573867075bfcdc1bbd8d40471cc2ded2bade36ef3a372&')
                            .setFooter({ text: 'Choose' });

                        await sentMessage.edit({ embeds: [newEmbed], components: [row] });
                    } catch (error) {
                        console.error('Error processing owner removal:', error);
                        await interaction.followUp({ content: '**حدث خطأ أثناء معالجة المالكين.**', ephemeral: true });
                    }
                });

                messageCollector.on('end', (collected) => {
                    if (collected.size === 0) {
                        interaction.followUp({ content: '**انتهت مهلة الانتظار.**', ephemeral: true }).catch(() => {});
                    }
                });

            } else if (interaction.customId === 'owners_list') {
                const listedOwners = getOwnerEntries(getStoredOwners());
                if (listedOwners.length === 0) {
                    const noOwnersEmbed = new EmbedBuilder()
                        .setDescription('**no owners yet**')
                        .setColor(embedColor)
                        .setThumbnail('https://cdn.discordapp.com/attachments/1373799493111386243/1400390144795738175/download__2_-removebg-preview.png?ex=688d1f34&is=688bcdb4&hm=40da8d91a92062c95eb9d48f307697ec0010860aca64dd3f8c3c045f3c2aa13a&');

                    return interaction.reply({ embeds: [noOwnersEmbed], ephemeral: true });
                }

                let ownersList = '**list :**\n\n';
                for (let i = 0; i < listedOwners.length; i++) {
                    const entry = listedOwners[i];
                    if (entry.type === 'role') {
                        const role = await message.guild.roles.fetch(entry.id).catch(() => null);
                        ownersList += `${i + 1}. **${role?.name || 'رول غير موجود'}** - ${ownerMention(entry)}\n`;
                    } else {
                        try {
                            const user = await client.users.fetch(entry.id);
                            ownersList += `${i + 1}. **${user.username}** - ${ownerMention(entry)}\n`;
                        } catch (error) {
                            ownersList += `${i + 1}. **مستخدم غير موجود** - ${ownerMention(entry)}\n`;
                        }
                    }
                }

                const listEmbed = new EmbedBuilder()
                    .setTitle('**Owners List**')
                    .setDescription(ownersList)
                    .setColor(embedColor)
                    .setThumbnail('https://cdn.discordapp.com/attachments/1373799493111386243/1400661717582745640/images__3_-removebg-preview.png?ex=688d7360&is=688c21e0&hm=c1e7b01d1b7a5420184eb4049f72e6f92ee05dbb70cd68f06ecbc0592dacb446&')
                    .setTimestamp()
                    .setFooter({ text: `All owners: ${listedOwners.length}` });

                await interaction.reply({ embeds: [listEmbed], ephemeral: true });
            }

        } catch (error) {
            console.error('Error in owners collector:', error);
            try {
                if (interaction.replied || interaction.deferred) {
                    await interaction.followUp({ content: '**حدث خطأ أثناء معالجة الطلب.**', ephemeral: true });
                } else {
                    await interaction.reply({ content: '**حدث خطأ أثناء معالجة الطلب.**', ephemeral: true });
                }
            } catch (replyError) {
                console.error('Failed to send error reply:', replyError);
            }
        }
    });

    collector.on('end', () => {
        const disabledRow = new ActionRowBuilder().addComponents(
            addButton.setDisabled(true),
            removeButton.setDisabled(true),
            listButton.setDisabled(true)
        );
        sentMessage.edit({ components: [disabledRow] }).catch((err) => {
            if (err?.code === 10003 || err?.code === 10008 || err?.code === 'ChannelNotCached') return;
            console.error('owners panel end edit failed:', err);
        });
    });
}

module.exports = { name, execute, parseOwnerTargets };
