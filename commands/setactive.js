const { getBotConfigPath } = require('../utils/storagePaths');
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, ChannelType, RoleSelectMenuBuilder, ChannelSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, AttachmentBuilder } = require('discord.js');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const dns = require('dns').promises;
const net = require('net');
const colorManager = require('../utils/colorManager');

const interactiveRolesPath = path.join(__dirname, '..', 'data', 'interactiveRoles.json');
const assetsDir = path.join(__dirname, '..', 'data', 'interactiveRoleAssets');

function ensureApplicationSystem(settings) {
    if (!settings.applicationSystem || typeof settings.applicationSystem !== 'object' || Array.isArray(settings.applicationSystem)) {
        settings.applicationSystem = {};
    }

    settings.applicationSystem.enabled = settings.applicationSystem.enabled === true || settings.applicationSystem.enabled === 'true';
    settings.applicationSystem.requestsChannelId = typeof settings.applicationSystem.requestsChannelId === 'string' ? settings.applicationSystem.requestsChannelId : null;
    settings.applicationSystem.managersChannelId = typeof settings.applicationSystem.managersChannelId === 'string' ? settings.applicationSystem.managersChannelId : null;
    settings.applicationSystem.panelImagePath = typeof settings.applicationSystem.panelImagePath === 'string' ? settings.applicationSystem.panelImagePath : null;
    settings.applicationSystem.managersImagePath = typeof settings.applicationSystem.managersImagePath === 'string' ? settings.applicationSystem.managersImagePath : null;
    settings.applicationSystem.displayType = ['buttons', 'menu'].includes(settings.applicationSystem.displayType)
        ? settings.applicationSystem.displayType
        : 'buttons';
    settings.applicationSystem.defaultButtonEmoji = settings.applicationSystem.defaultButtonEmoji || null;
    settings.applicationSystem.defaultMenuEmoji = settings.applicationSystem.defaultMenuEmoji || null;
    if (!settings.applicationSystem.roleConditions || typeof settings.applicationSystem.roleConditions !== 'object' || Array.isArray(settings.applicationSystem.roleConditions)) {
        settings.applicationSystem.roleConditions = {};
    }
    settings.applicationSystem.panelMessageId = settings.applicationSystem.panelMessageId || null;
    settings.applicationSystem.orderMessageId = settings.applicationSystem.orderMessageId || null;
    settings.applicationSystem.rulesText = typeof settings.applicationSystem.rulesText === 'string' ? settings.applicationSystem.rulesText : '';
}

function loadSettings() {
    try {
        if (fs.existsSync(interactiveRolesPath)) {
            const data = JSON.parse(fs.readFileSync(interactiveRolesPath, 'utf8'));
            if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('ملف إعدادات الرولات ليس كائناً صالحاً.');
            if (!data.settings || typeof data.settings !== 'object' || Array.isArray(data.settings)) {
                data.settings = { approvers: [], interactiveRoles: [], requestChannel: null, exceptions: [] };
            }
            if (!Array.isArray(data.settings.approvers)) data.settings.approvers = [];
            if (!Array.isArray(data.settings.interactiveRoles)) data.settings.interactiveRoles = [];
            if (!Array.isArray(data.settings.exceptions)) {
                data.settings.exceptions = [];
            }
            ensureApplicationSystem(data.settings);
            if (!data.pendingRequests || typeof data.pendingRequests !== 'object' || Array.isArray(data.pendingRequests)) data.pendingRequests = {};
            if (!data.cooldowns || typeof data.cooldowns !== 'object' || Array.isArray(data.cooldowns)) data.cooldowns = {};
            if (!data.newPendingRequests || typeof data.newPendingRequests !== 'object' || Array.isArray(data.newPendingRequests)) data.newPendingRequests = {};
            return data;
        }
    } catch (error) {
        console.error('Error loading interactive roles settings:', error);
    }
    const defaults = {
        settings: { approvers: [], interactiveRoles: [], requestChannel: null, exceptions: [] },
        pendingRequests: {},
        cooldowns: {},
        exceptionCooldowns: {},
        pendingExceptionRequests: {},
        newPendingRequests: {}
    };
    ensureApplicationSystem(defaults.settings);
    return defaults;
}

function saveSettings(data) {
    const temporaryPath = `${interactiveRolesPath}.${process.pid}.tmp`;
    try {
        fs.mkdirSync(path.dirname(interactiveRolesPath), { recursive: true });
        fs.writeFileSync(temporaryPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
        fs.renameSync(temporaryPath, interactiveRolesPath);
        return true;
    } catch (error) {
        try { if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath); } catch (_) {}
        console.error('Error saving interactive roles settings:', error);
        throw new Error(`تعذر حفظ إعدادات الرولات التفاعلية: ${error.message}`);
    }
}

function savePanelState(settings) {
    const latestSettings = loadSettings();
    const latestApp = latestSettings.settings.applicationSystem;
    const currentApp = settings.settings.applicationSystem;
    if (latestApp.requestsChannelId !== currentApp.requestsChannelId) {
        throw new Error('تغير روم الطلبات أثناء الإرسال؛ أُوقف حفظ معرّفات الرسائل القديمة.');
    }
    latestApp.orderMessageId = currentApp.orderMessageId || latestApp.orderMessageId;
    latestApp.panelMessageId = currentApp.panelMessageId || latestApp.panelMessageId;
    if (currentApp.panelImagePath) latestApp.panelImagePath = currentApp.panelImagePath;
    saveSettings(latestSettings);
}

