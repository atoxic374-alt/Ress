const moment = require('moment-timezone');

const MAX_LIVE_SESSION_MS = 24 * 60 * 60 * 1000;
const STAGE_CHANNEL_TYPE = 13;

function getActivityPeriodStart(period, now = Date.now()) {
    const date = moment(now).tz('Asia/Riyadh');
    if (period === 'daily') return date.clone().startOf('day').valueOf();
    if (period === 'weekly') return date.clone().startOf('week').valueOf();
    if (period === 'monthly') return date.clone().startOf('month').valueOf();
    return 0;
}

function getLiveVoiceDuration(client, userId, fromTimestamp = 0, now = Date.now()) {
    const session = client?.voiceSessions?.get(String(userId));
    if (!session || session.isAFK) return 0;

    const sessionStart = Number(session.startTime || session.sessionStartTime || session.lastTrackedTime || now);
    const liveStart = Number(session.lastTrackedTime || session.startTime || session.sessionStartTime || now);
    if (!Number.isFinite(sessionStart) || !Number.isFinite(liveStart)) return 0;

    const channel = client?.channels?.cache?.get(String(session.channelId));
    if (channel?.type === STAGE_CHANNEL_TYPE) return 0;

    const effectiveStart = Math.max(liveStart, Number(fromTimestamp) || 0);
    const cappedNow = Math.min(Number(now), sessionStart + MAX_LIVE_SESSION_MS);
    return Math.max(0, cappedNow - effectiveStart);
}

module.exports = {
    MAX_LIVE_SESSION_MS,
    STAGE_CHANNEL_TYPE,
    getActivityPeriodStart,
    getLiveVoiceDuration
};
