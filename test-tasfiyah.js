const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// بيانات وقاعدة مؤقتة حتى لا يلمس الاختبار ملفات البوت.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tasfiyah-test-'));
process.env.RAILWAY_VOLUME_MOUNT_PATH = root;
fs.mkdirSync(path.join(root, 'data'));
const file = (name) => path.join(root, 'data', name);
const save = (name, data) => fs.writeFileSync(file(name), JSON.stringify(data));

const { Collection, ComponentType, MessageFlags, PermissionsBitField, PermissionFlagsBits } = require('discord.js');
const moment = require('moment-timezone');
const { parseLimit, resolveRoleAge, resolveOldestRoleAge, selectByFilters } = require('./utils/tasfiyahFilters');

const HOUR = 3600000;
const DAY = 24 * HOUR;
const now = Date.now();
const GUILD = '900000000000000000';
const OWNER = '100000000000000001';

function testFilters() {
    const stats = [[0, 0], [0, 5], [150, 2], [200, 3], [201, 1], [500, 40], [900, 80], [50, 0], [20, 10], [700, 1]]
        .map(([messages, hours], index) => ({ member: { id: String(index) }, messages, voiceTime: hours * HOUR }));
    const pick = (options) => [...selectByFilters(stats, options)].sort();
    assert.deepEqual(pick({ modes: ['zero_messages'] }), ['0', '1']);
    assert.deepEqual(pick({ modes: ['zero_messages', 'zero_voice'] }), ['0', '1', '7']);
    assert.deepEqual(pick({ modes: ['zero_messages', 'zero_voice'], match: 'all' }), ['0']);
    assert.deepEqual(pick({ modes: ['custom'], custom: { maxMessages: 200, maxVoiceMs: 3 * HOUR } }), ['0', '2', '3', '7'], 'الحد نفسه مشمول');
    assert.deepEqual(pick({ modes: ['custom'], custom: { maxMessages: null, maxVoiceMs: HOUR } }), ['0', '4', '7', '9']);
    assert.deepEqual(pick({ modes: [] }), []);
    assert.equal(parseLimit('٢٠٠', { integer: true }), 200);
    assert.equal(parseLimit('1.5'), 1.5);
    assert.equal(parseLimit(' '), null);
    assert.ok(Number.isNaN(parseLimit('abc')));
    assert.ok(Number.isNaN(parseLimit('-5', { integer: true })));
}

function testRoleAge() {
    const age = (options) => resolveRoleAge({ now, ...options });
    assert.equal(age({ stored: now - DAY }).tooNew, true);
    assert.equal(age({ stored: now - 2 * DAY }).tooNew, false);
    assert.equal(age({ adds: [{ at: now - 30 * DAY }, { at: now - HOUR }] }).tooNew, true, 'منح جديد بعد سحب يبدأ العد من جديد');
    const restored = age({ stored: now - HOUR, adds: [{ at: now - 30 * DAY }, { at: now - HOUR - 500, restore: true }] });
    assert.deepEqual([restored.known, restored.age], [true, 30 * DAY], 'إرجاع البوت للرول لا يصفر المدة');
    const unknown = age({ coveredSince: now - 40 * DAY, joinedAt: now - 100 * DAY });
    assert.deepEqual([unknown.known, unknown.age, unknown.tooNew], [false, 40 * DAY, false]);
    assert.equal(age({ joinedAt: now - DAY }).tooNew, true, 'من دخل قبل أقل من يومين لا يمكن أن يكون رولُه أقدم');
    assert.equal(resolveOldestRoleAge([age({ stored: now - DAY }), age({ stored: now - 9 * DAY })]).tooNew, false);
}