function describeDeliveryError(error) {
    const details = [];
    const seen = new Set();
    const visit = (current, depth = 0) => {
        if (!current || depth > 5 || seen.has(current)) return;
        seen.add(current);
        if (current.message) details.push(String(current.message));
        if (current.code && !current.message?.includes(String(current.code))) details.push(`Discord code ${current.code}`);
        if (Array.isArray(current.errors)) current.errors.forEach((nested) => visit(nested, depth + 1));
        if (current.cause) visit(current.cause, depth + 1);
    };
    visit(error);
    return [...new Set(details)].join(' | ').slice(0, 900) || 'خطأ غير معروف';
}

function hasPermission(member) {
    if (!member?.guild || !member.id) return false;
    const isGuildOwner = member.guild.ownerId === member.id;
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
    if (!Array.isArray(BOT_OWNERS)) BOT_OWNERS = [];
    return isGuildOwner || BOT_OWNERS.includes(member.id);
}

function buildMainMenu(settings) {
    const appEnabled = settings.settings.applicationSystem.enabled;
    return new StringSelectMenuBuilder()
        .setCustomId('setactive_main_menu')
        .setPlaceholder('اختر الإعداد...')
        .addOptions([
            { label: 'تحديد المسؤولين', description: 'تحديد الرولات التي يمكنها قبول/رفض الطلبات', value: 'set_approvers' },
            { label: 'الرولات التفاعلية', description: 'إضافة أو إزالة الرولات التي يمكن طلبها', value: 'set_roles' },
            { label: appEnabled ? 'تعطيل نظام التقديم الجديد' : 'تفعيل نظام التقديم الجديد', description: 'التبديل بين النظام القديم والجديد', value: 'toggle_new_system' },
            { label: 'روم الطلبات الجديد', description: appEnabled ? 'تحديد أو تعديل روم الطلبات الجديدة' : 'يحتاج تفعيل النظام أولاً', value: 'set_app_requests_channel' },
            { label: 'روم المسؤولين', description: appEnabled ? 'الروم الذي يستقبل طلبات القبول/الرفض' : 'يحتاج تفعيل النظام أولاً', value: 'set_app_managers_channel' },
            { label: 'طريقة العرض', description: appEnabled ? 'أزرار أو منيو مع الإيموجي' : 'يحتاج تفعيل النظام أولاً', value: 'set_display_type' },
            { label: 'شروط التقديم لكل رول', description: appEnabled ? 'تحديد عدد الرسائل والساعات وعمر الحساب' : 'يحتاج تفعيل النظام أولاً', value: 'set_role_conditions' },
            { label: 'قوانين التقديم (اختياري)', description: appEnabled ? 'إضافة قوانين تظهر مع ترتيب الرولات' : 'يحتاج تفعيل النظام أولاً', value: 'set_app_rules' },
            { label: 'عرض الإعدادات', description: 'عرض الإعدادات الحالية للنظام', value: 'show_settings' }
        ]);
}

function getBackRow() {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('setactive_back').setLabel('رجوع').setStyle(ButtonStyle.Primary)
    );
}

function getMainMenuRow(settings) {
    return new ActionRowBuilder().addComponents(buildMainMenu(settings));
}

function getPersistentMenuRows(settings) {
    return [getMainMenuRow(settings), getBackRow()];
}

function formatConditionsMap(conditions, guild) {
    const lines = Object.entries(conditions || {}).map(([roleId, cond]) => {
        cond = cond && typeof cond === 'object' ? cond : {};
        const role = guild.roles.cache.get(roleId);
        const name = role ? role.name : roleId;
        const msg = Number(cond.messagesRequired || 0);
        const hours = Number(cond.voiceHoursRequired || 0);
        const age = Number(cond.accountAgeDays || 0);
        return `**${name}**\nالرسائل: **${msg}** | الساعات: **${hours}** | عمر الحساب: **${age > 0 ? `${age} يوم` : 'غير مطلوب'}**`;
    });
    if (!lines.length) return '**لا توجد شروط محفوظة**';
    const formatted = lines.slice(0, 8).join('\n\n');
    return formatted.length > 1024 ? `${formatted.slice(0, 1021)}...` : formatted;
}

function normalizeComponentEmoji(value) {
    if (!value) return null;
    if (typeof value === 'object' && !Array.isArray(value)) {
        return {
            ...(value.id ? { id: String(value.id) } : {}),
            ...(value.name ? { name: String(value.name) } : {}),
            ...(value.animated === true ? { animated: true } : {})
        };
    }
    const text = String(value).trim();
    const customEmoji = text.match(/^<(a?):([^:>]+):(\d+)>$/);
    if (customEmoji) {
        return {
            id: customEmoji[3],
            name: customEmoji[2],
            ...(customEmoji[1] ? { animated: true } : {})
        };
    }
    return text ? { name: text } : null;
}

