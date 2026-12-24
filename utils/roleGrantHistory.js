const fs = require('fs');
const path = require('path');
const { getDataDir } = require('./storagePaths');

// تاريخ منح الرولات: { guildId: { userId: { roleId: timestamp } } }.
// نسخة واحدة في الذاكرة يشترك فيها كل الأوامر، وتُجمع التغييرات في كتابة واحدة
// بدل كتابة الملف كاملًا مع كل عضو (تصفية 100 عضو كانت 100 كتابة).
const filePath = path.join(getDataDir(), 'roleGrantHistory.json');
const WRITE_DELAY_MS = 2000;
const RETRY_DELAY_MS = 15000;

let history = {};
let loadedMtime = null;
let dirty = false;
let timer = null;

function load() {
    // التغييرات غير المحفوظة في الذاكرة أحدث من الملف دائمًا.
    if (dirty) return history;
    let mtime;
    try {
        mtime = fs.statSync(filePath).mtimeMs;
    } catch (_) {
        return history;
    }
    if (mtime === loadedMtime) return history;
    loadedMtime = mtime;
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8') || '{}');
        history = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
        console.error('❌ ملف roleGrantHistory تالف، تم حفظ نسخة منه:', error.message);
        try { fs.copyFileSync(filePath, `${filePath}.corrupt`); } catch (_) {}
    }
    return history;
}

function schedule(delay) {
    if (timer) return;
    timer = setTimeout(flush, delay);
    timer.unref?.();
}

function flush() {
    clearTimeout(timer);
    timer = null;
    if (!dirty) return true;
    const temporaryPath = `${filePath}.${process.pid}.tmp`;
    try {
        fs.writeFileSync(temporaryPath, JSON.stringify(history));
        fs.renameSync(temporaryPath, filePath);
        loadedMtime = fs.statSync(filePath).mtimeMs;
        dirty = false;
        return true;
    } catch (error) {
        console.error('❌ تعذر حفظ roleGrantHistory:', error.message);
        try { fs.rmSync(temporaryPath, { force: true }); } catch (_) {}
        schedule(RETRY_DELAY_MS);
        return false;
    }
}

function recordRoleChanges(guildId, userId, addedRoleIds, removedRoleIds, now = Date.now()) {
    const guildHistory = load()[guildId] ||= {};
    const memberHistory = guildHistory[userId] ||= {};
    for (const roleId of addedRoleIds) memberHistory[roleId] = now;
    for (const roleId of removedRoleIds) delete memberHistory[roleId];
    if (Object.keys(memberHistory).length === 0) delete guildHistory[userId];
    dirty = true;
    schedule(WRITE_DELAY_MS);
}

const getRoleGrantHistory = () => load();
const getGuildRoleHistory = (guildId) => load()[guildId] || {};

// يحفظ ما لم يُكتب بعد عند أي إغلاق عادي للبوت.
process.on('exit', flush);

module.exports = { flush, getGuildRoleHistory, getRoleGrantHistory, recordRoleChanges };
