const { normalizeDiscordId } = require('./mentions');

function errorCode(error) {
  return Number(error?.code ?? error?.rawError?.code ?? error?.data?.code);
}

function isConfirmedNotGuildMember(error) {
  return errorCode(error) === 10007 || Number(error?.status) === 404;
}

/**
 * Return a de-duplicated list of responsibility members confirmed to belong
 * to this guild. Transient/API failures are retained to avoid data loss.
 */
async function reconcileResponsiblesWithGuild(guild, responsibles, { concurrency = 6 } = {}) {
  const input = Array.isArray(responsibles) ? responsibles : [];
  const normalized = [...new Set(input.map(normalizeDiscordId).filter(Boolean))];
  const departed = new Set();
  const queue = [...normalized];
  const workerCount = Math.min(Math.max(1, Number(concurrency) || 1), queue.length || 1);
  const workers = Array.from({ length: workerCount }, async () => {
    while (queue.length) {
      const userId = queue.shift();
      if (guild.members?.cache?.has(userId)) continue;
      try {
        await guild.members.fetch({ user: userId });
      } catch (error) {
        if (isConfirmedNotGuildMember(error)) departed.add(userId);
        else console.warn(`[responsibilities] member verification failed; preserving ${userId}:`, error?.message || error);
      }
    }
  });
  await Promise.all(workers);

  const activeIds = normalized.filter(userId => !departed.has(userId));
  const removedIds = [];
  const seen = new Set();
  for (const value of input) {
    const userId = normalizeDiscordId(value);
    if (!userId) {
      removedIds.push(String(value));
    } else if (departed.has(userId) || seen.has(userId)) {
      removedIds.push(userId);
    } else {
      seen.add(userId);
    }
  }

  return {
    activeIds,
    removedIds: [...new Set(removedIds)],
    changed: input.length !== activeIds.length || input.some((value, index) => String(value) !== activeIds[index])
  };
}

module.exports = { reconcileResponsiblesWithGuild, isConfirmedNotGuildMember };