function buildRolesOrderEmbed(guild, settings) {
    const sortedRoles = (settings.settings.interactiveRoles || [])
        .map((id) => guild.roles.cache.get(id))
        .filter(Boolean)
        .sort((a, b) => b.position - a.position);

    const lines = sortedRoles.length > 0
        ? sortedRoles.map((role, index) => `**#${index + 1} - ${role} : ${index === 0 ? 'اعلى رول تفاعلي' : index === 1 ? 'ثاني اعلى رول تفاعلي' : `${index + 1} رول تفاعلي`}**`)
        : ['**لا توجد رولات تفاعلية محددة**'];

    const embed = new EmbedBuilder()
        .setTitle('ترتيب الرولات التفاعلي')
        .setDescription(lines.join('\n'))
        .setColor(colorManager.getColor ? colorManager.getColor() : '#0099ff')
        .setTimestamp();

    const rulesText = (settings.settings.applicationSystem.rulesText || '').trim();
    if (rulesText) {
        embed.addFields({ name: 'Rules', value: rulesText.slice(0, 1024), inline: false });
    }

    return embed;
}

function buildPanelComponents(guild, settings) {
    const roles = (settings.settings.interactiveRoles || []).filter((id) => guild.roles.cache.has(id));
    const app = settings.settings.applicationSystem;
    const rows = [];
    const conditionsButton = () => new ButtonBuilder()
        .setCustomId('int_new_show_conditions')
        .setLabel('الشروط لكل رول')
        .setEmoji(normalizeComponentEmoji('<:emoji_33:1465383582292771025>'))
        .setStyle(ButtonStyle.Secondary);

    if (app.displayType === 'menu' && roles.length > 0) {
        const menu = new StringSelectMenuBuilder()
            .setCustomId('int_new_apply_menu')
            .setPlaceholder('اختر الرول المطلوب')
            .setMinValues(1)
            .setMaxValues(1)
            .addOptions(roles.slice(0, 25).map((roleId) => {
                const role = guild.roles.cache.get(roleId);
                const option = { label: (role?.name || roleId).slice(0, 100), value: roleId };
                const emoji = normalizeComponentEmoji(app.defaultMenuEmoji);
                if (emoji) option.emoji = emoji;
                return option;
            }));
        rows.push(new ActionRowBuilder().addComponents(menu));
        rows.push(new ActionRowBuilder().addComponents(conditionsButton()));
    } else if (app.displayType === 'buttons' && roles.length > 0) {
        const chunks = [];
        const visibleRoles = roles.slice(0, 24); // 25 component slots total; reserve one for the conditions button.
        for (let i = 0; i < visibleRoles.length; i += 5) chunks.push(visibleRoles.slice(i, i + 5));
        for (const chunk of chunks) {
            const row = new ActionRowBuilder();
            for (const roleId of chunk) {
                const button = new ButtonBuilder()
                    .setCustomId(`int_new_apply_role_${roleId}`)
                    .setLabel((guild.roles.cache.get(roleId)?.name || roleId).slice(0, 80))
                    .setStyle(ButtonStyle.Secondary);
                const emoji = normalizeComponentEmoji(app.defaultButtonEmoji);
                if (emoji) button.setEmoji(emoji);
                row.addComponents(button);
            }
            rows.push(row);
        }
        if (rows[rows.length - 1].components.length < 5) {
            rows[rows.length - 1].addComponents(conditionsButton());
        } else {
            rows.push(new ActionRowBuilder().addComponents(conditionsButton()));
        }
    } else {
        rows.push(new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('int_new_apply_no_roles')
                .setLabel('لا توجد رولات تفاعلية محددة')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(true)
        ));
        rows.push(new ActionRowBuilder().addComponents(conditionsButton()));
    }

    return rows;
}

