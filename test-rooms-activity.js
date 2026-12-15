const assert = require('node:assert/strict');
const sqlite3 = require('sqlite3');
const { MessageFlags } = require('discord.js');
const { loadActivitiesForMembers, sendNotifications } = require('./utils/roomsActivity');

async function testSqlQueriesAgainstSqlite() {
    const database = new sqlite3.Database(':memory:');
    const run = (sql, params = []) => new Promise((resolve, reject) => {
        database.run(sql, params, error => error ? reject(error) : resolve());
    });
    const all = (sql, params = []) => new Promise((resolve, reject) => {
        database.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows));
    });

    try {
        await run('CREATE TABLE user_totals (user_id TEXT PRIMARY KEY, total_messages INTEGER, total_voice_time INTEGER)');
        await run('CREATE TABLE voice_sessions (id INTEGER PRIMARY KEY, user_id TEXT, end_time INTEGER, channel_name TEXT)');
        await run('CREATE TABLE message_channels (user_id TEXT, channel_name TEXT, last_message INTEGER)');
        await run('INSERT INTO user_totals VALUES (?, ?, ?)', ['sql-user', 12, 34]);
        await run('INSERT INTO voice_sessions VALUES (?, ?, ?, ?)', [1, 'sql-user', 10, 'Older Voice']);
        await run('INSERT INTO voice_sessions VALUES (?, ?, ?, ?)', [2, 'sql-user', 20, 'Latest Voice']);
        await run('INSERT INTO message_channels VALUES (?, ?, ?)', ['sql-user', 'Older Text', 10]);
        await run('INSERT INTO message_channels VALUES (?, ?, ?)', ['sql-user', 'Latest Text', 20]);

        const [entry] = await loadActivitiesForMembers(
            [['sql-user', { id: 'sql-user', user: { bot: false } }]],
            { all }
        );
        assert.equal(entry.activity.totalMessages, 12);
        assert.equal(entry.activity.totalVoiceTime, 34);
        assert.equal(entry.activity.lastVoiceChannel, 'Latest Voice');
        assert.equal(entry.activity.lastMessageChannel, 'Latest Text');
    } finally {
        await new Promise(resolve => database.close(resolve));
    }
}

