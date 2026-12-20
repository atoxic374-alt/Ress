function isAdministratorRole(roleOrName) {
    const name = typeof roleOrName === 'string'
        ? roleOrName
        : roleOrName?.name;
    return String(name || '').trim().toLowerCase() === 'administrator';
}

function getPromotionRoleType(roleOrName) {
    const name = typeof roleOrName === 'string'
        ? roleOrName
        : roleOrName?.name;
    const normalizedName = String(name || '').trim();
    if (isAdministratorRole(normalizedName)) return null;

    const length = Array.from(normalizedName).length;

    if (length > 0 && length < 3) return 'letter';
    if (length > 3) return 'phenomena';
    return null;
}

function matchesPromotionRoleType(roleOrName, type) {
    return getPromotionRoleType(roleOrName) === type;
}

module.exports = { getPromotionRoleType, matchesPromotionRoleType, isAdministratorRole };