async function awaitImageAndSave(channel, userId, guildId, namePrefix) {
    const prompt = await channel.send('**ارسل الصورة الآن خلال 90 ثانية**');
    const collected = await channel.awaitMessages({
        filter: (m) => m.author.id === userId && m.attachments.size > 0,
        max: 1,
        time: 90000
    });
    prompt.delete().catch(() => {});

    if (!collected.size) return { ok: false, reason: 'timeout' };

    const msg = collected.first();
    const attachment = msg.attachments.first();
    if (!attachment?.url) return { ok: false, reason: 'invalid', error: 'لم يعثر البوت على ملف مرفق.' };

    try {
        const parsed = new URL(attachment.url);
        if (parsed.protocol !== 'https:') return { ok: false, reason: 'invalid', error: 'رابط المرفق غير آمن.' };

        const allowedExt = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
        const typeExtension = {
            'image/png': '.png',
            'image/jpeg': '.jpg',
            'image/webp': '.webp',
            'image/gif': '.gif'
        };
        let ext = (path.extname(attachment.name || parsed.pathname) || '').toLowerCase();
        if (!ext) ext = typeExtension[String(attachment.contentType || '').split(';')[0].toLowerCase()] || '';
        if (!allowedExt.has(ext)) {
            return { ok: false, reason: 'invalid', error: 'امتداد الصورة غير مدعوم (المسموح: png, jpg, jpeg, webp, gif).' };
        }

        const hostname = parsed.hostname.toLowerCase();
        if (!['cdn.discordapp.com', 'media.discordapp.net'].includes(hostname)) {
            return { ok: false, reason: 'invalid', error: 'مصدر الصورة ليس مرفق Discord موثوقًا.' };
        }
        const isPrivateIp = (ip) => {
            if (!net.isIP(ip)) return false;
            if (ip === '127.0.0.1' || ip === '::1') return true;
            if (ip.startsWith('10.') || ip.startsWith('192.168.')) return true;
            if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true;
            if (ip.startsWith('169.254.')) return true;
            if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80')) return true;
            return false;
        };

        if (net.isIP(hostname) && isPrivateIp(hostname)) return { ok: false, reason: 'invalid', error: 'عنوان الصورة غير مسموح.' };
        if (!net.isIP(hostname)) {
            const records = await dns.lookup(hostname, { all: true }).catch(() => []);
            if (!records.length || records.some((record) => isPrivateIp(record.address))) {
                return { ok: false, reason: 'download', error: 'تعذر التحقق من عنوان خادم الصورة.' };
            }
        }

        fs.mkdirSync(assetsDir, { recursive: true });
        const filePath = path.join(assetsDir, `${namePrefix}_${guildId}${ext}`);
        const res = await axios.get(attachment.url, {
            responseType: 'arraybuffer',
            timeout: 15000,
            maxRedirects: 0,
            maxContentLength: 8 * 1024 * 1024,
            maxBodyLength: 8 * 1024 * 1024,
            headers: { 'Accept': 'image/*,*/*' }
        });

        const contentType = String(res.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();
        const expectedContentTypes = {
            '.png': 'image/png',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.webp': 'image/webp',
            '.gif': 'image/gif'
        };
        if (contentType !== expectedContentTypes[ext]) {
            return { ok: false, reason: 'invalid', error: 'نوع الصورة لا يطابق امتداد الملف أو أنه غير مدعوم.' };
        }

        const buffer = Buffer.from(res.data);
        const temporaryPath = `${filePath}.${process.pid}.tmp`;
        try {
            fs.writeFileSync(temporaryPath, buffer);
            fs.renameSync(temporaryPath, filePath);
        } finally {
            try { if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath); } catch (_) {}
        }
        return { ok: true, path: filePath };
    } catch (error) {
        console.error('Error saving interactive image:', error);
        return { ok: false, reason: 'download', error: `تعذر تنزيل/حفظ الصورة: ${String(error?.message || error).slice(0, 180)}` };
    }
}

async function sendOrUpdateApplicationPanel(guild, settings) {
    const app = settings.settings.applicationSystem;
    if (!app.requestsChannelId) return { sent: false, error: 'لم يتم تحديد روم الطلبات.' };

    let channel = guild.channels.cache.get(app.requestsChannelId);
    if (!channel) {
        try {
            channel = await guild.channels.fetch(app.requestsChannelId);
        } catch (error) {
            return { sent: false, error: `تعذر جلب روم الطلبات: ${error?.message || error}` };
        }
    }
    if (!channel || !channel.isTextBased?.() || !channel.messages || typeof channel.send !== 'function') {
        return { sent: false, error: 'روم الطلبات المحدد غير متاح أو لا يقبل الرسائل.' };
    }

    const fetchMessageOrNull = async (messageId) => {
        try {
            return await channel.messages.fetch(messageId);
        } catch (error) {
            if (error?.code === 10008 || error?.status === 404) return null;
            throw error;
        }
    };

    const orderEmbed = buildRolesOrderEmbed(guild, settings);
    const components = buildPanelComponents(guild, settings);

    let orderMessage = null;
    if (app.orderMessageId) {
        orderMessage = await fetchMessageOrNull(app.orderMessageId);
    }

    let orderError = null;
    try {
        if (orderMessage) {
            await orderMessage.edit({ embeds: [orderEmbed], components: [] });
        } else {
            const sentOrder = await channel.send({ embeds: [orderEmbed] });
            app.orderMessageId = sentOrder.id;
        }
    } catch (error) {
        orderError = error;
        console.error('Failed to send/update setactive role-order message:', error?.stack || error);
    }

    let persistError = null;
    try {
        savePanelState(settings);
    } catch (error) {
        persistError = error;
        console.error('Failed to persist setactive order message state:', error?.stack || error);
    }

    const payload = { components };
    if (app.panelImagePath && fs.existsSync(app.panelImagePath)) {
        payload.files = [new AttachmentBuilder(app.panelImagePath)];
    } else {
        payload.content = '** Choose Your Active role**';
    }

    let panelMessage = null;
    if (app.panelMessageId) {
        panelMessage = await fetchMessageOrNull(app.panelMessageId);
    }

    if (panelMessage) {
        const editPayload = {
            ...payload,
            // Empty string clears old panel text; do not send null as message content.
            content: payload.files ? '' : payload.content,
            attachments: []
        };
        await panelMessage.edit(editPayload).catch(async () => {
            const sent = await channel.send(payload);
            app.panelMessageId = sent.id;
        });
    } else {
        const sent = await channel.send(payload);
        app.panelMessageId = sent.id;
    }

    try {
        savePanelState(settings);
    } catch (error) {
        persistError = error;
        console.error('Failed to persist setactive panel state:', error?.stack || error);
    }
    return {
        sent: true,
        orderError: orderError?.message || null,
        persistError: persistError?.message || null
    };
}

