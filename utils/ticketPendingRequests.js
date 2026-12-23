const DEFAULT_SENDING_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_CLAIMING_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

function prunePendingRequests(pendingRequests, config = null, options = {}) {
  let changed = false;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const sendingTimeoutMs = Number.isFinite(options.sendingTimeoutMs)
    ? options.sendingTimeoutMs
    : DEFAULT_SENDING_REQUEST_TIMEOUT_MS;
  const claimingTimeoutMs = Number.isFinite(options.claimingTimeoutMs)
    ? options.claimingTimeoutMs
    : DEFAULT_CLAIMING_REQUEST_TIMEOUT_MS;

  for (const [reqId, req] of Object.entries(pendingRequests || {})) {
    const createdAt = Number(req?.createdAt || 0);
    if (!req || typeof req !== 'object' || !createdAt) {
      delete pendingRequests[reqId];
      changed = true;
      continue;
    }

    // Do not remove a request while Discord messages are being sent and their
    // message references have not been recorded yet. Recover abandoned sends
    // only after the bounded in-flight window expires.
    if (req.status === 'sending') {
      if (now - createdAt < sendingTimeoutMs) continue;
      delete pendingRequests[reqId];
      changed = true;
      continue;
    }

    if (req.status === 'claiming' && Number(req.claimedAt || 0)
      && now - Number(req.claimedAt) >= claimingTimeoutMs) {
      req.status = 'pending';
      req.claimedAt = null;
      req.claimedBy = null;
      req.updatedAt = now;
      changed = true;
    }

    const hasClaimRefs = Array.isArray(req.claimMessageRefs) && req.claimMessageRefs.length > 0;
    if (config?.autoCreateOnRequest) {
      delete pendingRequests[reqId];
      changed = true;
      continue;
    }

    if (config?.claimFromDedicatedChannel && !config?.claimChannelId) {
      delete pendingRequests[reqId];
      changed = true;
      continue;
    }

    if (!hasClaimRefs && !req?.claimedAt) {
      delete pendingRequests[reqId];
      changed = true;
    }
  }
  return changed;
}

function countPendingMemberRequests(pendingRequests, userId, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const sendingTimeoutMs = Number.isFinite(options.sendingTimeoutMs)
    ? options.sendingTimeoutMs
    : DEFAULT_SENDING_REQUEST_TIMEOUT_MS;
  const claimingTimeoutMs = Number.isFinite(options.claimingTimeoutMs)
    ? options.claimingTimeoutMs
    : DEFAULT_CLAIMING_REQUEST_TIMEOUT_MS;

  return Object.values(pendingRequests || {}).filter((req) => {
    if (String(req?.userId || '') !== String(userId || '') || !req?.createdAt) return false;
    if (req.status === 'sending') {
      return now - Number(req.createdAt) < sendingTimeoutMs;
    }
    if (req.status === 'claiming') {
      const claimedAt = Number(req.claimedAt || 0);
      return claimedAt > 0 && now - claimedAt < claimingTimeoutMs;
    }
    return req.status === 'pending'
      && Array.isArray(req.claimMessageRefs)
      && req.claimMessageRefs.length > 0;
  }).length;
}

module.exports = {
  prunePendingRequests,
  countPendingMemberRequests
};
