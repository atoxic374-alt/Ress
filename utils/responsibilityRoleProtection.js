const { normalizeDiscordId } = require('./mentions');

function normalizeResponsibilityRoleId(value) {
  const raw = typeof value === 'object' && value !== null
    ? (value.id ?? value.roleId ?? value.role_id)
    : value;
  if (raw === null || raw === undefined) return null;

  const text = String(raw).trim();
  const mention = text.match(/^<@&(\d{17,20})>$/);
  const id = mention ? mention[1] : text;
  return /^\d{17,20}$/.test(id) ? id : null;
}

function buildResponsibilityRoleIndex(responsibilities) {
  const index = new Map();

  for (const [name, config] of Object.entries(responsibilities || {})) {
    if (!config || typeof config !== 'object') continue;

    const roleValues = [
      ...(Array.isArray(config.roles) ? config.roles : []),
      ...(Array.isArray(config.roleIds) ? config.roleIds : []),
      ...(config.roleId ? [config.roleId] : [])
    ];
    const memberValues = [
      ...(Array.isArray(config.responsibles) ? config.responsibles : []),
      ...(Array.isArray(config.members) ? config.members : []),
      ...(Array.isArray(config.userIds) ? config.userIds : [])
    ];
    const memberIds = new Set(memberValues.map(normalizeDiscordId).filter(Boolean));

    for (const roleId of new Set(roleValues.map(normalizeResponsibilityRoleId).filter(Boolean))) {
      if (!index.has(roleId)) index.set(roleId, []);
      index.get(roleId).push({ name, memberIds });
    }
  }

  return index;
}

function getResponsibilityRoleDecision(index, roleId, userId, isSupervisor = () => false) {
  const normalizedRoleId = normalizeResponsibilityRoleId(roleId);
  const normalizedUserId = normalizeDiscordId(userId);
  const links = normalizedRoleId ? (index.get(normalizedRoleId) || []) : [];
  const authorizedNames = links
    .filter(link => link.memberIds.has(normalizedUserId) || isSupervisor(link.name))
    .map(link => link.name);

  return {
    linkedNames: links.map(link => link.name),
    authorizedNames,
    isLinked: links.length > 0,
    isAuthorized: authorizedNames.length > 0
  };
}

module.exports = {
  normalizeResponsibilityRoleId,
  buildResponsibilityRoleIndex,
  getResponsibilityRoleDecision
};
