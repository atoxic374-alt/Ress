const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  RoleSelectMenuBuilder,
  StringSelectMenuBuilder,
  ActivityType,
  PermissionsBitField
} = require('discord.js');
const colorManager = require('../utils/colorManager.js');

const PAGE_SIZE = 10;

async function runWithConcurrency(items, concurrency, task) {
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      await task(items[index]);
    }
  }));
}

module.exports = {
  name: 'bots',
  aliases: ['bot'],
  async execute(message, args, { BOT_OWNERS = [] } = {}) {
    if (!message.guild) return;

    if (global.reloadBotOwners) global.reloadBotOwners();
    const currentOwners = Array.isArray(global.BOT_OWNERS)
      ? global.BOT_OWNERS
      : (Array.isArray(BOT_OWNERS) ? BOT_OWNERS : []);
    const isOwner = typeof global.isBotOwner === 'function'
      ? global.isBotOwner(message.member)
      : currentOwners.includes(message.author.id);
    if (!isOwner) {
      return message.reply('**❌ هذا الأمر متاح لأونرات البوت فقط.**');
    }

    const guild = message.guild;
    const actor = message.member;
    const me = guild.members.me;
    const flags = PermissionsBitField.Flags;

    if (!actor.permissions.has(flags.ManageGuild) && !actor.permissions.has(flags.Administrator)) {
      return message.reply('**❌ تحتاج صلاحية إدارة السيرفر لاستخدام هذا الأمر.**');
    }
    const bots = await guild.members.fetch().then(members => members.filter(member => member.user.bot)).catch(() => null);
    if (!bots) return message.reply('**❌ تعذّر جلب أعضاء السيرفر. تحقق من صلاحية Server Members Intent.**');

    const embed = colorManager.createEmbed()
      .setTitle('Bots : Control Panel')
      .setDescription('**Choose an action :**\n\n**Add :** Add a role to all bots. Members who already have it are skipped.\n\n**Remove :** Remove a role from all bots. Members who do not have it are skipped.\n\n**Online :** Browse online bots, search, select and kick.\n\n**Offline :** Browse offline bots, search, select and kick.');

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('bots_add').setLabel('Add').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId('bots_remove').setLabel('Remove').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId('bots_online').setLabel('Online').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('bots_offline').setLabel('Offline').setStyle(ButtonStyle.Secondary)
    );
    const panel = await message.reply({ embeds: [embed], components: [row] });
    const collector = panel.createMessageComponentCollector({
      time: 300000,
      filter: interaction => interaction.user.id === message.author.id
    });

    collector.on('collect', async interaction => {
      try {
        if (interaction.customId === 'bots_add' || interaction.customId === 'bots_remove') {
          const action = interaction.customId === 'bots_add' ? 'add' : 'remove';
          if (!actor.permissions.has(flags.ManageRoles) && !actor.permissions.has(flags.Administrator)) {
            return interaction.reply({ content: '**❌ تحتاج صلاحية إدارة الرولات لهذا الإجراء.**', ephemeral: true });
          }
          if (!me?.permissions.has(flags.ManageRoles)) {
            return interaction.reply({ content: '**❌ البوت يحتاج صلاحية إدارة الرولات.**', ephemeral: true });
          }
          const roleRow = new ActionRowBuilder().addComponents(
            new RoleSelectMenuBuilder()
              .setCustomId(`bots_role_${action}`)
              .setPlaceholder(action === 'add' ? 'Select a role to add to bots' : 'Select a role to remove from bots')
              .setMinValues(1)
              .setMaxValues(1)
          );
          await interaction.reply({ content: `**${action === 'add' ? 'Add' : 'Remove'} : اختر الرول المطلوب.**`, components: [roleRow], ephemeral: true });
          const rolePrompt = await interaction.fetchReply();
          const selection = await rolePrompt.awaitMessageComponent({
            time: 60000,
            filter: component => component.user.id === interaction.user.id && component.customId === `bots_role_${action}`
          }).catch(() => null);
          if (!selection) return interaction.editReply({ content: '**انتهت مهلة اختيار الرول.**', components: [] }).catch(() => {});
          await selection.deferUpdate();
          const role = await guild.roles.fetch(selection.values[0]).catch(() => null);
          if (!role) return interaction.editReply({ content: '**❌ الرول غير موجود.**', components: [] }).catch(() => {});
          if (role.position >= me.roles.highest.position || (guild.ownerId !== actor.id && role.position >= actor.roles.highest.position)) {
            return interaction.editReply({ content: '**❌ لا يمكن تعديل رول أعلى من أو مساوٍ لأعلى رول لديك أو لدى البوت.**', components: [] }).catch(() => {});
          }
          let changed = 0;
          let skipped = 0;
          let failed = 0;
          const freshMembers = await guild.members.fetch().catch(() => null);
          if (!freshMembers) {
            return interaction.editReply({ content: '**❌ تعذّر تحديث قائمة البوتات. لم يتم تغيير أي رول.**', components: [] }).catch(() => {});
          }
          const currentBots = [...freshMembers.values()].filter(member => member.user.bot);
          await runWithConcurrency(currentBots, 4, async botMember => {
            const hasRole = botMember.roles.cache.has(role.id);
            if ((action === 'add' && hasRole) || (action === 'remove' && !hasRole)) {
              skipped++;
              return;
            }
            try {
              if (action === 'add') await botMember.roles.add(role, `Bots ${action} by ${message.author.tag}`);
              else await botMember.roles.remove(role, `Bots ${action} by ${message.author.tag}`);
              changed++;
            } catch { failed++; }
          });
          return interaction.editReply({
            content: `**${action === 'add' ? 'Add' : 'Remove'} : Complete**\n\n**Role :** <@&${role.id}>\n**Updated :** ${changed}\n**Skipped :** ${skipped}\n**Failed :** ${failed}`,
            components: []
          }).catch(() => {});
        }

        if (interaction.customId === 'bots_online' || interaction.customId === 'bots_offline') {
          if ((!actor.permissions.has(flags.KickMembers) && !actor.permissions.has(flags.Administrator)) || !me?.permissions.has(flags.KickMembers)) {
            return interaction.reply({ content: '**❌ تحتاج أنت والبوت صلاحية طرد الأعضاء لهذا الإجراء.**', ephemeral: true });
          }
          const online = interaction.customId === 'bots_online';
          let search = '';
          let page = 0;
          let selected = new Set();
          const base = [...bots.values()].filter(member => {
            const status = member.presence?.status;
            const isStreaming = member.presence?.activities?.some(activity => activity.type === ActivityType.Streaming) ?? false;
            const isOnline = isStreaming || ['online', 'idle', 'dnd'].includes(status);
            const isOffline = !isStreaming && (!status || status === 'offline');
            return (online ? isOnline : isOffline) && member.id !== guild.ownerId &&
              member.roles.highest.position < me.roles.highest.position;
          });
          const eligible = member => member.id !== guild.ownerId &&
            member.roles.highest.position < me.roles.highest.position;

          const render = () => {
            const filtered = base.filter(member => `${member.user.username} ${member.user.tag} ${member.id}`.toLowerCase().includes(search.toLowerCase()));
            const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
            page = Math.max(0, Math.min(page, pages - 1));
            const visible = filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
            const description = visible.length
              ? visible.map((member, index) => `**${page * PAGE_SIZE + index + 1}.** ${member} — \`${member.user.tag}\`${eligible(member) ? '' : ' **(غير قابل للطرد بسبب ترتيب الرولات)**'}`).join('\n')
              : '**لا توجد بوتات مطابقة.**';
            const listEmbed = colorManager.createEmbed()
              .setTitle(`Bots : ${online ? 'Online' : 'Offline'}`)
              .setDescription(`**Status :** ${online ? 'Online' : 'Offline'}\n**Page :** ${page + 1} / ${pages}\n**Total :** ${filtered.length}\n**Search :** ${search || 'None'}\n\n${description}\n\n**Select bots, then press Kick. Confirmation is required.**`);
            const components = [];
            const choices = visible.filter(eligible);
            if (choices.length) components.push(new ActionRowBuilder().addComponents(
              new StringSelectMenuBuilder().setCustomId('bots_select').setPlaceholder('Select bots to kick')
                .setMinValues(0).setMaxValues(choices.length)
                .addOptions(choices.map(member => ({ label: member.user.username.slice(0, 100), value: member.id, description: member.user.tag.slice(0, 100) })))
            ));
            components.push(new ActionRowBuilder().addComponents(
              new ButtonBuilder().setCustomId('bots_prev').setLabel('Previous').setStyle(ButtonStyle.Secondary).setDisabled(page <= 0),
              new ButtonBuilder().setCustomId('bots_next').setLabel('Next').setStyle(ButtonStyle.Secondary).setDisabled(page >= pages - 1),
              new ButtonBuilder().setCustomId('bots_search').setLabel('Search').setStyle(ButtonStyle.Primary),
              new ButtonBuilder().setCustomId('bots_kick').setLabel(`Kick (${selected.size})`).setStyle(ButtonStyle.Danger).setDisabled(selected.size === 0)
            ));
            return { embeds: [listEmbed], components };
          };

          await interaction.update(render());
          const listCollector = panel.createMessageComponentCollector({
            time: 180000,
            filter: i => i.user.id === message.author.id && ['bots_select', 'bots_prev', 'bots_next', 'bots_search', 'bots_kick', 'bots_confirm', 'bots_cancel'].includes(i.customId)
          });
          listCollector.on('collect', async i => {
            if (i.customId === 'bots_select') {
              selected = new Set(i.values);
              return i.update(render()).catch(() => {});
            }
            if (i.customId === 'bots_prev' || i.customId === 'bots_next') {
              page += i.customId === 'bots_prev' ? -1 : 1;
              return i.update(render()).catch(() => {});
            }
            if (i.customId === 'bots_search') {
              const modal = new ModalBuilder().setCustomId('bots_search_modal').setTitle('Search Bots');
              modal.addComponents(new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('query').setLabel('Bot name or ID').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(100)
              ));
              await i.showModal(modal);
              const submitted = await i.awaitModalSubmit({ time: 60000, filter: m => m.user.id === message.author.id && m.customId === 'bots_search_modal' }).catch(() => null);
              if (submitted) {
                search = submitted.fields.getTextInputValue('query').trim();
                page = 0;
                selected.clear();
                await submitted.update(render()).catch(() => {});
              }
              return;
            }
            if (i.customId === 'bots_kick') {
              const valid = [...selected].filter(id => {
                const member = bots.get(id);
                return member && eligible(member) && member.kickable;
              });
              if (!valid.length) {
                selected.clear();
                return i.update(render()).catch(() => {});
              }
              const confirmRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('bots_confirm').setLabel(`Confirm Kick (${valid.length})`).setStyle(ButtonStyle.Danger),
                new ButtonBuilder().setCustomId('bots_cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary)
              );
              return i.update({ content: `**Confirm Kick :**\n${valid.map(id => `<@${id}>`).join('\n')}\n\n**This action cannot be undone.**`, embeds: [], components: [confirmRow] }).catch(() => {});
            }
            if (i.customId === 'bots_cancel') {
              selected.clear();
              return i.update({ content: '**Kick cancelled.**', ...render() }).catch(() => {});
            }
            if (i.customId === 'bots_confirm') {
              await i.deferUpdate();
              let kicked = 0;
              let skipped = 0;
              await runWithConcurrency([...selected], 2, async id => {
                const member = await guild.members.fetch(id).catch(() => null);
                if (!member || !member.user.bot || !eligible(member) || !member.kickable) { skipped++; return; }
                try { await member.kick(`Bots command by ${message.author.tag}`); kicked++; } catch { skipped++; }
              });
              selected.clear();
              listCollector.stop('completed');
              return panel.edit({ content: `**Kick Complete :**\n\n**Kicked :** ${kicked}\n**Skipped / Failed :** ${skipped}`, embeds: [], components: [] }).catch(() => {});
            }
          });
          listCollector.on('end', (_, reason) => {
            if (reason !== 'completed') panel.edit({ components: [] }).catch(() => {});
          });
        }
      } catch (error) {
        console.error('[Bots command]', error);
        const text = '**❌ حدث خطأ أثناء تنفيذ العملية. تحقق من صلاحيات البوت وحاول مجدداً.**';
        if (interaction.deferred || interaction.replied) await interaction.followUp({ content: text, ephemeral: true }).catch(() => {});
        else await interaction.reply({ content: text, ephemeral: true }).catch(() => {});
      }
    });
    collector.on('end', () => panel.edit({ components: [] }).catch(() => {}));
  }
};
