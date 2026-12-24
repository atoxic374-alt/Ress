// منطق التصفية البحت (بدون ديسكورد) حتى يسهل اختباره.

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_ROLE_AGE_MS = 2 * DAY_MS;
const AUDIT_RETENTION_MS = 45 * DAY_MS;
const LOWEST_RATIO = 0.2;
const RESTORE_MATCH_MS = 2 * 60 * 1000;

const FILTER_MODES = {
    smart: { label: 'الأقل نشاط عام (20%)', description: 'أقل 20% مع حماية النشطين صوت أو شات' },
    messages: { label: 'الأقل شات (20%)', description: 'أقل 20% في عدد الرسائل' },
    voice: { label: 'الأقل صوت (20%)', description: 'أقل 20% في وقت الصوت' },
    zero_messages: { label: '0 شات', description: 'كل من رسائله صفر' },
    zero_voice: { label: '0 صوت', description: 'كل من صوته صفر' },
    zero: { label: '0 شات و 0 صوت', description: 'بدون أي نشاط نهائيًا' },
    custom: { label: 'مخصص', description: 'حدد بنفسك: كم رسالة وتحت / كم ساعة صوت وتحت' }
};

const positive = (value) => Math.max(0, Number(value) || 0);
const idOf = (stat) => stat.member.id;

function lowestBy(stats, valueOf) {
    if (stats.length === 0) return new Set();
    const count = Math.max(1, Math.ceil(stats.length * LOWEST_RATIO));
    return new Set([...stats].sort((a, b) => valueOf(a) - valueOf(b)).slice(0, count).map(idOf));
}

function smartLowest(stats) {
    if (stats.length === 0) return new Set();
    const voices = stats.map((stat) => positive(stat.voiceTime)).sort((a, b) => a - b);
    const messages = stats.map((stat) => positive(stat.messages)).sort((a, b) => a - b);
    const strongIndex = Math.floor((stats.length - 1) * 0.7);
    const strongVoice = voices[strongIndex];
    const strongMessages = messages[strongIndex];
    const maxVoice = voices[voices.length - 1];
    const maxMessages = messages[messages.length - 1];
    const count = Math.max(1, Math.ceil(stats.length * LOWEST_RATIO));

    return new Set(stats
        .map((stat) => {
            const voice = positive(stat.voiceTime);
            const chat = positive(stat.messages);
            return {
                id: idOf(stat),
                score: (maxVoice ? voice / maxVoice : 0) + (maxMessages ? chat / maxMessages : 0),
                strong: (strongVoice > 0 && voice >= strongVoice) || (strongMessages > 0 && chat >= strongMessages)
            };
        })
        .filter((item) => !item.strong)
        .sort((a, b) => a.score - b.score)
        .slice(0, count)
        .map((item) => item.id));
}

function selectByMode(stats, mode, custom) {
    const where = (test) => new Set(stats.filter(test).map(idOf));
    switch (mode) {
        case 'smart': return smartLowest(stats);
        case 'messages': return lowestBy(stats, (stat) => positive(stat.messages));
        case 'voice': return lowestBy(stats, (stat) => positive(stat.voiceTime));
        case 'zero_messages': return where((stat) => positive(stat.messages) === 0);
        case 'zero_voice': return where((stat) => positive(stat.voiceTime) === 0);
        case 'zero': return where((stat) => positive(stat.messages) === 0 && positive(stat.voiceTime) === 0);
        case 'custom': {
            const hasMessages = Number.isFinite(custom?.maxMessages);
            const hasVoice = Number.isFinite(custom?.maxVoiceMs);
            if (!hasMessages && !hasVoice) return new Set();
            // الحدّان معًا داخل الفلتر المخصص: يجب أن يكون العضو تحت الاثنين.
            return where((stat) => (!hasMessages || positive(stat.messages) <= custom.maxMessages)
                && (!hasVoice || positive(stat.voiceTime) <= custom.maxVoiceMs));
        }
        default: return new Set();
    }
}

// match = any: يكفي أن ينطبق نوع واحد. match = all: يجب أن تنطبق كل الأنواع المختارة.
function selectByFilters(stats, { modes = [], custom = null, match = 'any' } = {}) {
    const sets = modes.map((mode) => selectByMode(stats, mode, custom));
    if (sets.length === 0) return new Set();
    if (match === 'all') return new Set([...sets[0]].filter((id) => sets.every((set) => set.has(id))));
    return new Set(sets.flatMap((set) => [...set]));
}

function normalizeDigits(input) {
    return String(input ?? '').replace(/[٠-٩]/g, (digit) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)));
}

// يرجع null للحقل الفارغ و NaN للقيمة غير الصالحة. يدعم الأرقام العربية.
function parseLimit(input, { integer = false } = {}) {
    const text = normalizeDigits(input).replace(/٫/g, '.').trim();
    if (!text) return null;
    if (!(integer ? /^\d{1,9}$/ : /^\d{1,6}(\.\d{1,4})?$/).test(text)) return NaN;
    return Number(text);
}

/**
 * مدة امتلاك العضو لرول واحد.
 * adds: عمليات الإضافة من سجل التدقيق [{ at, restore }]، و restore تعني أن البوت أعاد رولًا كان عنده أصلًا
 * (نهاية إجازة/داون/تراجع) فلا تُعتبر بداية جديدة.
 * coveredSince: أقدم وقت غطّاه فحص السجل، أو null إذا تعذر.
 */
function resolveRoleAge({ stored = 0, adds = [], coveredSince = null, joinedAt = 0, now = Date.now() }) {
    const valid = (stamp) => Number.isFinite(stamp) && stamp > 0 && stamp <= now;
    const real = adds.filter((add) => !add.restore && valid(add.at)).map((add) => add.at);
    const restored = adds.filter((add) => add.restore && valid(add.at)).map((add) => add.at);
    const storedAt = Number(stored);
    if (valid(storedAt) && !restored.some((at) => Math.abs(at - storedAt) < RESTORE_MATCH_MS)) real.push(storedAt);

    if (real.length > 0) {
        const age = now - Math.max(...real);
        return { known: true, age, tooNew: age < MIN_ROLE_AGE_MS };
    }

    // لا يوجد تاريخ منح: نعرض حدًا أدنى مؤكدًا بدل رقم خاطئ.
    let age = Math.max(0, ...restored.map((at) => now - at), valid(coveredSince) ? now - coveredSince : 0);
    const joinedAge = valid(joinedAt) ? now - joinedAt : null;
    if (joinedAge !== null) age = Math.min(age, joinedAge);
    return { known: false, age, tooNew: joinedAge !== null && joinedAge < MIN_ROLE_AGE_MS };
}

// العضو قد يملك أكثر من رول محدد: نعتمد الأقدم بينها.
function resolveOldestRoleAge(ages) {
    const best = [...ages].sort((a, b) => b.age - a.age)[0];
    return { known: best.known, age: best.age, tooNew: ages.every((item) => item.tooNew) };
}

module.exports = {
    AUDIT_RETENTION_MS,
    FILTER_MODES,
    MIN_ROLE_AGE_MS,
    normalizeDigits,
    parseLimit,
    resolveOldestRoleAge,
    resolveRoleAge,
    selectByFilters
};