async function refreshPanelNotice(guild, settings) {
    settings = loadSettings();
    const app = settings.settings.applicationSystem;
    if (!app.enabled) return 'تم حفظ الإعداد، لكن نظام التقديم معطل حالياً.';
    if (!app.requestsChannelId) return 'تم حفظ الإعداد، لكن لم يتم تحديد روم الطلبات بعد.';
    const result = await sendOrUpdateApplicationPanel(guild, settings);
    if (!result.sent) return `تم حفظ الإعداد، لكن تعذر إرسال/تحديث البانل: ${result.error || 'خطأ غير معروف'}`;
    const warnings = [];
    if (result.orderError) warnings.push(`رسالة ترتيب الرولات: ${result.orderError}`);
    if (result.persistError) warnings.push(`حفظ الإعدادات: ${result.persistError}`);
    const validRoleCount = (settings.settings.interactiveRoles || []).filter((id) => guild.roles.cache.has(id)).length;
    if (app.displayType === 'buttons' && validRoleCount > 24) warnings.push('نمط الأزرار يعرض أول 24 رول فقط مع زر الشروط؛ اختر المنيو لعرض حتى 25 رول.');
    return warnings.length
        ? `تم إرسال/تحديث بانل الطلبات مع تحذير: ${warnings.join(' | ').slice(0, 700)}`
        : 'تم إرسال/تحديث بانل الطلبات بنجاح.';
}

module.exports = {
    name: 'setactive',
    description: 'إعداد نظام الرولات التفاعلية',
    async execute(interaction) {
        if (!hasPermission(interaction.member)) {
            return interaction.reply({ content: '**لا تملك صلاحية لاستخدام هذا الأمر.**', ephemeral: true });
        }

        const settings = loadSettings();
        const embed = new EmbedBuilder()
            .setTitle('إعدادات الرولات التفاعلية')
            .setDescription('**اختر الإعداد المطلوب من القائمة**')
            .setColor(colorManager.getColor ? colorManager.getColor() : '#0099ff')
            .setTimestamp();

        await interaction.reply({ embeds: [embed], components: [new ActionRowBuilder().addComponents(buildMainMenu(settings))] });
    }
};

