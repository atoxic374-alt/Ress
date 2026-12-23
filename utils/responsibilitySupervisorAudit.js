const colorManager = require('./colorManager.js');
const { dbManager } = require('./database.js');
const { getGuildSupervisorsSnapshot } = require('./responsibilitySupervisors.js');
const { normalizeResponsibilitiesMap } = require('./responsibilitiesStore.js');

const AUDIT_INTERVAL_MS = 15 * 60 * 1000;
const runningAudits = new WeakSet();
const auditIntervals = new WeakMap();

function getResponsibilityRoleIds(config = {}) {
  const ids = [];
  if (config.roleId) ids.push(String(config.roleId));
  if (Array.isArray(config.roles)) ids.push(...config.roles.map(String));
  return [...new Set(ids.filter(id => /^\d{16,20}$/.test(id)))];
}

function getThumbnailUrl(member, client, actor) {
  for (const candidate of [actor, client?.user, member?.user]) {
    try {
      const url = candidate?.displayAvatarURL?.({ extension: 'png', size: 128 });
      if (url) return url;
    } catch (_) {}
  }
  return null;
}

function createSupervisorNotificationEmbed({ member, client, guild, responsibilityName, action, actor, removedResponsible = false }) {
  let description;
  let title;

  if (action === 'added') {
    title = 'تم تحديث الإشراف';
    description = `**تم تعيينك مشرفًا على مسؤولية : ${responsibilityName}** في سيرفر **${guild.name}**.`;
    if (removedResponsible) {
      description += '\n**ولمنع تعارض الصلاحيات، تمت إزالتك من صفة المسؤول عن المسؤولية نفسها.**';
    }
  } else if (action === 'responsibility-removed') {
    title = 'تم تحديث مسؤوليتك';
    description = `**تمت إزالة مسؤوليتك عن مسؤولية : ${responsibilityName}** لأنك مشرف عليها في سيرفر **${guild.name}**.`;
  } else if (action === 'supervisor-removed-after-responsible-add') {
    title = 'تم تحديث الإشراف';
    description = `**تمت إزالة إشرافك عن مسؤولية : ${responsibilityName}** في سيرفر **${guild.name}**، وذلك بعد إضافتك كمسؤول عنها.`;
  } else {
    title = 'تم تحديث الإشراف';
    description = `**تمت إزالة إشرافك عن مسؤولية : ${responsibilityName}** في سيرفر **${guild.name}**.`;
  }

  const embed = colorManager.createEmbed()
    .setTitle(title)
    .setDescription(description)
    .setTimestamp()
    .setFooter({ text: 'إشعار نظام المسؤوليات' });
  const thumbnail = getThumbnailUrl(member, client, actor);
  if (thumbnail) embed.setThumbnail(thumbnail);
  return embed;
}

async function sendSupervisorNotification(member, details) {
  if (!member?.send) return false;
  try {
    const embed = createSupervisorNotificationEmbed({ member, ...details });
    await member.send({ embeds: [embed] });
    return true;
  } catch (error) {
    console.warn(`تعذر إرسال إشعار الإشراف بالخاص للعضو ${member.id}: ${error.code || error.message}`);
    return false;
  }
}

async function removeObsoleteResponsibilityRoles(member, responsibilityName, removedConfig, responsibilities, protectedSupervisorRoleIds = []) {
  if (!member?.roles?.cache || !member.roles.remove) return [];
  const protectedRoles = new Set(protectedSupervisorRoleIds.map(String));
  const roleIds = getResponsibilityRoleIds(removedConfig);
  const removedRoleIds = [];

  for (const roleId of roleIds) {
    if (protectedRoles.has(roleId)) continue;
    const stillRequired = Object.entries(responsibilities || {}).some(([otherName, otherConfig]) => {
      if (otherName === responsibilityName) return false;
      const assigned = Array.isArray(otherConfig?.responsibles)
        && otherConfig.responsibles.map(String).includes(String(member.id));
      return assigned && getResponsibilityRoleIds(otherConfig).includes(roleId);
    });
    if (stillRequired || !member.roles.cache.has(roleId)) continue;
    try {
      await member.roles.remove(roleId, `إزالة تعارض إشراف/مسؤولية: ${responsibilityName}`);
      removedRoleIds.push(roleId);
    } catch (error) {
      console.warn(`تعذر إزالة رول المسؤولية ${roleId} من ${member.id}: ${error.code || error.message}`);
    }
  }
  return removedRoleIds;
}

