const {
    ActionRowBuilder,
    ContainerBuilder,
    MessageFlags,
    SectionBuilder,
    SeparatorBuilder,
    SeparatorSpacingSize,
    TextDisplayBuilder,
    ThumbnailBuilder
} = require('discord.js');
const colorManager = require('./colorManager.js');

const COLORS = { danger: '#ed4245', success: '#57f287', warning: '#fee75c' };
const LINE = Symbol('line');
const GAP = Symbol('gap');

const row = (label, value) => `**${label} :** ${value}`;
const text = (content) => new TextDisplayBuilder().setContent(String(content).slice(0, 3000));

// يبني رسالة Components V2 من عناصر مرتبة: نص، LINE لخط فاصل، GAP لمسافة، أو صف أزرار/قائمة.
// العناصر الفارغة (null/false) تُتجاهل حتى تظهر الأقسام عند الحاجة فقط.
function buildPanel({ title, subtitle, color, thumbnail, blocks = [] }) {
    const accent = COLORS[color] || colorManager.getCurrentColor();
    const container = new ContainerBuilder().setAccentColor(Number.parseInt(accent.slice(1), 16));
    const heading = text(`## ${title}${subtitle ? `\n${subtitle}` : ''}`);
    if (thumbnail) {
        container.addSectionComponents(new SectionBuilder()
            .addTextDisplayComponents(heading)
            .setThumbnailAccessory(new ThumbnailBuilder().setURL(thumbnail)));
    } else {
        container.addTextDisplayComponents(heading);
    }
    for (const block of blocks) {
        if (!block) continue;
        if (block === LINE || block === GAP) {
            container.addSeparatorComponents(new SeparatorBuilder()
                .setDivider(block === LINE)
                .setSpacing(block === LINE ? SeparatorSpacingSize.Large : SeparatorSpacingSize.Small));
        } else if (block instanceof ActionRowBuilder) {
            container.addActionRowComponents(block);
        } else {
            container.addTextDisplayComponents(text(block));
        }
    }
    return { flags: MessageFlags.IsComponentsV2, components: [container], allowedMentions: { parse: [] } };
}

// أول العناصر فقط ثم عدد الباقي، حتى لا تطول القائمة.
function shortList(items, limit = 10) {
    if (items.length === 0) return 'لا يوجد';
    return `${items.slice(0, limit).join('  ')}${items.length > limit ? `  **+${items.length - limit}**` : ''}`;
}

module.exports = { GAP, LINE, buildPanel, row, shortList };