async function handleSetActiveInteraction(interaction) {
    if (!interaction.customId?.startsWith('setactive_')) return;
    if (!hasPermission(interaction.member)) return interaction.reply({ content: '**لا تملك صلاحية.**', ephemeral: true });

    const settings = loadSettings();
    const app = settings.settings.applicationSystem;
    const customId = interaction.customId;

    if (customId === 'setactive_main_menu') {
        const value = interaction.values[0];

        if (value === 'toggle_new_system') {
            app.enabled = !app.enabled;
            if (app.enabled) {
                settings.settings.requestChannel = null;
                settings.settings.exceptions = [];
            }
            saveSettings(settings);
            let txt = app.enabled
                ? '**تم تفعيل نظام التقديم الجديد. تم تعطيل منطق روم الطلبات والاستثناءات القديم بالكامل.**'
                : '**تم تعطيل نظام التقديم الجديد والرجوع للنظام القديم.**';
            if (app.enabled && app.requestsChannelId) {
                txt += `\n${await refreshPanelNotice(interaction.guild, settings)}`;
            }
            return interaction.update({ content: txt, components: getPersistentMenuRows(settings), embeds: [] });
        }

        if (value === 'set_approvers') {
            const roleMenu = new RoleSelectMenuBuilder().setCustomId('setactive_select_approvers').setPlaceholder('اختر رولات المسؤولين').setMinValues(1).setMaxValues(10);
            return interaction.update({ content: '**اختر رولات المسؤولين الذين يحق لهم قبول/رفض الطلبات**', components: [new ActionRowBuilder().addComponents(roleMenu)], embeds: [] });
        }

        if (value === 'set_roles') {
            const roleMenu = new RoleSelectMenuBuilder().setCustomId('setactive_select_interactive_roles').setPlaceholder('اختر الرولات التفاعلية').setMinValues(1).setMaxValues(25);
            return interaction.update({ content: '**اختر الرولات التفاعلية**', components: [new ActionRowBuilder().addComponents(roleMenu)], embeds: [] });
        }

        if (value === 'set_app_requests_channel') {
            if (!app.enabled) return interaction.update({ content: '**يجب تفعيل نظام التقديم الجديد أولاً**', components: [getBackRow()], embeds: [] });
            const channelMenu = new ChannelSelectMenuBuilder().setCustomId('setactive_select_app_requests_channel').setPlaceholder('اختر روم الطلبات').addChannelTypes(ChannelType.GuildText).setMinValues(1).setMaxValues(1);
            return interaction.update({ content: '**اختر روم الطلبات الجديد**', components: [new ActionRowBuilder().addComponents(channelMenu)], embeds: [] });
        }

        if (value === 'set_app_managers_channel') {
            if (!app.enabled) return interaction.update({ content: '**يجب تفعيل نظام التقديم الجديد أولاً**', components: [getBackRow()], embeds: [] });
            const channelMenu = new ChannelSelectMenuBuilder().setCustomId('setactive_select_app_managers_channel').setPlaceholder('اختر روم المسؤولين').addChannelTypes(ChannelType.GuildText).setMinValues(1).setMaxValues(1);
            return interaction.update({ content: '**اختر روم المسؤولين لاستقبال الطلبات**', components: [new ActionRowBuilder().addComponents(channelMenu)], embeds: [] });
        }

        if (value === 'set_display_type') {
            if (!app.enabled) return interaction.update({ content: '**يجب تفعيل نظام التقديم الجديد أولاً**', components: [getBackRow()], embeds: [] });
            const menu = new StringSelectMenuBuilder().setCustomId('setactive_select_display_type').setPlaceholder('اختر طريقة العرض').addOptions([
                { label: 'أزرار', value: 'buttons' },
                { label: 'منيو', value: 'menu' }
            ]);
            return interaction.update({ content: '**اختر طريقة عرض الرولات في روم الطلبات**', components: [new ActionRowBuilder().addComponents(menu)], embeds: [] });
        }

        if (value === 'set_role_conditions') {
            if (!app.enabled) return interaction.update({ content: '**يجب تفعيل نظام التقديم الجديد أولاً**', components: [getBackRow()], embeds: [] });
            const filteredRoles = (settings.settings.interactiveRoles || [])
                .map((roleId) => interaction.guild.roles.cache.get(roleId))
                .filter(Boolean)
                .sort((a, b) => b.position - a.position)
                .slice(0, 25);

            if (!filteredRoles.length) {
                return interaction.update({ content: '**لا توجد رولات تفاعلية محددة حالياً. قم بتحديدها أولاً من خيار الرولات التفاعلية.**', components: getPersistentMenuRows(settings), embeds: [] });
            }

            const roleMenu = new StringSelectMenuBuilder()
                .setCustomId('setactive_pick_condition_role')
                .setPlaceholder('اختر رول تفاعلي لتحديد شروطه')
                .setMinValues(1)
                .setMaxValues(1)
                .addOptions(filteredRoles.map((role) => ({
                    label: role.name.slice(0, 100),
                    value: role.id,
                    description: `تحديد شروط ${role.name}`.slice(0, 100)
                })));
            return interaction.update({ content: '**اختر الرول التفاعلي الذي تريد تعيين شروطه**', components: [new ActionRowBuilder().addComponents(roleMenu), ...getPersistentMenuRows(settings)], embeds: [] });
        }


        if (value === 'set_app_rules') {
            if (!app.enabled) return interaction.update({ content: '**يجب تفعيل نظام التقديم الجديد أولاً**', components: [getBackRow()], embeds: [] });
            const modal = new ModalBuilder().setCustomId('setactive_app_rules_modal').setTitle('قوانين التقديم (اختياري)');
            modal.addComponents(
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('rules_text')
                        .setLabel('اكتب القوانين (اتركه فارغًا للحذف)')
                        .setStyle(TextInputStyle.Paragraph)
                        .setRequired(false)
                        .setPlaceholder('مثال: 1- يمنع التقديم المتكرر خلال 24 ساعة | 2- احترام المسؤولين أثناء المراجعة')
                        .setValue((app.rulesText || '').slice(0, 4000))
                )
            );
            return interaction.showModal(modal);
        }

        if (value === 'show_settings') {
            const embed = new EmbedBuilder()
                .setTitle('الإعدادات الحالية')
                .setColor(colorManager.getColor ? colorManager.getColor() : '#00ff00')
                .addFields(
                    { name: 'المسؤولون', value: (settings.settings.approvers || []).map((id) => `<@&${id}>`).join('\n') || '**لا يوجد**', inline: false },
                    { name: 'الرولات التفاعلية', value: (settings.settings.interactiveRoles || []).map((id) => `<@&${id}>`).join('\n') || '**لا يوجد**', inline: false },
                    { name: 'نظام التقديم الجديد', value: app.enabled ? '**مفعل**' : '**معطل**', inline: true },
                    { name: 'روم الطلبات الجديد', value: app.requestsChannelId ? `<#${app.requestsChannelId}>` : '**غير محدد**', inline: true },
                    { name: 'روم المسؤولين', value: app.managersChannelId ? `<#${app.managersChannelId}>` : '**غير محدد**', inline: true },
                    { name: 'طريقة العرض', value: `**${app.displayType === 'menu' ? 'منيو' : 'أزرار'}**`, inline: true },
                    { name: 'الشروط', value: formatConditionsMap(app.roleConditions, interaction.guild), inline: false },
                    { name: 'قوانين التقديم', value: (app.rulesText || '').trim().slice(0, 1024) || '**لا توجد قوانين**', inline: false }
                );
            return interaction.update({ embeds: [embed], components: [getBackRow()], content: null });
        }
    }

    if (customId === 'setactive_select_approvers') {
        settings.settings.approvers = interaction.values;
        saveSettings(settings);
        return interaction.update({ content: '**تم تحديث رولات المسؤولين بنجاح**', components: getPersistentMenuRows(settings), embeds: [] });
    }

    if (customId === 'setactive_select_interactive_roles') {
        settings.settings.interactiveRoles = interaction.values;
        saveSettings(settings);
        const notice = await refreshPanelNotice(interaction.guild, settings);
        return interaction.update({ content: `**تم تحديث الرولات التفاعلية.**\n${notice}`, components: getPersistentMenuRows(settings), embeds: [] });
    }

    if (customId === 'setactive_select_app_requests_channel') {
        const nextRequestsChannelId = interaction.values[0];
        if (app.requestsChannelId !== nextRequestsChannelId) {
            app.panelMessageId = null;
            app.orderMessageId = null;
        }
        app.requestsChannelId = nextRequestsChannelId;
        saveSettings(settings);
        await interaction.update({ content: `**تم تحديد روم الطلبات: <#${app.requestsChannelId}>**\n**الخطوة التالية: ارفع صورة بانل الطلبات الآن**`, components: getPersistentMenuRows(settings), embeds: [] });
        const imageResult = await awaitImageAndSave(interaction.channel, interaction.user.id, interaction.guild.id, 'request_panel');
        const imagePath = imageResult.ok ? imageResult.path : null;
        if (imagePath) {
            app.panelImagePath = imagePath;
        }
        try {
            const latestSettings = loadSettings();
            const latestApp = latestSettings.settings.applicationSystem;
            if (latestApp.requestsChannelId !== nextRequestsChannelId) {
                return interaction.followUp({ content: '**تغير روم الطلبات أثناء انتظار الصورة؛ لم أرسل البانل إلى الروم القديم. أعد تحديد الروم.**', ephemeral: true });
            }
            if (imagePath) latestApp.panelImagePath = imagePath;
            const result = await sendOrUpdateApplicationPanel(interaction.guild, latestSettings);
            let message = result.sent
                ? (imagePath ? '**تم حفظ الصورة وإرسال/تحديث بانل الطلبات في الروم المحدد.**' : imageResult.reason === 'timeout'
                    ? '**انتهت مهلة الصورة؛ تم إرسال/تحديث البانل دون صورة جديدة.**'
                    : `**تعذر استخدام الصورة: ${imageResult.error || 'خطأ غير معروف'} تم إرسال/تحديث البانل دون صورة جديدة.**`)
                : `**تعذر إرسال بانل الطلبات: ${result.error || 'تحقق من الروم المحدد.'}**`;
            if (result.sent && result.orderError) message += `\n**تعذر تحديث رسالة ترتيب الرولات، لكن تم إرسال البانل:** ${String(result.orderError).slice(0, 250)}`;
            if (result.sent && result.persistError) message += `\n**تحذير: أُرسل البانل لكن تعذر حفظ الإعدادات:** ${String(result.persistError).slice(0, 220)}`;
            const validRoleCount = (latestSettings.settings.interactiveRoles || []).filter((id) => interaction.guild.roles.cache.has(id)).length;
            if (result.sent && latestApp.displayType === 'buttons' && validRoleCount > 24) message += '\n**تنبيه: نمط الأزرار يعرض أول 24 رول فقط؛ اختر المنيو لعرض حتى 25 رول.**';
            await interaction.followUp({ content: message, ephemeral: true });
        } catch (error) {
            console.error('Failed to send setactive application panel:', error?.stack || error);
            const detail = describeDeliveryError(error);
            await interaction.followUp({ content: `**تعذر إرسال/تحديث بانل الطلبات.** تحقق من صلاحيات القناة إذا كان الخطأ متعلقًا بها، وتفاصيل الخطأ:\n\`${detail}\``, ephemeral: true }).catch(() => {});
        }
        return;
    }

    if (customId === 'setactive_select_app_managers_channel') {
        const selectedManagersChannelId = interaction.values[0];
        app.managersChannelId = selectedManagersChannelId;
        saveSettings(settings);
        await interaction.update({ content: `**تم تحديد روم المسؤولين: <#${app.managersChannelId}>**\n**الخطوة التالية: ارفع صورة خط روم المسؤولين الآن**`, components: getPersistentMenuRows(settings), embeds: [] });
        const imageResult = await awaitImageAndSave(interaction.channel, interaction.user.id, interaction.guild.id, 'managers_panel');
        const imagePath = imageResult.ok ? imageResult.path : null;
        const latestSettings = loadSettings();
        const latestApp = latestSettings.settings.applicationSystem;
        if (latestApp.managersChannelId !== selectedManagersChannelId) {
            return interaction.followUp({ content: '**تغير روم المسؤولين أثناء انتظار الصورة؛ لم أرسل الصورة إلى الروم القديم. أعد تحديد الروم.**', ephemeral: true });
        }
        if (imagePath) {
            latestApp.managersImagePath = imagePath;
            saveSettings(latestSettings);
        }
        const managersChannel = interaction.guild.channels.cache.get(latestApp.managersChannelId)
            || await interaction.guild.channels.fetch(latestApp.managersChannelId).catch(() => null);
        if (!managersChannel) {
            return interaction.followUp({ content: imagePath
                ? '**تعذر العثور على روم المسؤولين المحدد؛ تم حفظ الصورة دون إرسالها.**'
                : '**تعذر الوصول إلى روم المسؤولين المحدد؛ لم يتم إرسال أي صورة.**', ephemeral: true });
        }
        if (imagePath && managersChannel) {
            const embed = new EmbedBuilder().setTitle('تهيئة روم المسؤولين').setDescription('**تم حفظ صورة الخط الخاصة بطلبات الرولات التفاعلية**').setColor(colorManager.getColor ? colorManager.getColor() : '#0099ff');
            await managersChannel.send({ embeds: [embed], files: [new AttachmentBuilder(imagePath)] });
        }
        const managersResult = imagePath
            ? '**تم حفظ صورة روم المسؤولين وإرسالها.**'
            : imageResult.reason === 'timeout'
                ? '**انتهت مهلة الصورة؛ تم تحديد روم المسؤولين دون صورة.**'
                : `**تعذر استخدام صورة روم المسؤولين: ${imageResult.error || 'خطأ غير معروف'}**`;
        await interaction.followUp({ content: managersResult, ephemeral: true });
        return;
    }

    if (customId === 'setactive_select_display_type') {
        app.displayType = interaction.values[0] === 'menu' ? 'menu' : 'buttons';
        const modal = new ModalBuilder().setCustomId('setactive_display_emoji_modal').setTitle('إيموجي العرض');
        modal.addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('button_emoji').setLabel('إيموجي الأزرار (اختياري)').setStyle(TextInputStyle.Short).setRequired(false).setValue((app.defaultButtonEmoji || '').slice(0, 100))
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('menu_emoji').setLabel('إيموجي المنيو (اختياري)').setStyle(TextInputStyle.Short).setRequired(false).setValue((app.defaultMenuEmoji || '').slice(0, 100))
            )
        );
        saveSettings(settings);
        return interaction.showModal(modal);
    }

    if (customId === 'setactive_pick_condition_role') {
        const roleId = interaction.values[0];
        const current = app.roleConditions?.[roleId] || {};
        const modal = new ModalBuilder().setCustomId(`setactive_role_cond_modal_${roleId}`).setTitle('شروط التقديم للرول');
        modal.addComponents(
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('messages_required').setLabel('عدد الرسائل المطلوبة (اختياري)').setStyle(TextInputStyle.Short).setRequired(false).setPlaceholder('مثال: 100').setValue(String(current.messagesRequired || '').slice(0, 100))),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('hours_required').setLabel('عدد ساعات الفويس المطلوبة (اختياري)').setStyle(TextInputStyle.Short).setRequired(false).setPlaceholder('مثال: 20').setValue(String(current.voiceHoursRequired || '').slice(0, 100))),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('account_age_days').setLabel('عمر الحساب بالأيام (اختياري)').setStyle(TextInputStyle.Short).setRequired(false).setPlaceholder('مثال: 30').setValue(String(current.accountAgeDays || '').slice(0, 100)))
        );
        return interaction.showModal(modal);
    }

    if (customId === 'setactive_back') {
        const embed = new EmbedBuilder()
            .setTitle('إعدادات الرولات التفاعلية')
            .setDescription('**اختر الإعداد المطلوب من القائمة**')
            .setColor(colorManager.getColor ? colorManager.getColor() : '#0099ff');
        return interaction.update({ embeds: [embed], components: [getMainMenuRow(settings)], content: null });
    }

    if (interaction.isModalSubmit() && customId === 'setactive_display_emoji_modal') {
        app.defaultButtonEmoji = interaction.fields.getTextInputValue('button_emoji').trim() || null;
        app.defaultMenuEmoji = interaction.fields.getTextInputValue('menu_emoji').trim() || null;
        saveSettings(settings);
        const notice = await refreshPanelNotice(interaction.guild, settings);
        return interaction.reply({ content: `**تم تحديث طريقة العرض والإيموجي.**\n${notice}`, components: getPersistentMenuRows(settings), ephemeral: true });
    }


    if (interaction.isModalSubmit() && customId === 'setactive_app_rules_modal') {
        const rulesText = interaction.fields.getTextInputValue('rules_text').trim();
        app.rulesText = rulesText;
        saveSettings(settings);
        const notice = await refreshPanelNotice(interaction.guild, settings);
        return interaction.reply({
            content: `${rulesText ? '**تم حفظ قوانين التقديم.**' : '**تم حذف قوانين التقديم.**'}\n${notice}`,
            components: getPersistentMenuRows(settings),
            ephemeral: true
        });
    }

    if (interaction.isModalSubmit() && customId.startsWith('setactive_role_cond_modal_')) {
        const roleId = customId.replace('setactive_role_cond_modal_', '');
        const messagesRequired = Math.max(0, parseInt(interaction.fields.getTextInputValue('messages_required'), 10) || 0);
        const hoursRequired = Math.max(0, parseInt(interaction.fields.getTextInputValue('hours_required'), 10) || 0);
        const accountAgeDays = Math.max(0, parseInt(interaction.fields.getTextInputValue('account_age_days') || '0', 10) || 0);

        app.roleConditions[roleId] = {
            messagesRequired,
            voiceHoursRequired: hoursRequired,
            accountAgeDays
        };
        saveSettings(settings);
        return interaction.reply({ content: `**تم حفظ شروط الرول <@&${roleId}>**\nالرسائل: **${messagesRequired}**\nالساعات: **${hoursRequired}**\nعمر الحساب: **${accountAgeDays > 0 ? `${accountAgeDays} يوم` : 'غير مطلوب'}**`, components: getPersistentMenuRows(settings), ephemeral: true });
    }
}

module.exports.handleSetActiveInteraction = handleSetActiveInteraction;
