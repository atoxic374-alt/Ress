function countAssignedMembers(responsibilities) {
  if (!responsibilities || typeof responsibilities !== 'object') return 0;
  return Object.values(responsibilities).reduce((total, config) =>
    total + (Array.isArray(config?.responsibles) ? config.responsibles.length : 0), 0);
}

function shouldRestoreResponsibilitySnapshot({
  currentCount,
  snapshotCount,
  alreadyCompleted = false,
  pending = false
}) {
  if (alreadyCompleted || snapshotCount <= 0) return false;
  if (pending) return true;
  return currentCount === 0;
}

function getResponsibilityNamesForGuild(responsibilities, guildRoleIds) {
  const rolesInGuild = new Set([...guildRoleIds].map(String));
  return Object.entries(responsibilities || {})
    .filter(([, config]) => {
      const configuredRoles = [
        ...(config?.roleId ? [String(config.roleId)] : []),
        ...(Array.isArray(config?.roles) ? config.roles.filter(Boolean).map(String) : [])
      ];
      return configuredRoles.some(roleId => rolesInGuild.has(roleId));
    })
    .map(([name]) => name);
}

module.exports = {
  countAssignedMembers,
  shouldRestoreResponsibilitySnapshot,
  getResponsibilityNamesForGuild
};