// تصفية 100 عضو كانت 100 كتابة للملف؛ الآن كتابة واحدة والقراء يرون التغيير فورًا.
function testRoleHistoryBatching() {
    const history = require('./utils/roleGrantHistory');
    const realWrite = fs.writeFileSync;
    let writes = 0;
    fs.writeFileSync = (...args) => { writes += 1; return realWrite(...args); };
    try {
        for (let index = 0; index < 100; index += 1) history.recordRoleChanges('g', `u${index}`, ['a', 'b'], []);
        history.recordRoleChanges('g', 'u0', [], ['a']);
        history.recordRoleChanges('g', 'u1', [], ['a', 'b']);
        assert.deepEqual(Object.keys(history.getGuildRoleHistory('g').u0), ['b']);
        assert.equal(writes, 0);
        assert.equal(history.flush(), true);
        assert.equal(history.flush(), true);
        assert.equal(writes, 1);
    } finally {
        fs.writeFileSync = realWrite;
    }
    const stored = JSON.parse(fs.readFileSync(file('roleGrantHistory.json'), 'utf8')).g;
    assert.equal(Object.keys(stored).length, 99);
    assert.deepEqual(Object.keys(stored.u0), ['b']);
    // تعديل الملف من الخارج (استعادة نسخة احتياطية مثلًا) يُقرأ من جديد.
    save('roleGrantHistory.json', { g: { x: { a: 5 } } });
    fs.utimesSync(file('roleGrantHistory.json'), new Date(), new Date(now + 5000));
    assert.deepEqual(history.getGuildRoleHistory('g'), { x: { a: 5 } });
}

// أرقام التصفية يجب أن تطابق ما يعرضه أمر تواجدي لنفس الفترة.
async function testPeriods(database) {
    const at = (daysAgo, hour) => moment().tz('Asia/Riyadh').subtract(daysAgo, 'days').startOf('day').add(hour, 'hours');
    const user = 'period-user';
    await database.updateDailyActivity(at(0, 0).format('YYYY-MM-DD'), user, { messages: 5 }, GUILD);
    await database.updateDailyActivity(at(40, 0).format('YYYY-MM-DD'), user, { messages: 70 }, GUILD);
    await database.updateUserTotals(user, { messages: 75 });
    for (const [daysAgo, hour, hours] of [[10, 10, 1], [10, 20, 2], [9, 5, 3]]) {
        const start = at(daysAgo, hour).valueOf();
        await database.saveVoiceSession(user, 'c', 'c', hours * HOUR, start, start + hours * HOUR, GUILD);
    }
    const bulk = async (period, after) => (await database.getActivityBulk([user, 'nobody'], GUILD, period, after)).get(user);
    const daily = await database.getDailyStats(user, GUILD);
    const weekly = await database.getWeeklyStats(user, GUILD);
    const monthly = await database.getMonthlyStats(user, GUILD);
    const total = await database.getUserStats(user);
    assert.deepEqual(await bulk('daily'), { voiceTime: daily.voiceTime, messages: daily.messages });
    assert.deepEqual(await bulk('weekly'), { voiceTime: weekly.weeklyTime, messages: weekly.weeklyMessages });
    assert.deepEqual(await bulk('monthly'), { voiceTime: monthly.voiceTime, messages: monthly.messages });
    assert.deepEqual(await bulk('total'), { voiceTime: total.totalVoiceTime, messages: total.totalMessages });
    assert.deepEqual(await bulk('after', at(10, 0)), { voiceTime: 6 * HOUR, messages: 5 });
    assert.deepEqual(await bulk('after', at(50, 0)), { voiceTime: 6 * HOUR, messages: 75 });
    // تحديد ساعة، مع أرشفة جلسات الأيام التالية: لا يضيع صوتها.
    await database.run('DELETE FROM voice_sessions WHERE user_id = ? AND date = ?', [user, at(9, 0).format('YYYY-MM-DD')]);
    assert.deepEqual(await bulk('after', at(10, 15)), { voiceTime: 5 * HOUR, messages: 5 });
    await assert.rejects(database.getActivityBulk([user], GUILD, 'yearly'));
}

let interactionCounter = 0;
// يطابق حدود ديسكورد لرسائل Components V2.
function toJSON(payload) {
    assert.equal(payload.flags, MessageFlags.IsComponentsV2);
    assert.ok(!('content' in payload) && !('embeds' in payload), 'V2 لا يقبل content أو embeds');
    const components = payload.components.map((component) => component.toJSON());
    let count = 0;
    const texts = [];
    (function walk(nodes) {
        for (const node of nodes) {
            count += 1;
            if (node.type === ComponentType.TextDisplay) texts.push(node.content);
            if (node.components) walk(node.components);
            if (node.accessory) walk([node.accessory]);
        }
    })(components);
    assert.ok(count <= 40, `عدد العناصر ${count}`);
    assert.ok(texts.join('').length <= 4000, 'طول النص');
    return { components, text: texts.join('\n') };
}

