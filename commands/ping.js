const colorManager = require('../utils/colorManager');

function latencyLabel(value) {
    if (value < 100) return 'Perfect';
    if (value < 200) return '80%';
    if (value < 350) return '60%';
    if (value < 600) return '40%';
    return 'nice';
}

function latencyIcon(value) {
    if (value < 200) return '🟢';
    if (value < 500) return '🟡';
    return '🔴';
}

function formatUptime(milliseconds) {
    const totalSeconds = Math.floor(milliseconds / 1000);
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const parts = [];
    if (days) parts.push(`${days}d`);
    if (hours) parts.push(`${hours}h`);
    if (minutes) parts.push(`${minutes}m`);
    if (!parts.length || seconds) parts.push(`${seconds}s`);
    return parts.join(' , ');
}

function formatPing(value) {
    return Number.isFinite(value) && value >= 0 ? `${Math.round(value)}ms` : 'جارٍ القياس';
}

module.exports = {
    name: 'ping',
    aliases: ['بنق', 'latency'],
    async execute(message, args, { client }) {
        if (!message.guild) return;

        const startedAt = Date.now();
        const guild = message.guild;
        const guildIcon = guild.iconURL({ dynamic: true, size: 256 }) || undefined;
        const initialEmbed = colorManager.createEmbed()
            .setAuthor({ name: guild.name, iconURL: guildIcon })
            .setTitle('Check the Ping')
            .setDescription('جاري قياس زمن الاستجابة...')
            .setThumbnail(guildIcon)
            .setFooter({ text: `By : ${message.author.tag}` })
            .setTimestamp();

        const reply = await message.reply({ embeds: [initialEmbed], allowedMentions: { repliedUser: false } });
        const responseLatency = Date.now() - startedAt;
        const websocketPing = Number(client.ws?.ping);
        const websocketValue = Number.isFinite(websocketPing) && websocketPing >= 0 ? websocketPing : responseLatency;
        const uptime = formatUptime(client.uptime || 0);

        const embed = colorManager.createEmbed()
            .setAuthor({ name: guild.name, iconURL: guildIcon })
            .setTitle('Ping Status')
            .setDescription('**الاتصال يعمل بشكل طبيعي**')
            .setThumbnail(guildIcon)
            .addFields(
                {
                    name: 'Ping bot',
                    value: `${latencyIcon(responseLatency)} **${formatPing(responseLatency)}**\n${latencyLabel(responseLatency)}`,
                    inline: true
                },
                {
                    name: 'Ping Discord API',
                    value: `${latencyIcon(websocketValue)} **${formatPing(websocketValue)}**\n${latencyLabel(websocketValue)}`,
                    inline: true
                },
                {
                    name: 'Uptime',
                    value: `**${uptime}**`,
                    inline: true
                },
                {
                    name: ' Status',
                    value: 'online',
                    inline: true
                },
                {
                    name: 'Server',
                    value: `**${guild.name}**\n\`${guild.id}\``,
                    inline: true
                },
                {
                    name: 'Bot',
                    value: client.user ? `**${client.user.tag}**\n\`${client.user.id}\`` : 'غير متوفر',
                    inline: true
                }
            )
            .setFooter({ text: `Status in : ${new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Riyadh' })}` })
            .setTimestamp();

        await reply.edit({ embeds: [embed] });
    }
};