async function auditSupervisorConflicts(client, source = 'periodic') {
  if (!client?.guilds?.cache || runningAudits.has(client)) return { removed: 0, skipped: true };
  runningAudits.add(client);
  let removedCount = 0;
  const changedGuildIds = new Set();

  try {
    const rawResponsibilities = await dbManager.getResponsibilities();
    const responsibilities = normalizeResponsibilitiesMap(rawResponsibilities);
    if (!Object.keys(responsibilities).length) return { removed: 0, skipped: false };
    global.responsibilities = responsibilities;

    for (const guild of client.guilds.cache.values()) {
      try {
        const supervisorsByResponsibility = getGuildSupervisorsSnapshot(guild.id);
        const protectedSupervisorRoleIds = [...new Set(
          Object.values(supervisorsByResponsibility).flatMap(entry => entry.roleIds || [])
        )];
        const memberCache = new Map();
        const getMember = async userId => {
          const id = String(userId);
          if (!memberCache.has(id)) {
            memberCache.set(id, await guild.members.fetch(id).catch(() => null));
          }
          return memberCache.get(id);
        };

        for (const [responsibilityName, config] of Object.entries(responsibilities)) {
          const assigned = Array.isArray(config.responsibles) ? config.responsibles.map(String) : [];
          if (!assigned.length) continue;
          const supervisorConfig = supervisorsByResponsibility[responsibilityName] || { userIds: [], roleIds: [] };
          const directSupervisorIds = new Set((supervisorConfig.userIds || []).map(String));
          const supervisorRoleIds = (supervisorConfig.roleIds || []).map(String);
          if (!directSupervisorIds.size && !supervisorRoleIds.length) continue;

          const conflicts = [];
          for (const userId of assigned) {
            if (directSupervisorIds.has(userId)) {
              conflicts.push(userId);
              continue;
            }
            if (supervisorRoleIds.length) {
              const member = await getMember(userId);
              if (member && supervisorRoleIds.some(roleId => member.roles.cache.has(roleId))) {
                conflicts.push(userId);
              }
            }
          }
          if (!conflicts.length) continue;

          const conflictSet = new Set(conflicts);
          const nextConfig = {
            ...config,
            responsibles: assigned.filter(userId => !conflictSet.has(userId))
          };
          const saved = await dbManager.updateResponsibility(responsibilityName, nextConfig);
          if (!saved) {
            console.error(`تعذر حفظ تنظيف تعارض الإشراف في ${responsibilityName} (${source}).`);
            continue;
          }

          responsibilities[responsibilityName] = nextConfig;
          global.responsibilities = responsibilities;
          changedGuildIds.add(guild.id);
          removedCount += conflicts.length;

          for (const userId of conflicts) {
            const member = await getMember(userId);
            if (!member) {
              console.warn(`تمت إزالة إسناد ${responsibilityName} للعضو ${userId} لكنه لم يعد موجودًا في ${guild.name} لإشعاره.`);
              continue;
            }
            await removeObsoleteResponsibilityRoles(
              member,
              responsibilityName,
              config,
              responsibilities,
              protectedSupervisorRoleIds
            );
            await sendSupervisorNotification(member, {
              client,
              guild,
              responsibilityName,
              action: 'responsibility-removed'
            });
          }
        }
      } catch (guildError) {
        console.error(`خطأ في فحص تعارض المشرفين في ${guild.name}:`, guildError);
      }
    }

    for (const guildId of changedGuildIds) {
      try {
        const respCommand = client.commands?.get('resp') || require('../commands/resp.js');
        if (typeof respCommand.updateEmbedMessage === 'function') {
          await respCommand.updateEmbedMessage(client, guildId);
        }
      } catch (error) {
        console.error(`تعذر تحديث رسالة المسؤوليات بعد فحص التعارض في ${guildId}:`, error.message || error);
      }
    }

    if (removedCount) {
      console.log(`✅ فحص تعارضات الإشراف (${source}): أزيل إسناد ${removedCount} مسؤولية متعارضة.`);
    } else {
      console.log(`✅ فحص تعارضات الإشراف (${source}): لا توجد تعارضات.`);
    }
    return { removed: removedCount, skipped: false };
  } catch (error) {
    console.error(`❌ فشل فحص تعارضات الإشراف (${source}):`, error);
    return { removed: removedCount, skipped: false, error };
  } finally {
    runningAudits.delete(client);
  }
}

async function startSupervisorConflictAudit(client) {
  if (!client?.guilds?.cache || auditIntervals.has(client)) return auditIntervals.get(client) || null;
  await auditSupervisorConflicts(client, 'startup');
  const interval = setInterval(() => {
    auditSupervisorConflicts(client, 'periodic').catch(error => {
      console.error('❌ تعذر إكمال الفحص الدوري لتعارضات الإشراف:', error);
    });
  }, AUDIT_INTERVAL_MS);
  interval.unref?.();
  auditIntervals.set(client, interval);
  return interval;
}

module.exports = {
  AUDIT_INTERVAL_MS,
  createSupervisorNotificationEmbed,
  sendSupervisorNotification,
  removeObsoleteResponsibilityRoles,
  auditSupervisorConflicts,
  startSupervisorConflictAudit
};
