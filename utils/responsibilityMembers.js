const { normalizeDiscordId } = require('./mentions');

function errorCode(error) {
  return Number(error?.code ?? error?.rawError?.code ?? error?.data?.code);
}

function isConfirmedNotGuildMember(error) {
  return [10007, 10013].includes(errorCode(error)) || Number(error?.status) === 404;
}

function configuredRoleIds(config) {
  return [...new Set([
    ...(config?.roleId ? [String(config.roleId)] : []),
    ...(Array.isArray(config?.roles) ? config.roles.filter(Boolean).map(String) : [])
  ])];
}

/**
 * Reconcile global responsibility assignments against only guilds that
 * actually contain one of that responsibility's configured roles. If a
 * responsibility is configured in multiple guilds, a member is retained when
 * present in any of them. Transient failures never delete an assignment.
 */
async function reconcileResponsibilitiesAcrossGuilds(guildsInput, responsibilities, { concurrency = 6 } = {}) {
  const guilds = [...(guildsInput || [])];
  const updated = { ...(responsibilities || {}) };
  const changedNames = [];
  const relevantGuildIdsByResponsibility = {};

  for (const [name, config] of Object.entries(responsibilities || {})) {
    if (!Array.isArray(config?.responsibles)) continue;
    const roleIds = configuredRoleIds(config);
    if (!roleIds.length) continue;

    const relevantGuilds = guilds.filter(guild =>
      roleIds.some(roleId => guild.roles?.cache?.has(roleId))
    );
    if (!relevantGuilds.length) continue;
    relevantGuildIdsByResponsibility[name] = relevantGuilds.map(guild => String(guild.id));

    const input = config.responsibles;
    const normalized = [...new Set(input.map(normalizeDiscordId).filter(Boolean))];
    const departed = new Set();
    const queue = [...normalized];
    const workerCount = Math.min(Math.max(1, Number(concurrency) || 1), queue.length || 1);

    const workers = Array.from({ length: workerCount }, async () => {
      while (queue.length) {
        const userId = queue.shift();
        let foundMember = false;
        let transientFailure = false;

        for (const guild of relevantGuilds) {
          if (guild.members?.cache?.has(userId)) {
            foundMember = true;
            break;
          }
          try {
            await guild.members.fetch({ user: userId });
            foundMember = true;
            break;
          } catch (error) {
            if (!isConfirmedNotGuildMember(error)) transientFailure = true;
          }
        }

        if (!foundMember && !transientFailure) departed.add(userId);
      }
    });
    await Promise.all(workers);

    const activeIds = normalized.filter(userId => !departed.has(userId));
    const seen = new Set();
    const removedIds = [];
    for (const value of input) {
      const userId = normalizeDiscordId(value);
      if (!userId) removedIds.push(String(value));
      else if (departed.has(userId) || seen.has(userId)) removedIds.push(userId);
      else seen.add(userId);
    }

    const changed = input.length !== activeIds.length
      || input.some((value, index) => String(value) !== activeIds[index]);
    if (changed) {
      updated[name] = { ...config, responsibles: activeIds };
      changedNames.push(name);
      console.log(`[responsibilities] ${name}: reconciled ${activeIds.length} members; removed ${[...new Set(removedIds)].length} invalid/departed/duplicate entries.`);
    }
  }

  return {
    responsibilities: updated,
    changedNames,
    changed: changedNames.length > 0,
    relevantGuildIdsByResponsibility
  };
}

/** Backward-compatible single-guild helper used by existing tests/callers. */
async function reconcileResponsiblesWithGuild(guild, responsibles, options = {}) {
  const result = await reconcileResponsibilitiesAcrossGuilds(
    [guild],
    { __single: { roles: [...(guild.roles?.cache?.keys?.() || [])], responsibles } },
    options
  );
  const activeIds = result.responsibilities.__single?.responsibles || [];
  const input = Array.isArray(responsibles) ? responsibles : [];
  const activeSet = new Set(activeIds);
  const seen = new Set();
  const removedIds = [];
  for (const value of input) {
    const id = normalizeDiscordId(value);
    if (!id || !activeSet.has(id) || seen.has(id)) removedIds.push(String(value));
    else seen.add(id);
  }
  return {
    activeIds,
    removedIds: [...new Set(removedIds)],
    changed: input.length !== activeIds.length || input.some((value, index) => String(value) !== activeIds[index])
  };
}

module.exports = {
  reconcileResponsiblesWithGuild,
  reconcileResponsibilitiesAcrossGuilds,
  isConfirmedNotGuildMember
};
