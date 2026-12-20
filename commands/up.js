const { 
    ActionRowBuilder, 
    StringSelectMenuBuilder, 
    MessageFlags,
    ComponentType,
    ButtonBuilder,
    ButtonStyle
} = require('discord.js');
const colorManager = require('../utils/colorManager');
const promoteManager = require('../utils/promoteManager');
const { getAvailableQuickRoles, getQuickPromotionTypes, resolveQuickPromotion, isQuickDemotionBlocked } = require('../utils/quickPromotionResolver');
const { getRealUserStats } = require('../utils/userStatsCollector');
const { quickPromotionLogPayload } = require('../utils/promoteLogContainer');
const fs = require('fs');
const path = require('path');

// ذاكرة مؤقتة للرولات الإدارية لتقليل عمليات البحث المتكررة
let cachedAdminRoles = null;
let lastCacheUpdate = 0;

// تتبع العمليات النشطة لتجنب التداخل
const activeOperations = new Set(); // تتبع المسؤولين النشطين
const lockedMembers = new Set();    // تتبع الأعضاء الجاري ترقيتهم/تنزيلهم لمنع التداخل
const recentPromotions = new Map();

// دالة تحويل الملي ثانية إلى تنسيق مقروء
function formatTime(ms) {
    if (!ms || ms <= 0) return '0m';
    const totalMinutes = Math.floor(ms / 60000);
    const days = Math.floor(totalMinutes / (24 * 60));
    const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
    const minutes = totalMinutes % 60;

    const parts = [];
    if (days > 0) parts.push(`${days}d`);
    if (hours > 0) parts.push(`${hours}h`);
    if (minutes > 0) parts.push(`${minutes}m`);
    return parts.length > 0 ? parts.join(' , ') : '0m';
}

async function getSortedAdminRoles(guild) {
    const now = Date.now();
    if (!cachedAdminRoles || (now - lastCacheUpdate) > 600000) {
        const adminRolesList = promoteManager.getAdminRoles();
        cachedAdminRoles = adminRolesList
            .map(id => guild.roles.cache.get(id))
            .filter(r => r)
            .sort((a, b) => a.position - b.position);
        lastCacheUpdate = now;
    }
    return cachedAdminRoles;
}

