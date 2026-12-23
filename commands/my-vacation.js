const { 
    EmbedBuilder, 
    ActionRowBuilder, 
    ButtonBuilder, 
    ButtonStyle, 
    ModalBuilder, 
    TextInputBuilder, 
    TextInputStyle,
    MessageFlags,
    ContainerBuilder,
    TextDisplayBuilder,
    SeparatorBuilder,
    SectionBuilder,
    ThumbnailBuilder
} = require('discord.js');
const fs = require('fs');
const path = require('path');
const ms = require('ms');
const colorManager = require('../utils/colorManager.js');
const vacationManager = require('../utils/vacationManager.js');
const { createDecisionContainer, decisionPayload } = require('../utils/decisionContainer.js');
const { buildVacationSummaryImage } = require('../utils/vacationSummaryRenderer.js');
const { getGuildBannerHex } = require('../utils/guildBannerColor.js');
const adminRolesPath = path.join(__dirname, '..', 'data', 'adminRoles.json');

function createVacationActionContainer({ title, lines, member, footer }) {
    const avatar = member?.user?.displayAvatarURL({ extension: 'png', size: 128 })
        || member?.displayAvatarURL?.({ extension: 'png', size: 128 })
        || 'https://cdn.discordapp.com/embed/avatars/0.png';
    const colorText = String(colorManager.getColor?.() || '#0099ff')
        .replace(/^#/, '').replace(/^0x/i, '');
    const parsedColor = Number.parseInt(colorText, 16);
    const section = new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(`## ${title}`))
        .setThumbnailAccessory(new ThumbnailBuilder().setURL(avatar).setDescription('صورة صاحب الطلب'));
    return new ContainerBuilder()
        .setAccentColor(Number.isFinite(parsedColor) ? parsedColor : 0x0099ff)
        .addSectionComponents(section)
        .addSeparatorComponents(new SeparatorBuilder())
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n\n')))
        .addSeparatorComponents(new SeparatorBuilder())
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${footer}`));
}

function readJson(filePath, defaultData = {}) {
    try {
        if (fs.existsSync(filePath)) {
            return JSON.parse(fs.readFileSync(filePath, 'utf8'));
        }
    } catch (error) {
        console.error(`Error reading ${filePath}:`, error);
    }
    return defaultData;
}

// دالة لتحديث الوقت المتبقي في الإيمبد مع عرض الثواني
function updateTimeRemaining(embed, activeVacation) {
    const remainingTime = new Date(activeVacation.endDate).getTime() - Date.now();

    let timeDisplay;
    if (remainingTime > 0) {
        const totalSeconds = Math.floor(remainingTime / 1000);
        const days = Math.floor(totalSeconds / 86400);
        const hours = Math.floor((totalSeconds % 86400) / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const seconds = totalSeconds % 60;

        if (days > 0) {
            timeDisplay = `**${days}d ${hours}h ${minutes}m ${seconds}s**`;
        } else if (hours > 0) {
            timeDisplay = `**${hours}h ${minutes}m ${seconds}s**`;
        } else if (minutes > 0) {
            timeDisplay = `**${minutes}m ${seconds}s**`;
        } else {
            timeDisplay = `**${seconds}s**`;
        }
    } else {
        timeDisplay = "Ended";
    }

    // تحديث الحقل الثاني (Time Remaining)
    if (embed.data.fields && embed.data.fields[1]) {
        embed.data.fields[1].value = timeDisplay;
    }

    return embed;
}

async function execute(message, args, { client, BOT_OWNERS }) {
    const authorMember = message.member;

    let targetUser = message.mentions.users.first() || (args[0] ? await client.users.fetch(args[0]).catch(() => null) : null);
    const isSelfCheck = !targetUser || targetUser.id === message.author.id;
    if (!targetUser) {
        targetUser = message.author;
    }

    // التحقق من الصلاحيات عند فحص إجازة مستخدم آخر
    if (!isSelfCheck) {
        const adminRoles = readJson(adminRolesPath, []);
        const isOwner = BOT_OWNERS.includes(message.author.id);
        const hasAdminRole = authorMember.roles.cache.some(role => adminRoles.includes(role.id));

        if (!isOwner && !hasAdminRole) {
            const noPermissionEmbed = new EmbedBuilder()
                .setDescription('❌ ** خوي.**')
                .setColor(colorManager.getColor());
            return message.reply({ embeds: [noPermissionEmbed] });
        }
    }

    const vacations = readJson(path.join(__dirname, '..', 'data', 'vacations.json'));
    const activeVacation = vacations.active?.[targetUser.id];

    if (!activeVacation) {
        const desc = isSelfCheck ? `** انت مب بإجازه\n للتقديم اكتب اجازه**`: `**${targetUser.tag} ليس في إجازة حالياً.**`;
        const noVacationEmbed = new EmbedBuilder().setDescription(desc).setColor(colorManager.getColor())
                .setThumbnail(targetUser.displayAvatarURL({ size: 128 }))

;
        return message.reply({ embeds: [noVacationEmbed] });
    }

    const remainingTime = new Date(activeVacation.endDate).getTime() - Date.now();
    const [approvedByUser, targetMember, serverAccentColor] = await Promise.all([
        activeVacation.approvedBy ? client.users.fetch(activeVacation.approvedBy, { force: true }).catch(() => null) : null,
        isSelfCheck ? Promise.resolve(message.member) : message.guild.members.fetch({ user: targetUser.id, force: true }).catch(() => null),
        getGuildBannerHex(message.guild, colorManager.getColor() || '#5865F2')
    ]);
    const approvedByName = approvedByUser?.globalName || approvedByUser?.username || 'Unknown';
    const memberName = targetMember?.displayName || targetUser.globalName || targetUser.username || targetUser.tag || 'Member';

    const components = [];
    if (isSelfCheck) {
        const endButton = new ButtonBuilder()
            .setCustomId(`vac_end_request_${targetUser.id}`)
            .setLabel("طلب إنهاء الإجازة")
        .setEmoji('<:emoji_24:1463998546100355177>')
            .setStyle(ButtonStyle.Danger);
        const row = new ActionRowBuilder().addComponents(endButton);
        components.push(row);
    }

    const buildImage = (vacation) => buildVacationSummaryImage({
        guildName: message.guild.name,
        memberName,
        accentColor: serverAccentColor,
        status: 'In Vacation',
        timeRemaining: new Date(vacation.endDate).getTime() > Date.now() ? ms(new Date(vacation.endDate).getTime() - Date.now(), { long: true }) : 'Ended',
        startDate: vacation.startDate,
        endDate: vacation.endDate,
        approvedBy: vacation.approvedBy ? approvedByName : 'Unknown',
        reason: vacation.reason,
        removedRoles: (vacation.removedRoles || []).map((roleId) =>
            message.guild.roles.cache.get(roleId)?.name || roleId
        )
    });

    const sentMessage = await message.reply({ files: [buildImage(activeVacation)], components: components });

    // إذا كان المستخدم يفحص إجازته الخاصة، ابدأ العداد التلقائي
    if (isSelfCheck && remainingTime > 0) {
        const updateInterval = setInterval(async () => {
            try {
                const currentVacation = vacationManager.isUserOnVacation(targetUser.id)
                    ? readJson(path.join(__dirname, '..', 'data', 'vacations.json')).active[targetUser.id]
                    : null;

                if (!currentVacation) {
                    clearInterval(updateInterval);
                    return;
                }

                const currentRemaining = new Date(currentVacation.endDate).getTime() - Date.now();

                if (currentRemaining <= 0) {
                    clearInterval(updateInterval);
                    return;
                }

                await sentMessage.edit({ files: [buildImage(currentVacation)], components: components });
            } catch (error) {
                clearInterval(updateInterval);
                console.error('خطأ في تحديث العداد:', error);
            }
        }, 30000); // تحديث خفيف للعداد بدون إعادة رفع صورة كل عدة ثوانٍ

        // إيقاف العداد بعد انتهاء الإجازة أو بعد ساعة
        setTimeout(() => {
            clearInterval(updateInterval);
        }, Math.min(remainingTime, 3600000)); // ساعة واحدة كحد أقصى
    }
}

async function handleInteraction(interaction, context) {
    if (!interaction.isButton() && !interaction.isModalSubmit()) return;

    const { client, BOT_OWNERS } = context || {};

    if (interaction.customId.startsWith('vac_end_request_')) {
        const userId = interaction.customId.split('_').pop();
        if (interaction.user.id !== userId) {
            return interaction.reply({ content: "يمكنك فقط التفاعل مع طلب إجازتك الخاصة.", ephemeral: true });
        }

        // التحقق من وجود طلب إنهاء معلق مسبقاً
        const vacations = readJson(path.join(__dirname, '..', 'data', 'vacations.json'));
        
        // التحقق من الكولداون (12 ساعة) للرفض السابق
        if (vacations.cooldowns?.[userId]) {
            const cooldownTime = vacations.cooldowns[userId];
            if (Date.now() < cooldownTime) {
                const timeLeft = cooldownTime - Date.now();
                const hours = Math.floor(timeLeft / (1000 * 60 * 60));
                const minutes = Math.floor((timeLeft % (1000 * 60 * 60)) / (1000 * 60));
                
                return interaction.reply({
                    content: `❌ **عليك كولداون حالياً بسبب رفض سابق.\nالمتبقي : ${hours}h , ${minutes}m.**`,
                    ephemeral: true
                });
            }
        }

        if (vacations.pendingTermination?.[userId]) {
            return interaction.reply({
                content: '❌ **لديك طلب إنهاء إجازة معلق بالفعل! لا يمكنك تقديم طلب آخر.**',
                ephemeral: true
            });
        }

        const sourceMessageId = interaction.message?.id || 'unknown';
        const confirmButton = new ButtonBuilder()
            .setCustomId(`vac_end_confirm_${userId}_${sourceMessageId}`)
            .setLabel("Yes, Send")
        .setEmoji('<:emoji_2:1436850308780265615>')
            .setStyle(ButtonStyle.Secondary);

        const cancelButton = new ButtonBuilder()
            .setCustomId(`vac_end_cancel_${userId}_${sourceMessageId}`)
            .setLabel("No, Cancel")
        .setEmoji('<:emoji_23:1463998483488051465>')
            .setStyle(ButtonStyle.Secondary);

        const row = new ActionRowBuilder().addComponents(confirmButton, cancelButton);

        await interaction.reply({
            content: '- **هل أنت متأكد من أنك تريد طلب إنهاء مبكر لإجازتك؟.**',
            components: [row],
            ephemeral: true
        });

    }

    if (interaction.customId.startsWith('vac_end_confirm_')) {
        const parts = interaction.customId.split('_');
        const userId = parts[3];
        const sourceMessageId = parts[4];
        if (interaction.user.id !== userId) {
            return interaction.reply({ content: "يمكنك فقط التفاعل مع طلب إجازتك الخاصة.", ephemeral: true });
        }

        try {
            const vacations = readJson(path.join(__dirname, '..', 'data', 'vacations.json'));

            // التحقق من وجود طلب إنهاء معلق مسبقاً (حماية إضافية)
            if (vacations.pendingTermination?.[userId]) {
                return interaction.update({
                    content: '❌ **لديك طلب إنهاء إجازة معلق بالفعل!**',
                    components: []
                });
            }
            const activeVacation = vacations.active?.[userId];

            if (!activeVacation) {
                return interaction.reply({ content: '**لا توجد إجازة نشطة لك.**', ephemeral: true });
            }

            // إضافة الطلب إلى قائمة الطلبات المعلقة للإنهاء
            if (!vacations.pendingTermination) {
                vacations.pendingTermination = {};
            }

            vacations.pendingTermination[userId] = {
                ...activeVacation,
                terminationRequestedAt: new Date().toISOString(),
                requestedBy: userId
            };

            vacationManager.saveVacations(vacations);

            // الحصول على المعتمدين
            const settings = vacationManager.getSettings();

            // التحقق من اكتمال إعدادات النظام
            if (!settings.approverType || !settings.notificationMethod) {
                return interaction.reply({
                    content: '⚠️ نظام الإجازات غير مكتمل الإعداد. يرجى التواصل مع إدارة البوت.',
                    ephemeral: true
                });
            }

            const approvers = await vacationManager.getApprovers(interaction.guild, settings, BOT_OWNERS);

            if (approvers.length === 0) {
                return interaction.reply({ content: 'لا يمكن العثور على معتمدين صالحين.', ephemeral: true });
            }

            const user = await client.users.fetch(userId);
            const member = await interaction.guild.members.fetch(userId);

            const terminationContainer = createVacationActionContainer({
                title: 'Request for Early Termination',
                lines: [
                    '**Status :** معلق',
                    `**Applicant :** <@${userId}>`,
                    `**Original Reason :** ${activeVacation.reason || 'غير محدد'}`,
                    `**Vacation Ends :** <t:${Math.floor(new Date(activeVacation.endDate).getTime() / 1000)}:f>`,
                    `**Saved Roles :** ${activeVacation.removedRoles?.map(r => `<@&${r}>`).join(' ') || 'لا توجد'}`
                ],
                member,
                footer: 'Vacation System • Early Termination Pending'
            });

            const buttons = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`vac_approve_termination_${userId}`).setLabel("Accept?").setEmoji('<:emoji_23:1463998510319013929>').setStyle(ButtonStyle.Success),
                new ButtonBuilder().setCustomId(`vac_reject_termination_${userId}`).setLabel("Reject?").setEmoji('<:emoji_23:1463998483488051465>').setStyle(ButtonStyle.Danger)
            );

            let notificationSent = false;

            // إرسال الإشعارات للمعتمدين حسب نفس إعدادات طلبات الإجازة
            if (settings.notificationMethod === 'channel' && settings.notificationChannel) {
                try {
                    const channel = await client.channels.fetch(settings.notificationChannel);
                    if (channel && channel.isTextBased()) {
                        await channel.send({ components: [terminationContainer, buttons], flags: MessageFlags.IsComponentsV2 });
                        notificationSent = true;
                        console.log(`تم إرسال طلب إنهاء الإجازة إلى القناة: ${channel.name}`);
                    } else {
                        console.error('القناة المحددة غير صالحة للرسائل النصية');
                    }
                } catch (error) {
                    console.error('خطأ في إرسال الإشعار للقناة:', error.message);
                }

                // إذا فشل الإرسال للقناة، استخدم الرسائل الخاصة كبديل
                if (!notificationSent) {
                    console.log('فشل الإرسال للقناة، جاري المحاولة عبر الرسائل الخاصة...');
                    for (const approver of approvers) {
                        try {
                            await approver.send({ components: [terminationContainer, buttons], flags: MessageFlags.IsComponentsV2 });
                            notificationSent = true;
                            console.log(`تم إرسال رسالة خاصة لـ ${approver.tag}`);
                        } catch (dmError) {
                            console.error(`فشل في إرسال رسالة خاصة لـ ${approver.tag}:`, dmError.message);
                        }
                    }
                }
            } else {
                // إرسال رسائل خاصة (الافتراضي أو عند عدم تحديد قناة)
                for (const approver of approvers) {
                    try {
                        await approver.send({ components: [terminationContainer, buttons], flags: MessageFlags.IsComponentsV2 });
                        notificationSent = true;
                        console.log(`تم إرسال رسالة خاصة لـ ${approver.tag}`);
                    } catch (dmError) {
                        console.error(`فشل في إرسال رسالة خاصة لـ ${approver.tag}:`, dmError.message);
                    }
                }
            }

            // التحقق من نجاح إرسال الإشعار
            if (!notificationSent) {
                // إزالة الطلب من قائمة الانتظار إذا فشل الإرسال
                delete vacations.pendingTermination[userId];
                vacationManager.saveVacations(vacations);

                return interaction.reply({
                    content: '❌ فشل في إرسال الإشعار للمعتمدين. يرجى المحاولة مرة أخرى أو التواصل مع الإدارة.',
                    ephemeral: true
                });
            }

            // تعطيل جميع الأزرار نهائياً
            const disabledConfirmButton = new ButtonBuilder()
                .setCustomId(`vac_end_sent_${userId}`)
                .setLabel("Done")
            .setEmoji('<:emoji_23:1463998510319013929>')
                .setStyle(ButtonStyle.Success)
                .setDisabled(true);

            const disabledCancelButton = new ButtonBuilder()
                .setCustomId('vac_end_cancel_disabled')
                .setLabel("Cancel")
            .setEmoji('<:emoji_2:1436850308780265615>')
                .setStyle(ButtonStyle.Danger)
                .setDisabled(true);

            const disabledRow = new ActionRowBuilder().addComponents(disabledConfirmButton, disabledCancelButton);

            await interaction.update({
                content: '✅ **تم إرسال طلب إنهاء الإجازة المبكر للمعتمدين بنجاح.**',
                components: [disabledRow]
            });

            // تعطيل الزر الأصلي في رسالة اجازتي
            try {
                const disabledButton = new ButtonBuilder()
                    .setCustomId(`vac_end_processing_${userId}`)
                    .setLabel("Sended")
                .setEmoji('<:emoji_11:1448570670270251079>')
                    .setStyle(ButtonStyle.Secondary)
                    .setDisabled(true);

                const disabledRowOriginal = new ActionRowBuilder().addComponents(disabledButton);
                if (sourceMessageId && sourceMessageId !== 'unknown' && interaction.channel) {
                    const originalMessage = await interaction.channel.messages.fetch(sourceMessageId).catch(() => null);
                    if (originalMessage) {
                        const originalEmbed = originalMessage.embeds[0];
                        await originalMessage.edit({ embeds: [originalEmbed], components: [disabledRowOriginal] }).catch(err => console.error('Failed to edit original message:', err));
                    }
                }
            } catch (error) {
                console.error('خطأ في تعطيل الزر الأصلي:', error);
            }

        } catch (error) {
            console.error("خطأ في طلب إنهاء الإجازة:", error);
            await interaction.reply({
                content: `**حدث خطأ أثناء إرسال الطلب:**\n\`\`\`${error.message}\`\`\``,
                ephemeral: true
            });
        }
    }

    if (interaction.customId === 'vac_end_cancel' || interaction.customId.startsWith('vac_end_cancel_')) {
        const parts = interaction.customId.split('_');
        const userId = parts[3] || interaction.user.id;
        const sourceMessageId = parts[4];
        // تعطيل جميع الأزرار بعد الإلغاء
        const disabledConfirmButton = new ButtonBuilder()
            .setCustomId(`vac_end_cancelled`)
            .setLabel("Confirm")
            .setStyle(ButtonStyle.Danger)
            .setDisabled(true);

        const disabledCancelButton = new ButtonBuilder()
            .setCustomId('vac_end_cancelled_cancel')
            .setLabel("Cancelled")
            .setStyle(ButtonStyle.Success)
            .setDisabled(true);

        const disabledRow = new ActionRowBuilder().addComponents(disabledConfirmButton, disabledCancelButton);

        await interaction.update({
            content: '❌ تم إلغاء طلب إنهاء الإجازة.',
            components: [disabledRow]
        });

        // إعادة تفعيل الزر الأصلي في رسالة اجازتي
        try {
            if (sourceMessageId && sourceMessageId !== 'unknown' && interaction.channel) {
                const originalMessage = await interaction.channel.messages.fetch(sourceMessageId).catch(() => null);
                if (originalMessage) {
                    const reactivatedButton = new ButtonBuilder()
                        .setCustomId(`vac_end_request_${userId}`)
                        .setLabel("Vacation ending ")
                        .setStyle(ButtonStyle.Danger);

                    const reactivatedRow = new ActionRowBuilder().addComponents(reactivatedButton);
                    const originalEmbed = originalMessage.embeds[0];
                    await originalMessage.edit({ embeds: [originalEmbed], components: [reactivatedRow] });
                }
            }
        } catch (error) {
            console.error('خطأ في إعادة تفعيل الزر:', error);
        }
    }

    // معالجة تفاعلات الموافقة والرفض على طلب إنهاء الإجازة
        if (interaction.isButton() && (interaction.customId.startsWith('vac_approve_termination_') || interaction.customId.startsWith('vac_reject_termination_'))) {
        const parts = interaction.customId.split('_');
        const action = parts[1]; // approve or reject
        const userId = parts[3];

        // فحص الصلاحيات قبل السماح بالموافقة/الرفض على الإنهاء
        const vacationSettings = vacationManager.getSettings();
        const isAuthorizedApprover = await vacationManager.isUserAuthorizedApprover(
            interaction.user.id,
            interaction.guild,
            vacationSettings,
            BOT_OWNERS
        );

        if (!isAuthorizedApprover) {
            return interaction.reply({ 
                content: '❌ **يعني محد شاف لا تسوي خوي بس**', 
                ephemeral: true 
            });
        }

        if (action === 'reject') {
            const modal = new ModalBuilder()
                .setCustomId(`vac_reject_termination_modal_${userId}_${interaction.message?.id || 'unknown'}`)
                .setTitle('رفض إنهاء الإجازة');

            const reasonInput = new TextInputBuilder()
                .setCustomId('reject_reason')
                .setLabel("سبب الرفض")
                .setStyle(TextInputStyle.Paragraph)
                .setRequired(true);

            modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
            return interaction.showModal(modal);
        }

        // تأجيل الرد للموافقة على الإنهاء (رد مخفي)
        await interaction.deferReply({ ephemeral: true }).catch(() => {});

        const vacations = readJson(path.join(__dirname, '..', 'data', 'vacations.json'));
        // The active vacation is the source of truth for saved roles. Recover the
        // pending request if another update/process dropped the queue entry.
        const terminationRequest = vacations.pendingTermination?.[userId] ||
            (vacations.active?.[userId]
                ? { ...vacations.active[userId], requestedBy: userId }
                : null);

        if (!terminationRequest) {
            return interaction.editReply({ 
                content: '❌ **لم يتم العثور على طلب إنهاء إجازة معلق لهذا المستخدم.**' 
            });
        }

        const [requestedUser, requestedMember] = await Promise.all([
            client.users.fetch(userId).catch(() => null),
            interaction.guild.members.fetch({ user: userId }).catch(() => null)
        ]);
        
        if (action === 'approve') {
            try {
                // إنهاء الإجازة واستعادة الرولات فعلياً
                const result = await vacationManager.endVacation(
                    interaction.guild,
                    client,
                    userId,
                    'تمت الموافقة على الإنهاء المبكر من الإدارة.',
                    { notifyAdmins: false }
                );
                
                if (result.success) {
                    // إزالة طلب الإنهاء من قائمة الانتظار (endVacation تحذف الإجازة النشطة)
                    const currentVacations = readJson(path.join(__dirname, '..', 'data', 'vacations.json'));
                    if (currentVacations.pendingTermination) {
                        delete currentVacations.pendingTermination[userId];
                    }
                    vacationManager.saveVacations(currentVacations);

                    const decisionTimestamp = Math.floor(Date.now() / 1000);
                    const decisionContainer = createVacationActionContainer({
                        title: '✅ تمت الموافقة على إنهاء الإجازة',
                        member: requestedMember,
                        lines: [
                            '**الحالة:** تم قبول طلب الإنهاء المبكر وإنهاء الإجازة.',
                            `**مقدم الطلب:** <@${userId}>`,
                            `**تمت الموافقة بواسطة:** <@${interaction.user.id}>`,
                            `**السبب الأصلي:** ${terminationRequest.reason || 'غير محدد'}`,
                            `**الرولات المحفوظة:** ${terminationRequest.removedRoles?.map(roleId => `<@&${roleId}>`).join(' ') || 'لا توجد'}`,
                            `**وقت القرار:** <t:${decisionTimestamp}:f>`
                        ],
                        footer: 'Vacation System • Early Termination Approved'
                    });

                    if (interaction.message) {
                        const disabledRow = new ActionRowBuilder().addComponents(
                            new ButtonBuilder()
                                .setCustomId(`vac_approve_termination_${userId}`)
                                .setLabel('تمت الموافقة')
                                .setStyle(ButtonStyle.Success)
                                .setDisabled(true),
                            new ButtonBuilder()
                                .setCustomId(`vac_reject_termination_${userId}`)
                                .setLabel('رفض')
                                .setStyle(ButtonStyle.Danger)
                                .setDisabled(true)
                        );
                        await interaction.message.edit({ components: [decisionContainer, disabledRow] }).catch(error => {
                            console.error('تعذر تحديث رسالة طلب الإنهاء بعد الموافقة:', error);
                        });
                    }
                    await interaction.editReply({ content: '✅ تمت الموافقة على طلب الإنهاء وتم تحديث بطاقة الطلب الأصلية.' });

                    if (requestedUser) {
                        const dmContainer = createDecisionContainer({
                            approved: true,
                            title: '✅ تم قبول إنهاء الإجازة',
                            targetMember: requestedMember,
                            targetUserId: userId,
                            actorId: interaction.user.id,
                            guild: interaction.guild,
                            details: [
                                `**End Date :** ${new Date().toLocaleString('en-US', { timeZone: 'Asia/Riyadh' })}`,
                                `**Reason :** ${terminationRequest.reason || 'Not specified'}`
                            ],
                            footer: 'Vacation System • Early Termination Approved'
                        });
                        await requestedUser.send(decisionPayload(dmContainer)).catch(() => {});
                    }
                } else {
                    await interaction.editReply({ content: `❌ فشل في إنهاء الإجازة: ${result.message}` });
                }
            } catch (error) {
                console.error('خطأ في الموافقة على إنهاء الإجازة:', error);
                await interaction.editReply({ content: `❌ حدث خطأ: ${error.message}` });
            }
        }
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('vac_reject_termination_modal_')) {
        const parts = interaction.customId.split('_');
        const userId = parts[4];
        const sourceMessageId = parts[5];
        const reason = interaction.fields.getTextInputValue('reject_reason');

        // Acknowledge the modal before REST lookups or message edits can exceed
        // Discord's interaction response deadline.
        await interaction.deferReply({ ephemeral: true });

        const vacationSettings = vacationManager.getSettings();
        const isAuthorizedApprover = await vacationManager.isUserAuthorizedApprover(
            interaction.user.id,
            interaction.guild,
            vacationSettings,
            BOT_OWNERS
        );
        if (!isAuthorizedApprover) {
            return interaction.editReply({ content: '❌ ليس لديك صلاحية رفض طلب إنهاء الإجازة.' });
        }

        const vacations = readJson(path.join(__dirname, '..', 'data', 'vacations.json'));
        const terminationRequest = vacations.pendingTermination?.[userId] || vacations.active?.[userId];
        if (!terminationRequest) {
            return interaction.editReply({ content: '❌ **لم يتم العثور على طلب إنهاء إجازة معلق لهذا المستخدم.**' });
        }
        const settings = vacationSettings;
        const rejectCooldownHours = Number.isFinite(settings.rejectCooldownHours) ? settings.rejectCooldownHours : 12;
        
        // إزالة طلب الإنهاء وإضافة كولداون
        if (vacations.pendingTermination) {
            delete vacations.pendingTermination[userId];
        }
        if (!vacations.cooldowns) vacations.cooldowns = {};
        vacations.cooldowns[userId] = Date.now() + (rejectCooldownHours * 60 * 60 * 1000);
        
        vacationManager.saveVacations(vacations);

        const rejectedMember = await interaction.guild.members.fetch({ user: userId }).catch(() => null);
        const decisionTimestamp = Math.floor(Date.now() / 1000);
        const rejectContainer = createVacationActionContainer({
            title: '❌ تم رفض طلب إنهاء الإجازة',
            member: rejectedMember,
            lines: [
                '**الحالة:** تم رفض طلب الإنهاء المبكر، والإجازة مستمرة.',
                `**مقدم الطلب:** <@${userId}>`,
                `**تم الرفض بواسطة:** <@${interaction.user.id}>`,
                `**سبب الرفض:** ${reason}`,
                `**السبب الأصلي للإجازة:** ${terminationRequest.reason || 'غير محدد'}`,
                `**الرولات المحفوظة:** ${terminationRequest.removedRoles?.map(roleId => `<@&${roleId}>`).join(' ') || 'لا توجد'}`,
                `**فترة منع إعادة الطلب:** ${rejectCooldownHours} ساعة`,
                `**وقت القرار:** <t:${decisionTimestamp}:f>`
            ],
            footer: 'Vacation System • Early Termination Rejected'
        });

        // تنبيه المستخدم في الخاص
        const user = await client.users.fetch(userId).catch(() => null);
        if (user) {
            const dmContainer = createDecisionContainer({
                approved: false,
                title: '❌ تم رفض إنهاء الإجازة',
                targetMember: rejectedMember,
                targetUserId: userId,
                actorId: interaction.user.id,
                guild: interaction.guild,
                details: [
                    `**Rejection Reason :** ${reason}`,
                    `**Cooldown :** ${rejectCooldownHours} hours`
                ],
                footer: 'Vacation System • Early Termination Rejected'
            });
            await user.send(decisionPayload(dmContainer)).catch(() => {});
        }

        let originalMessage = interaction.message || null;
        if (!originalMessage && sourceMessageId && sourceMessageId !== 'unknown' && interaction.channel) {
            originalMessage = await interaction.channel.messages.fetch(sourceMessageId).catch(() => null);
        }
        if (originalMessage) {
            const disabledRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId(`vac_approve_termination_${userId}`)
                    .setLabel('قبول')
                    .setStyle(ButtonStyle.Success)
                    .setDisabled(true),
                new ButtonBuilder()
                    .setCustomId(`vac_reject_termination_${userId}`)
                    .setLabel('تم الرفض')
                    .setStyle(ButtonStyle.Danger)
                    .setDisabled(true)
            );
            await originalMessage.edit({ components: [rejectContainer, disabledRow] }).catch(error => {
                console.error('تعذر تحديث رسالة طلب الإنهاء بعد الرفض:', error);
            });
        }
        await interaction.editReply({ content: '❌ تم رفض طلب الإنهاء وتحديث بطاقة الطلب الأصلية.' });
    }
}

module.exports = {
    name: 'اجازتي',
    execute,
    handleInteraction
};