class FakeMessage {
    constructor(payload) { this.id = `m${++interactionCounter}`; this.view = toJSON(payload); this.emitter = new EventEmitter(); this.waiters = []; }
    async edit(payload) {
        this.view = toJSON(payload);
        if (this.show) console.log(`${this.view.text}\n=====`);
        this.waiters = this.waiters.filter((waiter) => !waiter());
    }
    createMessageComponentCollector() {
        const collector = new EventEmitter();
        collector.stop = (reason) => collector.emit('end', null, reason);
        this.collector = collector;
        return collector;
    }
    has(customId) { return JSON.stringify(this.view).includes(`"${customId}"`); }
    until(test, label) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`لم تظهر: ${label}\n${JSON.stringify(this.view, null, 1).slice(0, 1500)}`)), 5000);
            const check = () => { if (!test()) return false; clearTimeout(timer); resolve(); return true; };
            if (!check()) this.waiters.push(check);
        });
    }
    interaction(customId, userId, extra = {}) {
        const message = this;
        return {
            id: String(++interactionCounter), customId, user: { id: userId }, message, replies: [], modal: null,
            isModalSubmit: () => false, isButton: () => true,
            async update(payload) { this.replied = true; await message.edit(payload); },
            async deferUpdate() { this.deferred = true; },
            async reply(payload) { this.replied = true; this.replies.push(payload.content); },
            async showModal(modal) { this.modal = modal.toJSON(); },
            awaitModalSubmit: () => new Promise((resolve) => { message.submitModal = resolve; }),
            ...extra
        };
    }
    press(customId, extra) {
        assert.ok(this.has(customId), `الزر غير موجود: ${customId}`);
        const interaction = this.interaction(customId, this.owner, extra);
        this.collector.emit('collect', interaction);
        return interaction;
    }
    options(customId) {
        const row = this.view.components[0].components.find((item) => item.components?.[0].custom_id === customId);
        return row.components[0].options.map((option) => option.value);
    }
    field(name) { return this.view.text.match(new RegExp(`\\*\\*${name} :\\*\\* ([^\\n•]*)`))?.[1].trim(); }
}

function buildGuild(client) {
    const roles = new Collection();
    const addRole = (id, name, position, permissions = 0n) => roles.set(id, {
        id, name, position, managed: false, permissions: new PermissionsBitField(permissions)
    });
    addRole(GUILD, '@everyone', 0);
    addRole('r-s', 'S', 5);
    addRole('r-staff', 'Staff', 4);
    addRole('r-top', 'HIGH', 40, PermissionFlagsBits.Administrator);
    addRole('r-adm', 'ADM', 30, PermissionFlagsBits.Administrator);
    // عدد كبير من الرولات الإدارية: كان يتجاوز حد 1024 حرفًا ويعلق القفل.
    for (let index = 0; index < 60; index += 1) addRole(`20000000000000${String(index).padStart(4, '0')}`, `رول ظاهري طويل ${index}`, 3);

    const guild = {
        id: GUILD, ownerId: '100000000000000009', client, iconURL: () => null,
        roles: { cache: roles }, channels: { cache: new Collection(), fetch: async () => null }, members: { cache: new Collection() },
        auditFetches: 0,
        fetchAuditLogs: async () => { guild.auditFetches += 1; return { entries: new Collection() }; }
    };
    const makeMember = (id, roleIds, { joinedDays = 100, position } = {}) => {
        const cache = new Collection(roleIds.map((roleId) => [roleId, roles.get(roleId)]));
        const member = {
            id, guild, displayName: `عضو ${id}`, user: { id, bot: false }, joinedTimestamp: now - joinedDays * DAY,
            permissions: new PermissionsBitField(PermissionFlagsBits.ManageRoles),
            roles: {
                cache,
                get highest() {
                    const own = position ?? Math.max(0, ...[...cache.values()].map((role) => role.position));
                    return { position: own, comparePositionTo: (other) => own - other.position };
                },
                async remove(list) { list.forEach((role) => cache.delete(role.id)); },
                async add(list) { list.forEach((role) => cache.set(role.id, role)); }
            },
            async send() { member.dms = (member.dms || 0) + 1; }
        };
        return member;
    };
    guild.everyone = new Map();
    const add = (...args) => { const member = makeMember(...args); guild.everyone.set(member.id, member); return member; };
    guild.members.me = makeMember('bot', [], { position: 35 });
    add(OWNER, [], { position: 1 });
    add('200000000000000001', ['r-s'], { position: 10 });
    for (let index = 0; index < 23; index += 1) add(`3000000000000000${String(index).padStart(2, '0')}`, ['r-s', 'r-staff']);
    add('400000000000000001', ['r-s']);
    add('400000000000000002', ['r-adm', 'r-staff']);
    guild.memberCount = guild.everyone.size + 1;
    guild.fullFetches = 0;
    guild.members.fetch = async (query) => {
        if (query === undefined) {
            guild.fullFetches += 1;
            for (const [id, member] of guild.everyone) guild.members.cache.set(id, member);
            return guild.members.cache;
        }
        const member = guild.everyone.get(typeof query === 'string' ? query : query.user);
        if (!member) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
        return member;
    };
    return guild;
}