module.exports = {
    name: 'ترقيه',
    description: 'Shortcut for promotion/demotion (ترقية/تنزيل سريع)',
    async execute(message, args, context) {
        const { client, BOT_OWNERS } = context;

        if (activeOperations.has(message.author.id)) {
            return message.reply({ content: '**⚠️ لديك عملية قيد التنفيذ حالياً ، يرجى الانتظار .**', flags: MessageFlags.Ephemeral });
        }

        const isOwner = BOT_OWNERS.includes(message.author.id) || message.guild.ownerId === message.author.id;
        let hasPermission = await promoteManager.hasPermission({ 
            user: message.author, 
            member: message.member 
        }, BOT_OWNERS);

        // مالك السيرفر يُعامل كمالك للنظام في أمر الترقية/التنزيل.
        if (isOwner) hasPermission = true;

        if (!hasPermission) {
            const settings = promoteManager.getSettings();
            const permissionType = settings.allowedUsers?.type;

            if (permissionType === 'owners') {
                hasPermission = BOT_OWNERS.includes(message.author.id);
            } else if (permissionType === 'roles') {
                hasPermission = message.member.roles.cache.some(role => settings.allowedUsers.targets.includes(role.id));
            } else if (permissionType === 'responsibility') {
                const responsibilitiesPath = path.join(__dirname, '..', 'data', 'responsibilities.json');
                const responsibilities = fs.existsSync(responsibilitiesPath)
                    ? JSON.parse(fs.readFileSync(responsibilitiesPath, 'utf8'))
                    : {};
                hasPermission = settings.allowedUsers.targets.some((respName) => {
                    const respData = responsibilities[respName];
                    return respData?.responsibles?.includes(message.author.id);
                });
            }
        }

        if (!hasPermission) {
            return message.reply({ content: '**❌ ليس لديك صلاحية لاستخدام هذا الأمر .**', flags: MessageFlags.Ephemeral });
        }

        const requestedMembers = new Map();
        for (const [memberId, member] of message.mentions.members) {
            requestedMembers.set(memberId, member);
        }
        const explicitTargetIds = (Array.isArray(args) ? args : []).flatMap(argument => {
            const match = String(argument).trim().match(/^(?:<@!?(\d{17,20})>|(\d{17,20}))$/);
            const id = match?.[1] || match?.[2];
            return id ? [id] : [];
        });
        for (const memberId of explicitTargetIds) {
            if (requestedMembers.has(memberId)) continue;
            let member = message.guild.members.cache.get(memberId) || null;
            if (!member) member = await message.guild.members.fetch(memberId).catch(() => null);
            if (member) requestedMembers.set(memberId, member);
        }
        const targets = [...requestedMembers.values()].filter(member => !member.user.bot);
        if (targets.length === 0) return message.reply('**❌ يرجى منشن إداري أو إدخال ID صحيح لعضو واحد على الأقل .**');

        // التحقق من تداخل العمليات على الأعضاء المستهدفين
        const lockedTargets = targets.filter(m => lockedMembers.has(m.id));
        if (lockedTargets.length > 0) {
            return message.reply(`**⚠️ الأعضاء التاليين قيد المعالجة حالياً في عملية أخرى: ${lockedTargets.map(m => m.toString()).join(' , ')}**`);
        }

        const adminRolesListIds = promoteManager.getAdminRoles();
        const nonAdmins = targets.filter(m => !m.roles.cache.some(r => adminRolesListIds.includes(r.id)));
        if (nonAdmins.length > 0) return message.reply(`**❌ الأعضاء التاليين ليسوا إداريين : ${nonAdmins.map(m => m.toString()).join(' , ')}**`);

        const botMember = await message.guild.members.fetch(client.user.id);
        if (!botMember.permissions.has('ManageRoles')) {
            return message.reply('**❌ البوت لا يملك صلاحية إدارة الرتب في هذا السيرفر .**');
        }

        const embed = colorManager.createEmbed()
            .setTitle('نظام الترقية والتنزيل السريع')
            .setDescription(`** سيتم التعامل مع ${targets.length} إداري . راجع إحصائياتهم سريعا :**`)
            .setThumbnail(client.user.displayAvatarURL())
            .setTimestamp();

                for (const target of targets) {
            try {
                const s = await getRealUserStats(target.id);
                const voiceTimeFormatted = formatTime(s.voiceTime || 0);
                const statsText = `رسائل : **${s.messages || 0}** | صوتي : **${voiceTimeFormatted}** | نشاط : **${s.activeDays || 0} يوم**`;
                embed.addFields({ name: `إداري : ${target.displayName}`, value: statsText });
            } catch (e) {
                embed.addFields({ name: `إداري : ${target.displayName}`, value: 'بيانات غير متاحة حالياً' });
            }
        }

        // الخطوة 1: اختيار نوع العملية (ترقية أو تنزيل)
        const mainRow = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('action_up').setLabel('ترقية').setStyle(ButtonStyle.Success).setEmoji('🔼'),
            new ButtonBuilder().setCustomId('action_down').setLabel('تنزيل').setStyle(ButtonStyle.Danger).setEmoji('🔽')
        );

        const reply = await message.reply({ embeds: [embed], components: [mainRow] });
        activeOperations.add(message.author.id);

        const collector = reply.createMessageComponentCollector({ 
            filter: i => i.user.id === message.author.id, 
            time: 60000 
        });

        let selectedAction = null; // 'up' or 'down'
        let selectedType = null;   // 'rank', 'visual', or 'both'
        let selectedLevels = 0;

        collector.on('collect', async (interaction) => {
            if (interaction.customId === 'action_up' || interaction.customId === 'action_down') {
                selectedAction = interaction.customId === 'action_up' ? 'up' : 'down';
                
                const typeEmbed = colorManager.createEmbed()
                    .setTitle(selectedAction === 'up' ? 'تحديد نوع الترقية' : 'تحديد نوع التنزيل')
                    .setDescription(`**لقد اخترت عملية: ___${selectedAction === 'up' ? 'ترقية' : 'تنزيل'}___\nالآن اختر نوع الرتب المطلوب التعامل معها:**`);

                const typeMenu = new StringSelectMenuBuilder()
                    .setCustomId('select_type')
                    .setPlaceholder('اختر النوع...')
                    .addOptions([
                        { label: 'رتب الحرف (Rank)', value: 'rank', description: 'التعامل مع رولات (A , B , C ...)' },
                        { label: 'رتب ظاهرية (Visual)', value: 'visual', description: 'التعامل مع رولات الأسماء والظواهر' },
                        { label: 'الاثنين (حرف + ظاهرية)', value: 'both', description: 'ترقية أو تنزيل النوعين كلٌ على حدة' }
                    ]);

                await interaction.update({ embeds: [typeEmbed], components: [new ActionRowBuilder().addComponents(typeMenu)] });
            }

            else if (interaction.customId === 'select_type') {
                selectedType = interaction.values[0];
                
                const levelEmbed = colorManager.createEmbed()
                    .setTitle('تحديد عدد الترقيات')
                    .setDescription(`**العملية: ___${selectedAction === 'up' ? 'ترقية' : 'تنزيل'} (${selectedType === 'rank' ? 'حرف' : selectedType === 'visual' ? 'ظواهر' : 'حرف + ظواهر'})___\nاختر عدد المستويات التي تريد تنفيذها لكل نوع :**`);

                const levelRow = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId('level_1').setLabel('1').setStyle(ButtonStyle.Primary),
                    new ButtonBuilder().setCustomId('level_2').setLabel('2').setStyle(ButtonStyle.Primary),
                    new ButtonBuilder().setCustomId('level_3').setLabel('3').setStyle(ButtonStyle.Primary),
                    new ButtonBuilder().setCustomId('level_4').setLabel('4').setStyle(ButtonStyle.Primary),
                    new ButtonBuilder().setCustomId('level_5').setLabel('5').setStyle(ButtonStyle.Primary)
                );

                await interaction.update({ embeds: [levelEmbed], components: [levelRow] });
            }

            else if (interaction.customId.startsWith('level_')) {
                selectedLevels = parseInt(interaction.customId.split('_')[1]);
                // قفل الأعضاء لمنع التداخل
                targets.forEach(m => lockedMembers.add(m.id));

                const processingEmbed = colorManager.createEmbed()
                    .setTitle('جاري تنفيذ العملية ...')
                    .setDescription(`يتم الآن معالجة **${selectedAction === 'up' ? 'ترقية' : 'تنزيل'}** **${targets.length}** إداري بمقدار **${selectedLevels}** مستوى لكل نوع محدد (${selectedType === 'both' ? 'الحرف والظاهرية بشكل مستقل' : selectedType === 'rank' ? 'الحرف' : 'الظاهرية'}).\nيرجى الانتظار ثوانٍ معدودة ...`);
                    
                await interaction.update({ embeds: [processingEmbed], components: [] });

                const promotionDetails = { rank: [], visual: [] };
                const undoData = [];
                
                const sortedAdminRoles = await getSortedAdminRoles(message.guild);

                const promoPromises = targets.map(async (target) => {
                    try {
                        const memberOutcome = [];
                        // العضو المستهدف موجود أصلًا من المنشن؛ استخدم الكاش ولا تجلب أعضاء السيرفر.
                        const member = target;
                        const initialRoles = [...member.roles.cache.values()];
                        if (isQuickDemotionBlocked(initialRoles, selectedAction)) {
                            return [`❌ **${target.displayName}**: لا يمكن تنزيل عضو يحمل رتبة **Administrator**.`];
                        }
                        const typePlan = getQuickPromotionTypes(initialRoles, adminRolesListIds, selectedType);

                        if (typePlan.types.length === 0) {
                            return [`❌ **${target.displayName}**: لا يملك رتبة حرف أو ظاهرية مسجلة.`];
                        }
                        if (selectedType === 'both' && typePlan.missingTypes.length > 0) {
                            const missingNames = typePlan.missingTypes.map(type => type === 'rank' ? 'الحرف' : 'الظاهرية').join(' و');
                            memberOutcome.push(`⚠️ **${target.displayName}**: لا يملك رتبة ${missingNames}، تم تخطي هذا النوع.`);
                        }

                        // كل نوع عملية مستقلة؛ فشل إحداها لا يمنع تنفيذ النوع الآخر.
                        for (const type of typePlan.types) {
                            const memberRoles = [...member.roles.cache.values()];
                            const typeName = type === 'rank' ? 'RANK' : 'VISUAL';
                            const availableRoles = getAvailableQuickRoles(sortedAdminRoles, type);
                            const resolution = resolveQuickPromotion({
                                memberRoles,
                                adminRoleIds: adminRolesListIds,
                                availableRoles,
                                selectedType: type,
                                selectedAction,
                                levels: selectedLevels
                            });

                            if (resolution.error === 'no-current-role') {
                                memberOutcome.push(`❌ **${target.displayName} — ${typeName}**\n> **REASON :** لا يملك رتبًا إدارية مناسبة لهذا النوع.`);
                                continue;
                            }
                            if (resolution.error === 'out-of-range') {
                                memberOutcome.push(`⚠️ **${target.displayName} — ${typeName}**\n> **STATUS :** وصل إلى الحد الأقصى/الأدنى.`);
                                continue;
                            }

                            const { currentRole, newRole, rolesToRemove } = resolution;
                            const previousRoleName = currentRole?.name || (type === 'rank' ? 'بداية مسار الحروف' : 'بداية مسار الظواهر');
                            const res = await promoteManager.createPromotion(
                                message.guild, client, target.id, newRole.id,
                                'نهائي', `Shortcut ${selectedAction.toUpperCase()} (${typeName})`,
                                message.author.id, false, true, true, null, selectedAction
                            );

                            if (!res.success) {
                                memberOutcome.push(
                                    `❌ **${target.displayName} — ${typeName}**\n` +
                                    `> **STATUS :** فشل\n` +
                                    `> **REASON :** ${res.error}`
                                );
                                continue;
                            }

                            // إزالة رتبة المصدر عند التحويل، مع المحافظة على النوع الآخر
                            // الذي يملكه العضو عند تشغيل المسارين معًا.
                            for (const oldRoleId of rolesToRemove) {
                                if (oldRoleId === newRole.id) continue;
                                if (member.roles.cache.has(oldRoleId)) {
                                    await member.roles.remove(oldRoleId, 'استبدال رتبة النوع المختار في الترقية السريعة').catch(() => {});
                                }
                            }

                            const memberMention = target?.id ? `<@${target.id}>` : target.displayName;
                            const previousRoleMention = currentRole?.id ? `<@&${currentRole.id}>` : (currentRole?.name || '—');
                            const newRoleMention = newRole?.id ? `<@&${newRole.id}>` : (newRole?.name || 'غير معروف');
                            promotionDetails[type].push(`• ${memberMention} : ${previousRoleMention} ➜ ${newRoleMention}`);
                            undoData.push({
                                memberId: target.id,
                                addedRoleId: newRole.id,
                                removedRoleIds: rolesToRemove
                            });
                            memberOutcome.push(
                                `✅ **${target.displayName} — ${typeName}**\n` +
                                `> **STATUS :** ${selectedAction === 'up' ? 'تمت ترقيته' : 'تم تنزيله'}\n` +
                                `> **FROM :** ${previousRoleName}\n` +
                                `> **TO :** ${newRole.name}`
                            );

                            try {
                                await target.send(`**✅ تم ${selectedAction === 'up' ? 'ترقيتك' : 'تنزيلك'} (${typeName}) في ${message.guild.name}\nمن الرتبة: ${previousRoleName}\nإلى الرتبة: ${newRole.name}**`).catch(() => {});
                            } catch (e) {}
                        }
                        return memberOutcome;
                    } catch (e) { 
                        return [`❌ **${target.displayName}**: حدث خطأ غير متوقع أثناء المعالجة.`];
                    } finally {
                        lockedMembers.delete(target.id); // فك القفل بعد الانتهاء
                    }
                });

                const outcome = (await Promise.all(promoPromises)).flat();
                activeOperations.delete(message.author.id);

                const settings = promoteManager.getSettings();
                const hasPromotionDetails = promotionDetails.rank.length > 0 || promotionDetails.visual.length > 0;
                if (settings.logChannel && hasPromotionDetails) {
                    const logChannel = await client.channels.fetch(settings.logChannel).catch(() => null);
                    if (logChannel) {
                        let savedLog = settings.quickLogMessageId
                            ? await logChannel.messages.fetch(settings.quickLogMessageId).catch(() => null)
                            : null;
                        const legacyHistory = !settings.quickLogHistory && savedLog && settings.quickLogChannelId === logChannel.id
                            ? savedLog.components?.flatMap(container => container.components || [])
                                .filter(component => component.type === 10 && component.content)
                                .map(component => component.content)
                                .slice(1, -1)
                                .join('\n\n')
                            : '';
                        const { historyText, pages } = quickPromotionLogPayload({
                            action: selectedAction,
                            levels: selectedLevels,
                            author: message.author,
                            details: promotionDetails,
                            guild: message.guild,
                            client,
                            previousHistory: settings.quickLogHistory || legacyHistory || ''
                        });

                        // أبقِ سجل up في الرسالة نفسها، وأضف تفاصيل العملية الجديدة إلى محتواها.
                        let lastSavedLog = null;
                        if (savedLog && settings.quickLogChannelId === logChannel.id) {
                            lastSavedLog = await savedLog.edit(pages[0]).catch(() => null);
                        } else {
                            savedLog = null;
                        }
                        const pagesToSend = lastSavedLog ? pages.slice(1) : pages;
                        for (const page of pagesToSend) {
                            lastSavedLog = await logChannel.send(page).catch(error => {
                                console.error('فشل إرسال سجل الترقية السريعة:', error);
                                return null;
                            });
                            if (!lastSavedLog) break;
                        }
                        if (lastSavedLog) {
                            await promoteManager.updateSettings({
                                ...settings,
                                quickLogMessageId: lastSavedLog.id,
                                quickLogChannelId: logChannel.id,
                                quickLogHistory: historyText
                            }).catch(() => {});
                        }
                    }
                }

                const undoId = `undo_${Date.now()}`;
                if (undoData.length > 0) {
                    recentPromotions.set(undoId, undoData);
                    setTimeout(() => recentPromotions.delete(undoId), 60000);
                }

                const successCount = outcome.filter((line) => line.startsWith('✅')).length;
                const failedCount = outcome.filter((line) => line.startsWith('❌')).length;
                const skippedCount = outcome.filter((line) => line.startsWith('⚠️')).length;

                let statusTitle = 'اكتملت معالجة الطلبات';
                let statusLine = 'تم الانتهاء من معالجة جميع الطلبات.';

                if (successCount === 0 && (failedCount > 0 || skippedCount > 0)) {
                    statusTitle = 'انتهت المعالجة بدون نجاح';
                    statusLine = 'تمت المحاولة ولكن لم تنجح أي عملية.';
                } else if (failedCount > 0 || skippedCount > 0) {
                    statusTitle = 'اكتملت المعالجة (نتيجة جزئية)';
                    statusLine = 'تمت معالجة الطلبات مع وجود بعض العمليات غير المكتملة.';
                }

                const finalResultEmbed = colorManager.createEmbed()
                    .setTitle(statusTitle)
                    .setDescription(
                        `${statusLine}\n` +
                        `**ملخص العمليات:** ✅ ${successCount} | ❌ ${failedCount} | ⚠️ ${skippedCount}\n` +
                        `**الاختيار:** ${selectedType === 'both' ? 'الحرف والظاهرية، كل نوع مستقل' : selectedType === 'rank' ? 'الحرف' : 'الظاهرية'} × ${selectedLevels} مستوى`
                    )
                    .setFooter({ text: undoData.length ? 'يمكنك التراجع عن العمليات الناجحة خلال دقيقة واحدة.' : 'انتهت المعالجة.' });

                const resultGroups = [
                    ['RANK', outcome.filter(line => line.includes('— RANK'))],
                    ['VISUAL', outcome.filter(line => line.includes('— VISUAL'))],
                    ['OTHER NOTES', outcome.filter(line => !line.includes('— RANK') && !line.includes('— VISUAL'))]
                ];
                let remainingResultChars = 4700;
                for (const [groupTitle, lines] of resultGroups) {
                    if (!lines.length || remainingResultChars <= 0) continue;
                    const fieldsForGroup = [];
                    let current = '';
                    let part = 1;
                    for (const line of lines) {
                        const remainingLines = lines.length - fieldsForGroup.reduce((sum, field) => sum + field.lineCount, 0);
                        if (fieldsForGroup.length >= 2 || remainingResultChars <= 0) break;
                        const safeLine = line.length > Math.min(900, remainingResultChars)
                            ? `${line.slice(0, Math.max(0, Math.min(900, remainingResultChars) - 1))}…`
                            : line;
                        if (current && current.length + safeLine.length + 1 > Math.min(900, remainingResultChars)) {
                            fieldsForGroup.push({ name: part === 1 ? `${groupTitle} RESULTS` : `${groupTitle} RESULTS (${part})`, value: current, lineCount: current.split('\n').length });
                            remainingResultChars -= current.length;
                            current = '';
                            part++;
                            if (fieldsForGroup.length >= 2 || remainingResultChars <= 0) break;
                        }
                        current += `${current ? '\n' : ''}${safeLine}`;
                        if (remainingLines <= 1) break;
                    }
                    if (current && fieldsForGroup.length < 2) {
                        fieldsForGroup.push({ name: part === 1 ? `${groupTitle} RESULTS` : `${groupTitle} RESULTS (${part})`, value: current, lineCount: current.split('\n').length });
                        remainingResultChars -= current.length;
                    }
                    const shownLines = fieldsForGroup.reduce((sum, field) => sum + field.lineCount, 0);
                    for (const field of fieldsForGroup) finalResultEmbed.addFields({ name: field.name, value: field.value, inline: false });
                    if (shownLines < lines.length && remainingResultChars > 100) {
                        const note = `… تمت معالجة ${lines.length - shownLines} نتيجة إضافية.`;
                        finalResultEmbed.addFields({ name: `${groupTitle} REMAINING`, value: note, inline: false });
                        remainingResultChars -= note.length;
                    }
                }

                const undoButton = new ButtonBuilder()
                    .setCustomId(undoId)
                    .setLabel('تراجع عن الكل (Undo)')
                    .setEmoji('↩️')
                    .setStyle(ButtonStyle.Danger);

                await reply.edit({ 
                    embeds: [finalResultEmbed],
                    components: undoData.length > 0 ? [new ActionRowBuilder().addComponents(undoButton)] : []
                });

                if (undoData.length > 0) {
                    const undoCollector = reply.createMessageComponentCollector({
                        filter: i => i.user.id === message.author.id && i.customId === undoId,
                        time: 60000,
                        max: 1
                    });

                    undoCollector.on('collect', async (undoInteraction) => {
                        const data = recentPromotions.get(undoId);
                        if (!data) return undoInteraction.reply({ content: '**❌ انتهت صلاحية التراجع .**', flags: MessageFlags.Ephemeral });

                        const undoPromises = data.map(async (item) => {
                            try {
                                const member = await message.guild.members.fetch(item.memberId).catch(() => null);
                                if (member) {
                                    await member.roles.remove(item.addedRoleId, 'تراجع عن عملية سريعة').catch(() => {});
                                    for (const oldId of item.removedRoleIds) {
                                        await member.roles.add(oldId, 'إعادة الرتبة بعد التراجع').catch(() => {});
                                    }
                                }
                            } catch (e) { console.error(e); }
                        });

                        await Promise.all(undoPromises);

                        const undoneEmbed = colorManager.createEmbed()
                            .setTitle('تم التراجع بالكامل')
                            .setDescription('**تم إلغاء التغييرات وإعادة الرتب السابقة لجميع الإداريين بنجاح .**')
                            .setTimestamp();
                        
                        await reply.edit({ embeds: [undoneEmbed], components: [] });
                        recentPromotions.delete(undoId);
                    });

                    undoCollector.on('end', (_, reason) => {
                        if (reason === 'time') reply.edit({ components: [] }).catch(() => {});
                    });
                }
                collector.stop();
            }
        });

        collector.on('end', (_, reason) => {
            activeOperations.delete(message.author.id);
            if (reason === 'time') {
                reply.edit({ components: [] }).catch(() => {});
            }
        });
    }
};