async function main() {
    const calls = [];
    const dbManager = {
        async all(sql, params) {
            calls.push({ sql, params });
            if (sql.includes('FROM user_totals')) {
                return params.map(userId => ({
                    user_id: userId,
                    total_messages: Number(String(userId).slice(1)) || 0,
                    total_voice_time: 60_000
                }));
            }
            if (sql.includes('voice_sessions AS voice')) {
                return params.map(user_id => ({ user_id, end_time: 123, channel_name: 'Voice Room' }));
            }
            if (sql.includes('message_channels AS channel')) {
                return params.map(user_id => ({ user_id, last_message: 456, channel_name: 'Text Room' }));
            }
            throw new Error(`Unexpected test query: ${sql}`);
        }
    };

    const previousClient = global.client;
    global.client = { voiceSessions: new Map() };
    global.client.voiceSessions.set('u0', { startTime: Date.now() - 5_000 });

    try {
        const members = Array.from({ length: 301 }, (_, index) => {
            const id = `u${index}`;
            return [id, { id, user: { bot: false } }];
        });
        members.push(['bot', { id: 'bot', user: { bot: true } }]);

        const activities = await loadActivitiesForMembers(members, dbManager);

        assert.equal(activities.length, 301, 'bot members should be excluded');
        assert.equal(calls.length, 6, 'three queries should run for each of two batches');
        assert.deepEqual(
            calls.filter(call => call.sql.includes('FROM user_totals')).map(call => call.params.length),
            [300, 1],
            'batch size should remain bounded at 300 member IDs'
        );
        assert.ok(calls.every(call => !call.params.includes('bot')), 'bot IDs should never reach the database');

        const user0 = activities.find(item => item.member.id === 'u0');
        assert.equal(user0.activity.totalMessages, 0);
        assert.ok(user0.activity.totalVoiceTime >= 65_000, 'live voice time should be included');
        assert.equal(user0.activity.lastVoiceChannel, 'Voice Room');
        assert.equal(user0.activity.lastMessageChannel, 'Text Room');
        assert.equal(activities[0].member.id, 'u300', 'results should be sorted by activity');

        const sentPayloads = [];
        const statusEdits = [];
        let initialStatus = '';
        const interaction = {
            webhook: {
                async editMessage(messageId, payload) {
                    assert.equal(messageId, 'status-message');
                    statusEdits.push(payload.content);
                }
            },
            async followUp(payload) {
                initialStatus = payload.content;
                return { id: 'status-message', async edit() { throw new Error('must use interaction webhook'); } };
            }
        };
        const notificationResults = await sendNotifications({
            interaction,
            guild: { id: 'guild-test', name: 'Example Server', iconURL: () => 'https://cdn.discordapp.com/icons/guild-test/icon.png' },
            roleName: 'Admins',
            voiceChannels: [{ id: 'voice-selected', name: 'General Voice' }],
            members: [
                { id: 'success', voice: {}, async send(payload) { sentPayloads.push(payload); } },
                { id: 'closed', voice: {}, async send() { throw { code: 50007 }; } },
                { id: 'in-voice', voice: { channelId: 'voice-channel' }, async send() { throw new Error('must be skipped'); } }
            ]
        });

        assert.deepEqual(notificationResults, {
            successCount: 1,
            failedCount: 1,
            skippedCount: 1,
            rateLimitedCount: 0
        });
        assert.equal(sentPayloads.length, 1);
        assert.deepEqual(sentPayloads[0].allowedMentions, { parse: [] });
        assert.equal(sentPayloads[0].flags, MessageFlags.IsComponentsV2);
        const reminderContainer = sentPayloads[0].components[0].toJSON();
        assert.equal(reminderContainer.type, 17);
        assert.equal(sentPayloads[0].components[1].components[0].data.label, 'Join');
        assert.equal(sentPayloads[0].components[1].components[0].data.url, 'https://discord.com/channels/guild-test/voice-selected');
        const reminderText = JSON.stringify(reminderContainer);
        assert.match(reminderText, /## Remind/);
        assert.match(reminderText, /متى ناوي تخش الفويسات؟ نحتاج تفاعلك بالفويسات لاهنت/);
        assert.match(reminderText, /## To\\nAdmins|### To\\nAdmins/);
        assert.match(reminderText, /By Ahmed/);
        assert.match(reminderText, /[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} · \d{1,2}:\d{2} (AM|PM) \(UTC\+3\)/);
        assert.match(reminderText, /cdn\.discordapp\.com\/icons\/guild-test\/icon\.png/);
        assert.match(initialStatus, /Sended to : 0\/2/);
        assert.match(initialStatus, /Done : 0/);
        assert.match(initialStatus, /Failed : 0/);
        assert.match(statusEdits.at(-1), /Sended to : 1\/2/);
        assert.match(statusEdits.at(-1), /Done : 2/);
        assert.match(statusEdits.at(-1), /Failed : 1/);
        assert.match(statusEdits.at(-1), /Skipped : 1/);

        const stoppedStatusEdits = [];
        let secondMemberAttempted = false;
        const rateLimitResult = await sendNotifications({
            interaction: {
                webhook: {
                    async editMessage(messageId, payload) {
                        assert.equal(messageId, 'rate-status-message');
                        stoppedStatusEdits.push(payload.content);
                    }
                },
                async followUp() {
                    return { id: 'rate-status-message', async edit() { throw new Error('must use interaction webhook'); } };
                }
            },
            guild: { id: 'guild-rate-limit-test', iconURL: () => null },
            roleName: 'Admins',
            voiceChannels: [],
            members: [
                {
                    id: 'rate-limited',
                    voice: {},
                    async send() {
                        const error = new Error('rate limited');
                        error.status = 429;
                        error.retryAfter = 1;
                        throw error;
                    }
                },
                {
                    id: 'not-attempted',
                    voice: {},
                    async send() { secondMemberAttempted = true; }
                }
            ]
        });
        assert.equal(rateLimitResult.rateLimitedCount, 2, 'both rate-limit responses should be counted');
        assert.equal(secondMemberAttempted, false, 'remaining recipients should not be sent after repeated 429');
        assert.match(stoppedStatusEdits.at(-1), /STOPPED SAFELY/);
        assert.match(stoppedStatusEdits.at(-1), /Unprocessed : 1/);

        await testSqlQueriesAgainstSqlite();

        console.log('rooms activity batch tests passed');
    } finally {
        if (previousClient === undefined) delete global.client;
        else global.client = previousClient;
    }
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