async function testCommand() {
    global.BOT_OWNERS = [OWNER];
    const manyRoles = Array.from({ length: 60 }, (_, index) => `20000000000000${String(index).padStart(4, '0')}`);
    const promoteManager = require('./utils/promoteManager');
    promoteManager.getSettings = () => ({ logChannel: null });
    promoteManager.getAdminRoles = () => (['r-s', 'r-staff', 'r-adm', ...manyRoles]);
    save('adminApplications.json', { settings: { approvers: { type: 'roles', list: ['r-s'] } } });
    save('responsibilities.json', { Chat: { responsibles: ['300000000000000000', '300000000000000005'] } });
    save('roleGrantHistory.json', { [GUILD]: {
        '300000000000000000': { 'r-s': now - 10 * DAY },
        '400000000000000001': { 'r-s': now - DAY }
    } });

    const database = require('./utils/database.js').dbManager;
    await database.initialize();
    await testPeriods(database);
    const today = moment().tz('Asia/Riyadh').format('YYYY-MM-DD');
    for (let index = 0; index < 23; index += 1) {
        await database.updateDailyActivity(today, `3000000000000000${String(index).padStart(2, '0')}`, { messages: index * 50, voiceTime: index * HOUR }, GUILD);
    }

    // نشاط قديم خارج الشهر: يظهر فقط في الفترات الأطول.
    const old = '300000000000000001';
    await database.updateDailyActivity(moment().tz('Asia/Riyadh').subtract(40, 'days').format('YYYY-MM-DD'), old, { messages: 9000 }, GUILD);

    const respCommand = require('./commands/resp.js');
    respCommand.updateEmbedMessage = async () => {};
    const command = require('./commands/tasfiyah.js');
    const client = Object.assign(new EventEmitter(), { user: { id: 'bot' }, voiceSessions: new Map(), channels: { cache: new Collection() } });
    global.client = client;
    const guild = buildGuild(client);

    const start = async (userId, args) => {
        const sent = [];
        const replies = [];
        const channel = {
            id: 'channel', permissionsFor: () => new PermissionsBitField(PermissionsBitField.All),
            send: async (payload) => { const message = new FakeMessage(payload); message.owner = userId; sent.push(message); return message; }
        };
        const message = { guild, channel, author: { id: userId }, member: guild.everyone.get(userId), reply: async (payload) => { replies.push(payload.content || payload); } };
        const done = command.execute(message, args, { client });
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { sent, replies, done, view: sent[0] };
    };

    // 1) مالك البوت يرى Administrator، والرول الأعلى من البوت مخفي.
    const run = await start(OWNER, ['admin']);
    await run.view.until(() => run.view.has('tasfiyah_roles_select'), 'قائمة الرولات');
    const roleValues = run.view.options('tasfiyah_roles_select');
    assert.deepEqual(roleValues.sort(), ['r-adm', 'r-s']);
    assert.equal(guild.auditFetches, 1, 'السجل يُقرأ من بداية الأمر، قبل اختيار الرولات');
    run.view.press('tasfiyah_roles_select', { values: ['r-s'] });
    run.view.press('tasfiyah_roles_confirm');
    await run.view.until(() => run.view.has('tasfiyah_members_filters'), 'قائمة الأعضاء');

    // 24 مؤهلًا: من أخذ الرول أمس مستبعد، ومن رتبته أعلى من مالك البوت مشمول.
    assert.equal(run.view.field('Selected'), '0 / 24');
    assert.match(run.view.view.text, /لم يكملوا يومين : 1/);
    assert.equal(guild.fullFetches, 1);
    assert.equal(guild.auditFetches, 1, 'قراءة واحدة للسجل');

    // الأقل نشاطًا في أول صفحة والأعلى في الأخيرة.
    const pageIds = () => run.view.options('tasfiyah_members_select');
    const lowest = pageIds();
    assert.equal(lowest.length, 8);
    assert.deepEqual(lowest.slice(0, 2).sort(), ['200000000000000001', '300000000000000000']);
    assert.deepEqual(lowest.slice(2), [1, 2, 3, 4, 5, 6].map((index) => `30000000000000000${index}`));

    // تغيير الفترة يعيد الحساب والترتيب، ونافذة التاريخ ترفض المستقبل.
    assert.equal(run.view.field('Period'), 'Month');
    assert.deepEqual(run.view.options('tasfiyah_members_period'), ['daily', 'weekly', 'monthly', 'total', 'after']);
    const askDate = async (date) => {
        const pressed = run.view.press('tasfiyah_members_period', { values: ['after'] });
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(pressed.modal.components.length, 4);
        const values = { after_date_month: String(date.month() + 1), after_date_day: String(date.date()), after_date_year: String(date.year()), after_date_time: '' };
        const submit = run.view.interaction(pressed.modal.custom_id, OWNER, {
            isModalSubmit: () => true, fields: { getTextInputValue: (id) => values[id] }
        });
        run.view.submitModal(submit);
        await new Promise((resolve) => setTimeout(resolve, 50));
        return submit;
    };
    const future = await askDate(moment().tz('Asia/Riyadh').add(3, 'days'));
    assert.match(future.replies[0], /المستقبل/);
    assert.equal(run.view.field('Period'), 'Month');
    const since = moment().tz('Asia/Riyadh').subtract(45, 'days');
    await askDate(since);
    await run.view.until(() => run.view.field('Period') === `After ${since.format('YYYY-MM-DD')}`, 'فترة بعد تاريخ');
    assert.ok(!pageIds().includes(old), 'نشاطه القديم يبعده عن أول صفحة');
    run.view.press('tasfiyah_members_period', { values: ['monthly'] });
    await run.view.until(() => run.view.field('Period') === 'Month', 'الرجوع للشهر');
    assert.deepEqual(pageIds(), lowest);

    // 2) فلتر مخصص من نافذة، ويشمل كل الصفحات.
    const custom = run.view.press('tasfiyah_members_filters', { values: ['custom'] });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(custom.modal.components.length, 2);
    run.view.submitModal(run.view.interaction('modal', OWNER, {
        isModalSubmit: () => true,
        fields: { getTextInputValue: (id) => (id === 'messages' ? '٢٠٠' : '3') }
    }));
    await run.view.until(() => run.view.field('Selected') === '5 / 24', 'تحديد المخصص');
    assert.match(run.view.field('Filter'), /200 شات وتحت و 3 ساعة صوت وتحت/);

    assert.ok(!run.view.has('tasfiyah_members_match'), 'زر المطابقة مخفي مع نوع واحد');
    if (process.env.SHOW) run.view.show = true;

    // أكثر من نوع معًا، ثم مطابقة كل الأنواع.
    run.view.press('tasfiyah_members_filters', { values: ['custom', 'zero_messages'] });
    await run.view.until(() => run.view.has('tasfiyah_members_match'), 'زر المطابقة مع نوعين');
    run.view.press('tasfiyah_members_match');
    await run.view.until(() => run.view.field('Selected') === '2 / 24', 'مطابقة الكل');

    // 3) المعاينة لا تنهار مع 60 رولًا، والتنفيذ يرجع للقائمة لجولة ثانية.
    run.view.press('tasfiyah_members_apply');
    await run.view.until(() => run.view.has('tasfiyah_preview_confirm'), 'المعاينة');
    assert.equal(run.view.field('Roles'), '62');
    run.view.press('tasfiyah_preview_confirm');
    await run.view.until(() => run.view.has('tasfiyah_members_filters') && run.view.field('Rounds'), 'الرجوع للقائمة');
    assert.equal(run.view.field('Selected'), '0 / 22');
    const first = guild.everyone.get('300000000000000000');
    assert.equal(first.roles.cache.size, 0, 'أزيل الحرفي والظاهري');
    assert.deepEqual(JSON.parse(fs.readFileSync(file('responsibilities.json'), 'utf8')).Chat.responsibles, ['300000000000000005']);

    // 4) جولة ثانية، والتراجع عن الأولى يبقى متاحًا.
    run.view.press('tasfiyah_members_filters', { values: ['messages'] });
    run.view.press('tasfiyah_members_apply');
    await run.view.until(() => run.view.has('tasfiyah_preview_confirm'), 'المعاينة الثانية');
    run.view.press('tasfiyah_preview_confirm');
    await run.view.until(() => run.view.field('Selected') === '0 / 17', 'الجولة الثانية');
    assert.equal(run.sent.length, 3);
    const undoId = JSON.stringify(run.sent[1].view).match(/tasfiyah_undo_[^"]+/)[0];
    const stranger = run.sent[1].interaction(undoId, 'someone');
    stranger.guild = guild; stranger.guildId = GUILD;
    await command.handleUndoInteraction(stranger, client);
    assert.match(stranger.replies[0], /لمنفذ التصفية فقط/);
    const undo = Object.assign(run.sent[1].interaction(undoId, OWNER), { guild, guildId: GUILD });
    const twice = Object.assign(run.sent[1].interaction(undoId, OWNER), { guild, guildId: GUILD });
    await Promise.all([command.handleUndoInteraction(undo, client), command.handleUndoInteraction(twice, client)]);
    assert.match(twice.replies[0], /انتهت صلاحية/);
    assert.equal(first.roles.cache.size, 2);
    assert.ok(JSON.parse(fs.readFileSync(file('responsibilities.json'), 'utf8')).Chat.responsibles.includes('300000000000000000'));

    // 5) الإنهاء يحرر القفل.
    run.view.press('tasfiyah_members_cancel');
    await run.done;
    assert.match(run.view.field('Rounds'), /^2$/);

    // 6) اختيار Administrator يسحبه، وعطل قاعدة البيانات يوقف العملية بدل حساب أصفار.
    const realNow = Date.now;
    Date.now = () => realNow() + 60000;
    const second = await start(OWNER, ['admin']);
    await second.view.until(() => second.view.has('tasfiyah_roles_select'), 'الجلسة الثانية بعد تحرير القفل');
    second.view.press('tasfiyah_roles_select', { values: ['r-adm'] });
    second.view.press('tasfiyah_roles_confirm');
    await second.view.until(() => second.view.has('tasfiyah_members_all'), 'أعضاء Administrator');
    second.view.press('tasfiyah_members_all');
    second.view.press('tasfiyah_members_apply');
    await second.view.until(() => second.view.has('tasfiyah_preview_confirm'), 'معاينة Administrator');
    second.view.press('tasfiyah_preview_confirm');
    await second.view.until(() => second.view.has('tasfiyah_members_roles') && /اكتملت/.test(second.view.view.text), 'اكتمال القائمة');
    assert.equal(guild.everyone.get('400000000000000002').roles.cache.size, 0);
    const realBulk = database.getActivityBulk;
    database.getActivityBulk = async () => { throw new Error('disk'); };
    second.view.press('tasfiyah_members_roles');
    await second.view.until(() => second.view.has('tasfiyah_roles_select'), 'الرجوع للرولات');
    second.view.press('tasfiyah_roles_select', { values: ['r-s'] });
    second.view.press('tasfiyah_roles_confirm');
    await second.view.until(() => /تعذر قراءة نشاط/.test(second.view.view.text), 'رسالة عطل القاعدة');
    database.getActivityBulk = realBulk;
    second.view.press('tasfiyah_members_cancel');
    await second.done;

    // 7) غير مالك البوت لا يرى Administrator.
    Date.now = () => realNow() + 120000;
    const third = await start('300000000000000020', ['admin']);
    await third.view.until(() => third.view.has('tasfiyah_roles_select'), 'قائمة الإداري');
    assert.deepEqual(third.view.options('tasfiyah_roles_select'), ['r-s']);
    third.view.press('tasfiyah_roles_cancel');
    await third.done;
    Date.now = realNow;
}

(async () => {
    testFilters();
    testRoleAge();
    testRoleHistoryBatching();
    await testCommand();
    console.log('tasfiyah tests passed');
})().then(() => 0, (error) => { console.error(error); return 1; }).then((code) => {
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(code);
});
