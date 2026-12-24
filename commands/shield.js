'use strict';

/**
 * Shield: server protection and backups in one file.
 *
 * Every administrative action reaches the bot as an audit log entry that names
 * its author. Each author has a score; crossing the limit stops the author and
 * undoes their recent actions at the same time. Repairs only recreate what is
 * missing or revert what was changed: nothing outside the attacker's own
 * additions is ever deleted.
 */

const fs = require('fs');
const path = require('path');
const {
  ActionRowBuilder, AuditLogEvent: A, ButtonBuilder, ButtonStyle, ChannelSelectMenuBuilder, ChannelType: T,
  GatewayIntentBits, MentionableSelectMenuBuilder, MessageFlags, ModalBuilder, PermissionFlagsBits: P,
  PermissionsBitField, REST, Routes, SnowflakeUtil, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle
} = require('discord.js');
const { getDataDir, getDatabaseDir } = require('../utils/storagePaths');

const SEC = 1000;
const MIN = 60 * SEC;
const SHORT_WINDOW = 10 * SEC;
const LONG_WINDOW = 10 * MIN;
const LONG_FACTOR = 4;
const KEEP_STATE = 20 * MIN;
const AUTO_EVERY = 60 * MIN;
const AUTO_KEEP = 24;
const LANES = 4;
const LIMITS = { strict: 65, balanced: 100, relaxed: 170 };
const SENSITIVITY = { strict: 'صارمة', balanced: 'متوازنة', relaxed: 'مرنة' };
const REASON = 'Shield protection';

const DANGEROUS = P.Administrator | P.ManageGuild | P.ManageRoles | P.ManageChannels | P.ManageWebhooks | P.BanMembers | P.KickMembers;
const NEEDED = {
  ViewAuditLog: 'عرض سجل التدقيق', ManageRoles: 'إدارة الرولات', ManageChannels: 'إدارة الرومات', BanMembers: 'الباند',
  KickMembers: 'الطرد', ManageWebhooks: 'إدارة الويب هوك', ModerateMembers: 'التايم أوت', ManageGuild: 'إدارة السيرفر'
};

// [score, label]. A score of 34 means three such actions within ten seconds.
const ACTIONS = {
  [A.ChannelDelete]: [34, 'حذف روم'], [A.RoleDelete]: [34, 'حذف رول'],
  [A.ChannelCreate]: [15, 'إنشاء روم'], [A.RoleCreate]: [15, 'إنشاء رول'],
  [A.ChannelUpdate]: [8, 'تعديل روم'], [A.RoleUpdate]: [10, 'تعديل رول'],
  [A.ChannelOverwriteCreate]: [8, 'تعديل صلاحيات روم'], [A.ChannelOverwriteUpdate]: [8, 'تعديل صلاحيات روم'],
  [A.ChannelOverwriteDelete]: [8, 'تعديل صلاحيات روم'],
  [A.MemberBanAdd]: [20, 'باند'], [A.MemberKick]: [20, 'طرد'], [A.MemberPrune]: [100, 'طرد جماعي (Prune)'],
  [A.MemberUpdate]: [8, 'تايم أوت'], [A.MemberRoleUpdate]: [0, 'تعديل رولات عضو'],
  [A.BotAdd]: [100, 'إضافة بوت'],
  [A.WebhookCreate]: [25, 'إنشاء ويب هوك'], [A.WebhookUpdate]: [15, 'تعديل ويب هوك'], [A.WebhookDelete]: [10, 'حذف ويب هوك'],
  [A.EmojiDelete]: [12, 'حذف إيموجي'], [A.StickerDelete]: [12, 'حذف ستيكر'], [A.SoundboardSoundDelete]: [12, 'حذف صوت'],
  [A.GuildUpdate]: [20, 'تعديل إعدادات السيرفر'], [A.IntegrationDelete]: [25, 'حذف تكامل'],
  [A.AutoModerationRuleDelete]: [25, 'حذف قاعدة AutoMod'], [A.ThreadDelete]: [8, 'حذف ثريد']
};
const OVERWRITES = new Set([A.ChannelOverwriteCreate, A.ChannelOverwriteUpdate, A.ChannelOverwriteDelete]);
const CHANNEL_EDITS = new Set([A.ChannelUpdate, ...OVERWRITES]);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const errText = (error) => String(error?.rawError?.message || error?.message || error).slice(0, 160);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ───────────────────────── files ─────────────────────────

const storePath = () => path.join(getDataDir(), 'shield.json');
const remapPath = () => path.join(getDataDir(), 'shield-remaps.json');
const baselinePath = (guildId) => path.join(getDataDir(), `shield-baseline-${guildId}.json`);

function readJson(file, fallback) {
  for (const candidate of [file, `${file}.bak`]) {
    try { return JSON.parse(fs.readFileSync(candidate, 'utf8')); } catch (error) {
      if (error.code !== 'ENOENT') console.error(`[shield] cannot read ${path.basename(candidate)}:`, error.message);
    }
  }
  return fallback;
}

function writeJson(file, value) {
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value));
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
  fs.renameSync(temporary, file);
}

let store = null;
const settings = () => (store ??= readJson(storePath(), { guilds: {} }));
const save = () => writeJson(storePath(), settings());

function conf(guildId, create = false) {
  const { guilds } = settings();
  if (!guilds[guildId] && create) {
    guilds[guildId] = {
      enabled: false, mode: 'enforce', punishment: 'strip', sensitivity: 'balanced', ownersExempt: false,
      trustedUsers: [], trustedRoles: [], logChannelId: null, quarantine: {}
    };
  }
  return guilds[guildId] || null;
}

// ───────────────────────── live state ─────────────────────────

let client = null;
const states = new Map();
const incidents = new Map();

function state(guildId) {
  let gs = states.get(guildId);
  if (!gs) {
    gs = {
      actors: new Map(), seen: new Map(), destroyers: [], updates: new Map(), before: new Map(), guildOld: [],
      deleted: new Map(), gone: new Set(), lostOverwrites: new Map(), jobs: new Map(), remap: new Map(), alias: new Map(),
      made: new Map(), memberFix: new Map(), memberDone: new Map(), positions: new Map(), coalesce: new Map(), handled: new Map(),
      createdBy: new Map(), groupIds: new Set(), lastIncidentAt: 0, lastWorkAt: 0, busy: 0, baseline: undefined
    };
    states.set(guildId, gs);
  }
  return gs;
}

function baseline(guildId) {
  const gs = state(guildId);
  if (gs.baseline === undefined) gs.baseline = readJson(baselinePath(guildId), null);
  return gs.baseline;
}

function prune() {
  const old = Date.now() - KEEP_STATE;
  for (const [guildId, gs] of states) {
    const guild = client.guilds.cache.get(guildId);
    for (const id of gs.createdBy.keys()) if (!guild?.channels.cache.has(id) && !guild?.roles.cache.has(id) && SnowflakeUtil.timestampFrom(id) < old) gs.createdBy.delete(id);
    for (const map of [gs.seen, gs.handled]) for (const [key, at] of map) if (at < old) map.delete(key);
    for (const map of [gs.updates, gs.before]) {
      for (const [key, list] of map) { const kept = list.filter((x) => x.at > old); if (kept.length) map.set(key, kept); else map.delete(key); }
    }
    for (const [key, item] of gs.memberDone) if (item.at < old) gs.memberDone.delete(key);
    for (const [key, value] of gs.deleted) if (value.at < old && !gs.jobs.has(key)) { gs.deleted.delete(key); gs.gone.delete(key); }
    for (const [key, actor] of gs.actors) if (!actor.incident && !actor.events.some((x) => x.t > old)) gs.actors.delete(key);
    gs.guildOld = gs.guildOld.filter((x) => x.at > old);
    for (const [key, map] of gs.lostOverwrites) if ([...map.values()].every((x) => x.at < old)) gs.lostOverwrites.delete(key);
  }
  for (const [key, inc] of incidents) if (inc.at < Date.now() - 6 * 60 * MIN) incidents.delete(key);
}

// discord.js sends requests of the same kind one after another. Repairs use their own lanes so that several run
// side by side and the request that stops an attacker (client.rest) never waits behind them. Discord allows 50
// requests per second in total, so the lanes are capped at 40 together.
let laneList = null;
let laneIndex = 0;
function lane() {
  if (!laneList) {
    laneList = Array.from({ length: LANES }, () => new REST({ ...client.options.rest, globalRequestsPerSecond: 40 / LANES }).setToken(client.token));
  }
  laneIndex = (laneIndex + 1) % laneList.length;
  return laneList[laneIndex];
}

function limiter(size) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= size || !queue.length) return;
    active += 1;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => { active -= 1; next(); });
  };
  const add = (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
  add.waiting = () => queue.length + active;
  return add;
}
const memberLimit = limiter(LANES * 2);

// ───────────────────────── snapshots of single objects ─────────────────────────

const overwritesOf = (channel) => [...(channel.permissionOverwrites?.cache?.values() ?? [])].map((o) => ({
  id: o.id, type: o.type, allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString()
}));

function channelData(c) {
  return {
    id: c.id, name: c.name, type: c.type, parentId: c.parentId ?? null, position: c.rawPosition ?? 0, topic: c.topic ?? null, nsfw: Boolean(c.nsfw),
    bitrate: c.bitrate ?? null, userLimit: c.userLimit ?? null, rtcRegion: c.rtcRegion ?? null, videoQualityMode: c.videoQualityMode ?? null,
    rateLimitPerUser: c.rateLimitPerUser ?? null, defaultAutoArchiveDuration: c.defaultAutoArchiveDuration ?? null,
    defaultThreadRateLimitPerUser: c.defaultThreadRateLimitPerUser ?? null,
    availableTags: (c.availableTags ?? []).map((tag) => ({ name: tag.name, moderated: Boolean(tag.moderated), emojiId: tag.emoji?.id ?? null, emojiName: tag.emoji?.name ?? null })),
    defaultReactionEmoji: c.defaultReactionEmoji ? { emojiId: c.defaultReactionEmoji.id ?? null, emojiName: c.defaultReactionEmoji.name ?? null } : null,
    defaultSortOrder: c.defaultSortOrder ?? null, defaultForumLayout: c.defaultForumLayout ?? null,
    permissionOverwrites: overwritesOf(c)
  };
}

function roleData(r) {
  return {
    id: r.id, name: r.name, color: r.colors?.primaryColor ?? r.color ?? 0, color2: r.colors?.secondaryColor ?? null, color3: r.colors?.tertiaryColor ?? null,
    hoist: Boolean(r.hoist), permissions: r.permissions.bitfield.toString(), mentionable: Boolean(r.mentionable), position: r.rawPosition ?? r.position ?? 0,
    managed: Boolean(r.managed), iconURL: r.iconURL?.({ extension: 'png', size: 128 }) ?? null, unicodeEmoji: r.unicodeEmoji ?? null
  };
}

const guildData = (g) => ({
  name: g.name, icon: g.iconURL({ extension: 'png', size: 1024 }), banner: g.bannerURL?.({ extension: 'png', size: 1024 }) ?? null,
  verificationLevel: g.verificationLevel, explicitContentFilter: g.explicitContentFilter, defaultMessageNotifications: g.defaultMessageNotifications,
  afkChannel: g.afkChannelId, afkTimeout: g.afkTimeout, systemChannel: g.systemChannelId, vanity: g.vanityURLCode ?? null
});

const holdersOf = (guild, roleId) => [...guild.members.cache.values()].filter((m) => m._roles.includes(roleId)).map((m) => m.id);

const TEXTUAL = new Set([T.GuildText, T.GuildAnnouncement, T.GuildForum, T.GuildMedia]);
const VOICE = new Set([T.GuildVoice, T.GuildStageVoice]);
const FORUM = new Set([T.GuildForum, T.GuildMedia]);

/** Request body for a channel, limited to the fields its type accepts. */
function channelBody(guild, d) {
  const body = { name: d.name };
  const put = (key, value) => { if (value !== null && value !== undefined) body[key] = value; };
  if (d.type === T.GuildCategory) return body;
  body.nsfw = Boolean(d.nsfw);
  put('rate_limit_per_user', d.rateLimitPerUser);
  if (TEXTUAL.has(d.type)) {
    body.topic = d.topic ?? null;
    put('default_auto_archive_duration', d.defaultAutoArchiveDuration);
    put('default_thread_rate_limit_per_user', d.defaultThreadRateLimitPerUser);
  }
  if (VOICE.has(d.type)) {
    if (d.bitrate) body.bitrate = Math.min(d.bitrate, guild.maximumBitrate || 96000);
    put('user_limit', d.userLimit);
    body.rtc_region = d.rtcRegion ?? null;
    put('video_quality_mode', d.videoQualityMode);
  }
  if (FORUM.has(d.type)) {
    body.available_tags = (d.availableTags ?? []).map((tag) => ({ name: tag.name, moderated: tag.moderated, emoji_id: tag.emojiId ?? null, emoji_name: tag.emojiId ? null : tag.emojiName ?? null }));
    if (d.defaultReactionEmoji) body.default_reaction_emoji = { emoji_id: d.defaultReactionEmoji.emojiId ?? null, emoji_name: d.defaultReactionEmoji.emojiId ? null : d.defaultReactionEmoji.emojiName ?? null };
    put('default_sort_order', d.defaultSortOrder);
    if (d.type === T.GuildForum) put('default_forum_layout', d.defaultForumLayout);
  }
  return body;
}

const roleBody = (d) => ({
  name: d.name, permissions: String(d.permissions), hoist: Boolean(d.hoist), mentionable: Boolean(d.mentionable),
  colors: { primary_color: Number(d.color) || 0, secondary_color: d.color2 ?? null, tertiary_color: d.color3 ?? null }
});

// ───────────────────────── identity of recreated objects ─────────────────────────

function remember(guild, oldId, newId) {
  const gs = state(guild.id);
  gs.remap.set(oldId, newId);
  const cfg = conf(guild.id);
  if (cfg) {
    cfg.trustedRoles = cfg.trustedRoles.map((id) => (id === oldId ? newId : id));
    if (cfg.logChannelId === oldId) cfg.logChannelId = newId;
    for (const jail of Object.values(cfg.quarantine)) jail.roles = jail.roles.map((id) => (id === oldId ? newId : id));
  }
  clearTimeout(gs.remapTimer);
  gs.remapTimer = setTimeout(() => flushRemap(guild.id), 2 * SEC);
}

function flushRemap(guildId) {
  const gs = state(guildId);
  if (!gs.remap.size) return;
  try {
    const pending = readJson(remapPath(), { ids: {} });
    writeJson(remapPath(), { ids: { ...pending.ids, ...Object.fromEntries(gs.remap) } });
    save();
    const base = baseline(guildId);
    if (base) { gs.baseline = replaceIds(base, resolveChains(Object.fromEntries(gs.remap))); writeJson(baselinePath(guildId), gs.baseline); }
  } catch (error) { console.error('[shield] cannot save new ids:', error.message); }
}

function resolveChains(ids) {
  const out = {};
  for (const id of Object.keys(ids)) {
    let target = ids[id];
    for (let hops = 0; ids[target] && hops < 50; hops += 1) target = ids[target];
    if (target !== id) out[id] = target;
  }
  return out;
}

const replaceText = (text, ids) => text.replace(/\d{15,21}/g, (id) => ids[id] || id);
const replaceIds = (value, ids) => JSON.parse(replaceText(JSON.stringify(value), ids));

/**
 * Recreated roles and channels have new ids. Called as the first step of the
 * next start, before any other module reads its settings.
 */
function applyPendingRemaps() {
  const pending = readJson(remapPath(), null);
  if (!pending?.ids || pending.filesDone) return 0;
  const ids = resolveChains(pending.ids);
  const dir = getDataDir();
  const backupDir = path.join(dir, `shield-before-remap-${Date.now()}`);
  let changed = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json') || name.startsWith('shield')) continue;
    const file = path.join(dir, name);
    try {
      const text = fs.readFileSync(file, 'utf8');
      const next = replaceText(text, ids);
      if (next === text) continue;
      JSON.parse(next);
      fs.mkdirSync(backupDir, { recursive: true });
      fs.copyFileSync(file, path.join(backupDir, name));
      fs.writeFileSync(`${file}.shield-tmp`, next);
      fs.renameSync(`${file}.shield-tmp`, file);
      changed += 1;
    } catch (error) { console.error(`[shield] ids not updated in ${name}:`, error.message); }
  }
  writeJson(remapPath(), { ...pending, filesDone: true });
  console.log(`[shield] updated restored ids in ${changed} data file(s)`);
  return changed;
}

/** Same as above for the SQLite files; runs before login. Large activity tables are left alone. */
async function applyPendingDatabaseRemaps() {
  const pending = readJson(remapPath(), null);
  if (!pending?.ids) return 0;
  const ids = resolveChains(pending.ids);
  const sqlite3 = require('sqlite3');
  let changed = 0;
  let failed = false;
  for (const name of fs.readdirSync(getDatabaseDir()).filter((x) => x.endsWith('.db'))) {
    const db = await new Promise((resolve) => {
      const handle = new sqlite3.Database(path.join(getDatabaseDir(), name), sqlite3.OPEN_READWRITE, (error) => resolve(error ? null : handle));
    });
    if (!db) { failed = true; continue; }
    const call = (method, sql, args = []) => new Promise((resolve, reject) => db[method](sql, args, function done(error, rows) { error ? reject(error) : resolve(rows ?? this?.changes); }));
    db.configure('busyTimeout', 15000);
    try {
      const tables = await call('all', "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
      for (const { name: table } of tables) {
        const q = (value) => `"${String(value).replace(/"/g, '""')}"`;
        const where = table === 'guild_backups' ? " WHERE user_id = 'shield-auto'" : '';
        const count = (await call('all', `SELECT COUNT(*) AS n FROM ${q(table)}${where}`))[0].n;
        if (!count || count > 50000) continue;
        let rows;
        try { rows = await call('all', `SELECT rowid AS __rowid, * FROM ${q(table)}${where}`); } catch { continue; }
        for (const row of rows) {
          const updates = Object.entries(row).filter(([key, value]) => key !== '__rowid' && typeof value === 'string')
            .map(([key, value]) => [key, replaceText(value, ids), value]).filter(([, next, value]) => next !== value);
          if (!updates.length) continue;
          await call('run', `UPDATE OR IGNORE ${q(table)} SET ${updates.map(([key]) => `${q(key)} = ?`).join(', ')} WHERE rowid = ?`, [...updates.map(([, next]) => next), row.__rowid]);
          changed += 1;
        }
      }
    } catch (error) { failed = true; console.error(`[shield] ids not fully updated in ${name}:`, error.message); }
    await new Promise((resolve) => db.close(resolve));
  }
  if (!failed) { fs.rmSync(remapPath(), { force: true }); fs.rmSync(`${remapPath()}.bak`, { force: true }); }
  console.log(`[shield] updated restored ids in ${changed} database row(s)`);
  return changed;
}

// ───────────────────────── recreating roles and channels ─────────────────────────

/** Current id of a role or channel that may have been recreated, or null. */
async function currentId(guild, id, kind) {
  const gs = state(guild.id);
  const cache = kind === 'role' ? guild.roles.cache : guild.channels.cache;
  for (let hops = 0; id && hops < 50; hops += 1) {
    if (id === guild.id) return id;
    if (gs.jobs.has(id)) { const next = await gs.jobs.get(id).catch(() => null); if (!next || next === id) return next; id = next; continue; }
    if (gs.remap.has(id)) { id = gs.remap.get(id); continue; }
    if (gs.alias.has(id)) return gs.alias.get(id);
    if (gs.gone.has(id)) return null;
    if (cache.has(id) || [...gs.remap.values()].includes(id)) return id;
    return null;
  }
  return null;
}

/** Oldest known state from before the attacker touched the object, then the state at deletion, then the baseline. */
function originalOf(guild, id, kind) {
  const gs = state(guild.id);
  const touched = (gs.before.get(id) ?? []).filter((x) => { const actor = gs.actors.get(x.actorId); return actor?.incident || actor?.reverting; }).sort((a, b) => a.at - b.at)[0]?.data;
  const atDeletion = gs.deleted.get(id)?.data;
  if (touched) return { ...(atDeletion ?? {}), ...touched, parentId: atDeletion?.parentId ?? touched.parentId };
  if (atDeletion) return atDeletion;
  const list = kind === 'role' ? baseline(guild.id)?.roles : baseline(guild.id)?.channels;
  return list?.find((x) => x.id === id) ?? null;
}

function job(guild, id, create) {
  const gs = state(guild.id);
  if (gs.jobs.has(id)) return gs.jobs.get(id);
  if (gs.remap.has(id) && !gs.gone.has(gs.remap.get(id))) return Promise.resolve(gs.remap.get(id));
  const running = create().then((newId) => { remember(guild, id, newId); return newId; });
  gs.jobs.set(id, running);
  running.then(() => gs.jobs.delete(id), () => gs.jobs.delete(id));
  return running;
}

function recreateRole(guild, id) {
  const gs = state(guild.id);
  return job(guild, id, async () => {
    const d = originalOf(guild, id, 'role');
    if (!d) throw new Error('لا توجد نسخة محفوظة لهذا الرول');
    if (d.managed) throw new Error(`الرول ${d.name} تابع لبوت أو تكامل ولا يمكن إنشاؤه`);
    const body = roleBody(d);
    if (guild.features.includes('ROLE_ICONS')) {
      if (d.unicodeEmoji) body.unicode_emoji = d.unicodeEmoji;
      else if (d.iconURL) body.icon = await dataUri(d.iconURL);
    }
    const created = await lane().post(Routes.guildRoles(guild.id), { body, reason: REASON });
    gs.positions.set(created.id, d.position);
    schedulePositions(guild);
    setImmediate(() => background(guild, reconnectRole(guild, id, created.id)).catch((error) => console.error('[shield] role reconnect failed:', errText(error))));
    return created.id;
  });
}

/** Counts work that nobody waits for, so that reports and backups know when the server is whole again. */
function background(guild, promise) {
  const gs = state(guild.id);
  gs.busy += 1;
  const done = () => { gs.busy -= 1; gs.lastWorkAt = Date.now(); };
  promise.then(done, done);
  return promise;
}

const latest = (gs, id) => { for (let hops = 0; gs.remap.has(id) && hops < 50; hops += 1) id = gs.remap.get(id); return id; };
const putOverwrite = (channelId, roleId, o) => lane().put(Routes.channelPermission(channelId, roleId), { body: { type: 0, allow: o.allow, deny: o.deny }, reason: REASON }).catch(() => null);

/** Gives a recreated role back to its members and to the channels that referred to it. */
async function reconnectRole(guild, oldId, newId) {
  const gs = state(guild.id);
  // The baseline is only a fallback: someone who lost the role since then must not get it back.
  const holders = gs.deleted.get(oldId)?.holders ?? baseline(guild.id)?.holders?.[oldId] ?? [];
  for (const userId of holders) fixMember(guild, userId, { add: [newId] }).catch(() => null);

  const targets = new Map();
  const collect = (channelId, o) => { if (o && !targets.has(channelId)) targets.set(channelId, o); };
  for (const [channelId, o] of gs.lostOverwrites.get(oldId) ?? []) collect(channelId, o);
  for (const [channelId, item] of gs.deleted) if (item.kind === 'channel') collect(channelId, item.data.permissionOverwrites.find((x) => x.id === oldId));
  await Promise.all([...targets].map(async ([channelId, o]) => {
    const target = await currentId(guild, channelId, 'channel');
    if (!target || gs.made.get(target)?.has(newId)) return;
    await putOverwrite(target, newId, o);
  }));
}

function schedulePositions(guild) {
  const gs = state(guild.id);
  clearTimeout(gs.positionTimer);
  gs.positionTimer = setTimeout(async () => {
    const top = guild.members.me?.roles.highest.rawPosition ?? 0;
    const body = [...gs.positions].filter(([, position]) => position > 0).sort((a, b) => a[1] - b[1])
      .map(([id, position]) => ({ id, position: Math.min(position, Math.max(1, top - 1)) }));
    gs.positions.clear();
    if (body.length) await client.rest.patch(Routes.guildRoles(guild.id), { body, reason: REASON }).catch((error) => console.error('[shield] role order failed:', errText(error)));
  }, 700);
}

/** Adds the overwrites a channel lost because their role was deleted. */
function withLost(guild, channelId, list) {
  const all = [...(list ?? [])];
  for (const [roleId, channels] of state(guild.id).lostOverwrites) {
    const o = channels.get(channelId);
    if (o && !all.some((x) => x.id === roleId)) all.push({ id: roleId, type: 0, allow: o.allow, deny: o.deny });
  }
  return all;
}

async function mapOverwrites(guild, list) {
  const mapped = await Promise.all((list ?? []).map(async (o) => {
    if (Number(o.type) === 1) return { id: o.id, type: 1, allow: String(o.allow), deny: String(o.deny) };
    const id = await currentId(guild, o.id, 'role');
    return id ? { id, type: 0, allow: String(o.allow), deny: String(o.deny) } : null;
  }));
  return mapped.filter(Boolean);
}

function recreateChannel(guild, id) {
  const gs = state(guild.id);
  return job(guild, id, async () => {
    const d = originalOf(guild, id, 'channel');
    if (!d) throw new Error('لا توجد نسخة محفوظة لهذا الروم');
    let created;
    for (let attempt = 0; !created; attempt += 1) {
      const body = { ...channelBody(guild, d), type: d.type, position: d.position };
      const [overwrites, parent] = await Promise.all([mapOverwrites(guild, withLost(guild, id, d.permissionOverwrites)), d.parentId ? currentId(guild, d.parentId, 'channel') : null]);
      body.permission_overwrites = overwrites;
      if (parent && attempt < 2) body.parent_id = parent;
      if (attempt === 2 && !VOICE.has(d.type) && d.type !== T.GuildCategory) body.type = T.GuildText;
      if (attempt === 2 && d.type === T.GuildStageVoice) body.type = T.GuildVoice;
      try { created = await lane().post(Routes.guildChannels(guild.id), { body, reason: REASON }); } catch (error) {
        if (![400, 404].includes(error.status) || attempt >= 2) throw error;
        await wait(500); // A parent or role may have been deleted a moment ago; map the ids again.
        continue;
      }
      gs.made.set(created.id, new Set(body.permission_overwrites.map((o) => o.id)));
    }
    if (d.type === T.GuildCategory) setImmediate(() => background(guild, reattachChildren(guild, id, created.id)).catch(() => null));
    else if (d.parentId && !created.parent_id) (gs.deleted.get(d.parentId)?.children ?? new Set()).add(id);
    return created.id;
  });
}

async function reattachChildren(guild, oldId, newId) {
  const gs = state(guild.id);
  const children = new Set(gs.deleted.get(oldId)?.children ?? []);
  for (const [channelId, item] of gs.deleted) if (item.kind === 'channel' && item.data.parentId === oldId) children.add(channelId);
  await Promise.all([...children].map(async (childId) => {
    const target = await currentId(guild, childId, 'channel');
    if (!target || guild.channels.cache.get(target)?.parentId === newId) return;
    await lane().patch(Routes.channel(target), { body: { parent_id: newId }, reason: REASON }).catch(() => null);
  }));
}

async function dataUri(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(8000) }).catch(() => null);
  if (!response?.ok) return null;
  return `data:${response.headers.get('content-type') || 'image/png'};base64,${Buffer.from(await response.arrayBuffer()).toString('base64')}`;
}

/**
 * Simultaneous attacks can overtake a repair, for example a role deleted while its channel is being reverted.
 * Once everything is quiet, compare with what was lost and complete the rest. Returns the number of fixes.
 */
function verify(guild) {
  const gs = state(guild.id);
  let fixes = 0;
  const fix = (promise) => { fixes += 1; background(guild, promise).catch(() => null); };
  for (const [oldRole, channels] of gs.lostOverwrites) {
    const role = latest(gs, oldRole);
    if (role === oldRole || !guild.roles.cache.has(role)) continue;
    for (const [oldChannel, o] of channels) {
      const channel = guild.channels.cache.get(latest(gs, oldChannel));
      if (channel && !channel.permissionOverwrites.cache.has(role)) fix(putOverwrite(channel.id, role, o));
    }
  }
  for (const [oldId, item] of gs.deleted) {
    const id = latest(gs, oldId);
    if (id === oldId) continue;
    if (item.kind === 'role' && guild.roles.cache.has(id)) {
      for (const userId of item.holders ?? []) {
        const member = guild.members.cache.get(userId);
        if (member && !member._roles.includes(id) && !conf(guild.id)?.quarantine[userId]) fix(fixMember(guild, userId, { add: [id] }));
      }
    } else if (item.data.type === T.GuildCategory && guild.channels.cache.has(id)) {
      for (const childId of item.children) {
        const child = guild.channels.cache.get(latest(gs, childId));
        if (child && !child.parentId) fix(lane().patch(Routes.channel(child.id), { body: { parent_id: id }, reason: REASON }));
      }
    }
  }
  return fixes;
}

/** Collects role changes for a member and sends them in one request. Removals are sent at once. */
function fixMember(guild, userId, { add = [], remove = [] }) {
  const gs = state(guild.id);
  let item = gs.memberFix.get(userId);
  if (!item) {
    item = { add: new Set(), remove: new Set() };
    gs.memberFix.set(userId, item);
    item.done = wait(remove.length ? 0 : 400).then(() => {
      gs.memberFix.delete(userId);
      const send = () => sendMemberFix(guild, userId, item);
      return item.remove.size ? send() : memberLimit(send);
    });
    background(guild, item.done).catch(() => null);
  }
  for (const id of add) item.add.add(id);
  for (const id of remove) item.remove.add(id);
  return item.done;
}

async function sendMemberFix(guild, userId, item) {
  const gs = state(guild.id);
  const jail = conf(guild.id)?.quarantine[userId];
  if (jail) { jail.roles = [...new Set([...jail.roles, ...item.add])]; return false; }
  // The cache lags behind requests that just finished, so recent results are applied on top of it.
  const recent = gs.memberDone.get(userId);
  const done = recent && recent.at > Date.now() - MIN ? recent : { add: new Set(), remove: new Set() };
  for (const id of item.add) if (!item.remove.has(id) && !done.remove.has(id)) done.add.add(id);
  for (const id of item.remove) { done.remove.add(id); done.add.delete(id); }
  done.at = Date.now();
  gs.memberDone.set(userId, done);
  const rest = item.remove.size ? client.rest : lane();
  const add = [...item.add].filter((id) => done.add.has(id));
  if (!add.length && !item.remove.size) return false;
  if (add.length + item.remove.size === 1) {
    const route = Routes.guildMemberRole(guild.id, userId, add[0] ?? [...item.remove][0]);
    await (add.length ? rest.put(route, { reason: REASON }) : rest.delete(route, { reason: REASON }));
    return true;
  }
  const member = guild.members.cache.get(userId) ?? await guild.members.fetch(userId).catch(() => null);
  if (!member) return false;
  const roles = new Set(member._roles.filter((id) => guild.roles.cache.has(id) && !done.remove.has(id)));
  for (const id of done.add) if (!gs.gone.has(id)) roles.add(id);
  await rest.patch(Routes.guildMember(guild.id, userId), { body: { roles: [...roles] }, reason: REASON });
  return true;
}

// ───────────────────────── capture ─────────────────────────

function stash(guild, id, kind, source) {
  const gs = state(guild.id);
  let item = gs.deleted.get(id);
  if (!item && source) {
    item = { kind, at: Date.now(), data: kind === 'role' ? roleData(source) : channelData(source), children: new Set() };
    if (kind === 'role') item.holders = holdersOf(guild, id);
    gs.deleted.set(id, item);
  }
  gs.gone.add(id);
  if (kind === 'channel' && item?.data.type === T.GuildCategory) {
    for (const child of guild.channels.cache.values()) if (child.parentId === id) item.children.add(child.id);
  }
  if (kind === 'role') {
    for (const channel of guild.channels.cache.values()) noteLostOverwrite(guild, id, channel);
  }
  return item;
}

function noteLostOverwrite(guild, roleId, channel) {
  const o = channel.permissionOverwrites?.cache?.get(roleId);
  if (!o) return;
  const gs = state(guild.id);
  if (!gs.lostOverwrites.has(roleId)) gs.lostOverwrites.set(roleId, new Map());
  gs.lostOverwrites.get(roleId).set(channel.id, { allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString(), at: Date.now() });
}

function pushUpdate(gs, id, data) {
  if (!gs.updates.has(id)) gs.updates.set(id, []);
  const list = gs.updates.get(id);
  list.push({ data, at: Date.now() });
  if (list.length > 20) list.shift();
}

/** Keeps the state of whatever the entry changed; works whether the entry or the gateway event arrives first. */
function capture(entry, guild) {
  const gs = state(guild.id);
  const id = entry.targetId;
  if (entry.action === A.ChannelDelete) stash(guild, id, 'channel', guild.channels.cache.get(id));
  else if (entry.action === A.RoleDelete) stash(guild, id, 'role', guild.roles.cache.get(id));
  else if (CHANNEL_EDITS.has(entry.action) || entry.action === A.RoleUpdate) {
    const isRole = entry.action === A.RoleUpdate;
    const list = gs.updates.get(id) ?? [];
    const index = list.findIndex((x) => x.at > Date.now() - 5 * SEC);
    const live = isRole ? guild.roles.cache.get(id) : guild.channels.cache.get(id);
    const data = index >= 0 ? list.splice(index, 1)[0].data : live && (isRole ? roleData(live) : channelData(live));
    if (data) {
      if (!gs.before.has(id)) gs.before.set(id, []);
      gs.before.get(id).push({ actorId: entry.executorId, data, at: entry.createdTimestamp });
    }
  } else if (entry.action === A.GuildUpdate) {
    entry.shieldBefore = gs.guildOld.shift()?.data ?? guildData(guild);
  }
}

// ───────────────────────── judging ─────────────────────────

function tierOf(guild, userId, entry) {
  const cfg = conf(guild.id);
  if (userId === guild.ownerId) return 'owner';
  const member = guild.members.cache.get(userId);
  const isBot = Boolean(member?.user.bot ?? entry?.executor?.bot);
  // A role that people give themselves with this very action does not count.
  const fresh = entry.action === A.MemberRoleUpdate && entry.targetId === userId ? (entry.changes.find((x) => x.key === '$add')?.new ?? []).map((r) => r.id) : [];
  const holds = (list) => (member?._roles ?? []).some((id) => !fresh.includes(id) && (list ?? []).map(String).includes(id));
  if (!isBot && ((global.BOT_OWNERS ?? []).map(String).includes(userId) || holds(global.BOT_OWNER_ROLES))) return cfg.ownersExempt ? 'exempt' : 'trusted';
  if (cfg.trustedUsers.includes(userId) || holds(cfg.trustedRoles)) return 'trusted';
  if (isBot) return member && Date.now() - (member.joinedTimestamp ?? 0) < 24 * 60 * MIN ? 'newbot' : 'bot';
  return 'staff';
}

const tierLimit = (cfg, tier) => {
  const base = LIMITS[cfg.sensitivity] ?? LIMITS.balanced;
  return base * ({ owner: 3, trusted: 3, bot: 2 }[tier] ?? 1);
};

const bits = (value) => { try { return BigInt(value ?? 0); } catch { return 0n; } };

function judge(entry, guild) {
  const known = ACTIONS[entry.action];
  if (!known) return null;
  let [score, label] = known;
  let instant = entry.action === A.BotAdd || entry.action === A.MemberPrune;
  const change = (key) => entry.changes.find((x) => x.key === key);
  // Dragging one room or role moves all the others.
  if ([A.ChannelUpdate, A.RoleUpdate].includes(entry.action) && entry.changes.every((x) => x.key === 'position')) return null;
  if (entry.action === A.MemberRoleUpdate) {
    const added = change('$add')?.new ?? [];
    const granted = added.reduce((sum, r) => sum | (guild.roles.cache.get(r.id)?.permissions.bitfield ?? 0n), 0n);
    const powerful = new Set([...(global.BOT_OWNER_ROLES ?? []).map(String), ...conf(guild.id).trustedRoles]);
    if (added.some((r) => powerful.has(r.id))) { score = 100; instant = true; label = 'إعطاء رول موثوق أو رول أونر للبوت'; }
    else if (granted & P.Administrator) { score = 100; instant = true; label = 'إعطاء رول Administrator'; }
    else if (granted & DANGEROUS) { score = 35; label = 'إعطاء رول بصلاحيات خطيرة'; }
    else if (change('$remove')) { score = 5; label = 'سحب رولات عضو'; }
  } else if (entry.action === A.RoleUpdate || entry.action === A.RoleCreate) {
    const p = change('permissions');
    const gained = bits(p?.new) & ~bits(p?.old) & DANGEROUS;
    if (gained && entry.targetId === guild.id) { score = 100; instant = true; label = 'إعطاء صلاحيات خطيرة للجميع (@everyone)'; }
    else if (gained & P.Administrator) { score = entry.action === A.RoleUpdate ? 100 : 50; instant = entry.action === A.RoleUpdate; label = 'إضافة Administrator لرول'; }
    else if (gained) { score = 40; label = 'إضافة صلاحيات خطيرة لرول'; }
  } else if (entry.action === A.GuildUpdate && change('vanity_url_code')) {
    score = 100; instant = true; label = 'تغيير رابط السيرفر (Vanity)';
  } else if (entry.action === A.MemberUpdate && !change('communication_disabled_until')?.new) return null;
  return score ? { score, label, instant } : null;
}

function ingest(entry, guild) {
  const cfg = conf(guild.id);
  if (!cfg?.enabled || !entry.executorId) return;
  const gs = state(guild.id);
  if (gs.seen.has(entry.id)) return;
  gs.seen.set(entry.id, Date.now());
  if (entry.targetId) gs.handled.set(`${entry.action}:${entry.targetId}`, Date.now());
  capture(entry, guild);
  const actorId = entry.executorId;
  if (actorId === client.user.id) return;

  if (entry.action === A.MemberRoleUpdate && cfg.quarantine[entry.targetId] && entry.changes.some((x) => x.key === '$add')) {
    if (actorId === guild.ownerId) release(guild, entry.targetId, false).catch(() => null);
    else enforceQuarantine(guild, entry.targetId);
  }

  const verdict = judge(entry, guild);
  if (!verdict) return;
  if (!gs.actors.has(actorId)) gs.actors.set(actorId, { id: actorId, events: [], incident: null, quietUntil: 0 });
  const actor = gs.actors.get(actorId);
  const now = Date.now();
  const at = Math.min(now, entry.createdTimestamp || now);
  const tier = tierOf(guild, actorId, entry);
  actor.events = actor.events.filter((x) => x.t > now - LONG_WINDOW);
  const signature = OVERWRITES.has(entry.action) ? JSON.stringify([entry.action, entry.extra?.id, entry.changes]) : null;
  if (signature) {
    // Editing a category also edits every channel synced with it; that is one action, not fifty.
    const twins = actor.events.filter((x) => x.signature === signature && x.t > at - SHORT_WINDOW);
    const parentId = guild.channels.cache.get(entry.targetId)?.parentId;
    if (parentId && twins.some((x) => x.entry.targetId === parentId)) verdict.score = 0;
    for (const x of twins) if (guild.channels.cache.get(x.entry.targetId)?.parentId === entry.targetId) x.score = 0;
  }
  if ([A.ChannelCreate, A.RoleCreate].includes(entry.action)) gs.createdBy.set(entry.targetId, actorId);
  if ([A.ChannelDelete, A.RoleDelete].includes(entry.action) && ownCreation(gs, entry, tier === 'bot')) {
    // Temporary voice rooms and tickets: opening and closing your own room is not damage.
    verdict.score = 0;
    const created = actor.events.find((x) => x.entry.targetId === entry.targetId && [A.ChannelCreate, A.RoleCreate].includes(x.entry.action));
    if (created) created.score = 0;
  }
  actor.events.push({ t: at, score: verdict.score, label: verdict.label, signature, entry });

  if (actor.incident) { undo(entry, actor.incident); return; }
  if (tier === 'exempt') return;
  if (cfg.quarantine[actorId] && tier !== 'owner') { convict(guild, actor, tier, 'نشاط من حساب معزول'); return; }
  if (now < actor.quietUntil) return;

  if (verdict.instant && !['owner', 'trusted'].includes(tier)) { convict(guild, actor, tier, verdict.label); return; }
  const reason = overLimit(actor, tierLimit(cfg, tier), at);
  if (reason && signature) {
    // Permission edits are fully reversible, so wait a moment for the category entry that would explain them.
    actor.recheck ??= setTimeout(() => {
      actor.recheck = null;
      const still = !actor.incident && Date.now() >= actor.quietUntil && overLimit(actor, tierLimit(cfg, tier), at);
      if (still) convict(guild, actor, tier, still);
    }, 700);
  } else if (reason) convict(guild, actor, tier, reason);
  else if (tier === 'staff' && verdict.score && [A.ChannelDelete, A.RoleDelete].includes(entry.action)) {
    // Several accounts, each staying under its own limit.
    gs.destroyers = gs.destroyers.filter((x) => x.t > now - SHORT_WINDOW);
    gs.destroyers.push({ t: now, id: actorId });
    const ids = new Set(gs.destroyers.map((x) => x.id));
    if (gs.destroyers.length >= 6 && ids.size >= 2) for (const id of ids) if (!gs.actors.get(id)?.incident) convict(guild, gs.actors.get(id), 'staff', 'حذف منسق من أكثر من حساب');
  }
}

const ownCreation = (gs, entry, anyAge = false) => gs.createdBy.get(entry.targetId) === entry.executorId
  && (anyAge || SnowflakeUtil.timestampFrom(entry.targetId) > Date.now() - LONG_WINDOW);

function overLimit(actor, limit, at) {
  const recent = actor.events.filter((x) => x.t > at - SHORT_WINDOW);
  if (recent.reduce((sum, x) => sum + x.score, 0) >= limit) return `عمليات كثيرة خلال ثوانٍ (${summary(recent)})`;
  // Small edits weigh less over ten minutes, so an admin arranging rooms is not mistaken for a slow attack.
  const slow = actor.events.reduce((sum, x) => sum + (x.score >= 15 ? x.score : x.score / 4), 0);
  return slow >= limit * LONG_FACTOR ? `عمليات متكررة خلال 10 دقائق (${summary(actor.events)})` : null;
}

function summary(events) {
  const counts = new Map();
  for (const x of events) counts.set(x.label, (counts.get(x.label) ?? 0) + 1);
  return [...counts].map(([label, count]) => `${label} ×${count}`).join('، ') || 'لا يوجد';
}

// ───────────────────────── stopping and undoing ─────────────────────────

function convict(guild, actor, tier, reason) {
  const cfg = conf(guild.id);
  const gs = state(guild.id);
  const now = Date.now();
  const inc = {
    id: `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, guildId: guild.id, actorId: actor.id, tier, reason, at: now,
    kind: tier === 'owner' ? 'owner' : cfg.mode === 'observe' ? 'observe' : 'enforce',
    entries: actor.events.map((x) => x.entry), summary: summary(actor.events), stats: new Map(), failed: [], lost: new Map(), pending: 0, messages: []
  };
  incidents.set(inc.id, inc);
  if (inc.kind !== 'enforce') {
    actor.quietUntil = now + LONG_WINDOW;
    announce(guild, inc);
    return inc;
  }
  gs.lastIncidentAt = now;
  actor.incident = inc;
  inc.contained = contain(guild, inc); // The request leaves before anything else is prepared.
  for (const entry of inc.entries) undo(entry, inc);
  sweepWebhooks(guild, inc);
  inc.contained.then(() => { announce(guild, inc); follow(guild, inc); });
  return inc;
}

const canManage = (guild, role) => !role.managed && role.id !== guild.id && role.comparePositionTo(guild.members.me.roles.highest) < 0;

async function contain(guild, inc) {
  const cfg = conf(guild.id);
  const id = inc.actorId;
  const member = guild.members.cache.get(id) ?? await guild.members.fetch(id).catch(() => null);
  const started = Date.now();
  const jail = cfg.quarantine[id] ?? { roles: [], managed: [], at: Date.now(), reason: inc.reason };
  const isBot = Boolean(member?.user.bot);
  let work;
  if (cfg.punishment === 'ban' || (isBot && inc.tier === 'newbot')) {
    if (member) jail.roles = [...new Set([...jail.roles, ...member.roles.cache.filter((r) => canManage(guild, r)).map((r) => r.id)])];
    work = isBot ? client.rest.delete(Routes.guildMember(guild.id, id), { reason: REASON }) : client.rest.put(Routes.guildBan(guild.id, id), { body: {}, reason: `${REASON}: ${inc.reason}`.slice(0, 400) });
    jail.banned = !isBot;
  } else if (member) {
    const removed = member.roles.cache.filter((r) => canManage(guild, r));
    const kept = member.roles.cache.filter((r) => r.id !== guild.id && !removed.has(r.id));
    jail.roles = [...new Set([...jail.roles, ...removed.map((r) => r.id)])];
    work = client.rest.patch(Routes.guildMember(guild.id, id), { body: { roles: kept.map((r) => r.id) }, reason: `${REASON}: ${inc.reason}`.slice(0, 400) });
    if (isBot) {
      // A bot's own role cannot be taken away, so its permissions are emptied instead.
      for (const role of kept.filter((r) => r.managed && r.comparePositionTo(guild.members.me.roles.highest) < 0).values()) {
        if (!jail.managed.some((x) => x.id === role.id)) jail.managed.push({ id: role.id, permissions: role.permissions.bitfield.toString() });
        work = Promise.all([work, client.rest.patch(Routes.guildRole(guild.id, role.id), { body: { permissions: '0' }, reason: REASON })]);
      }
    }
    inc.above = kept.filter((r) => !r.managed && r.permissions.any(DANGEROUS)).map((r) => r.name);
  }
  cfg.quarantine[id] = jail;
  try {
    await (work ?? Promise.resolve());
    inc.stoppedIn = Date.now() - inc.at;
    inc.stopped = member || cfg.punishment === 'ban' ? !inc.above?.length : true;
    inc.left = !member;
    if (member && !isBot && !jail.banned) {
      await client.rest.patch(Routes.guildMember(guild.id, id), { body: { communication_disabled_until: new Date(Date.now() + 24 * 60 * MIN).toISOString() }, reason: REASON }).catch(() => null);
    }
  } catch (error) {
    inc.stopped = false;
    inc.stopError = errText(error);
  }
  inc.requestMs = Date.now() - started;
  try { save(); } catch (error) { console.error('[shield] cannot save quarantine:', error.message); }
}

function enforceQuarantine(guild, userId) {
  const gs = state(guild.id);
  const key = `jail:${userId}`;
  once(gs, key, async () => {
    const member = guild.members.cache.get(userId);
    if (!member || !conf(guild.id)?.quarantine[userId]) return;
    const kept = member.roles.cache.filter((r) => r.id !== guild.id && !canManage(guild, r)).map((r) => r.id);
    await client.rest.patch(Routes.guildMember(guild.id, userId), { body: { roles: kept }, reason: REASON });
  }).catch((error) => console.error('[shield] quarantine not enforced:', errText(error)));
}

/** At most one running and one following request per target, however many changes arrive. */
function once(gs, key, fn) {
  const current = gs.coalesce.get(key);
  if (current) { current.next ??= current.promise.catch(() => null).then(() => { gs.coalesce.delete(key); return once(gs, key, fn); }); return current.next; }
  const item = { promise: null, next: null };
  gs.coalesce.set(key, item);
  item.promise = fn().finally(() => { if (!item.next) gs.coalesce.delete(key); });
  return item.promise;
}

function track(guild, inc, label, promise) {
  inc.pending += 1;
  inc.finishedAt = null;
  background(guild, promise).then((done) => { if (done !== false) inc.stats.set(label, (inc.stats.get(label) ?? 0) + 1); }, (error) => { inc.failed.push(`${label}: ${errText(error)}`); })
    .finally(() => { inc.pending -= 1; if (inc.contained) inc.contained.then(() => follow(guild, inc)); });
}

/** Follows the repairs to the end: updates the report meanwhile, verifies the result, then reports it. */
async function follow(guild, inc) {
  if (inc.following) return;
  inc.following = true;
  const gs = state(guild.id);
  const started = Date.now();
  let shown = started;
  let rounds = 0;
  for (let quiet = 0; quiet < 3;) {
    await wait(500);
    if (inc.pending || gs.busy) {
      quiet = 0;
      if (Date.now() - shown > (Date.now() - started > MIN ? MIN : 10 * SEC)) { shown = Date.now(); announce(guild, inc); }
    } else {
      quiet += 1;
      if (quiet === 2 && rounds < 3 && verify(guild)) { rounds += 1; quiet = 0; }
    }
  }
  inc.finishedAt = Math.max(gs.lastWorkAt, inc.at);
  inc.following = false;
  announce(guild, inc);
}

function undo(entry, inc) {
  if (entry.shieldUndone) return;
  entry.shieldUndone = true;
  const guild = client.guilds.cache.get(inc.guildId);
  if (!guild) return;
  const gs = state(guild.id);
  const id = entry.targetId;
  const go = (label, promise) => track(guild, inc, label, promise);
  const del = (rest, route) => rest.delete(route, { reason: REASON }).catch((error) => { if (error.status !== 404) throw error; return false; });

  if ([A.ChannelDelete, A.RoleDelete].includes(entry.action) && ownCreation(gs, entry)) return;
  switch (entry.action) {
    case A.ChannelDelete: go('رومات رجعت', gs.groupIds.has(id) ? leaveToGroups(guild, id, 'channel') : recreateChannel(guild, id)); break;
    case A.RoleDelete: go('رولات رجعت', gs.groupIds.has(id) ? leaveToGroups(guild, id, 'role') : recreateRole(guild, id)); break;
    case A.ChannelCreate: go('رومات المخرب انحذفت', del(lane(), Routes.channel(id))); break;
    case A.RoleCreate: go('رولات المخرب انحذفت', del(lane(), Routes.guildRole(guild.id, id))); break;
    case A.ChannelUpdate: case A.ChannelOverwriteCreate: case A.ChannelOverwriteUpdate: case A.ChannelOverwriteDelete:
      go('تعديلات رومات انلغت', once(gs, `c:${id}`, () => revertChannel(guild, id, entry))); break;
    case A.RoleUpdate: go('تعديلات رولات انلغت', once(gs, `r:${id}`, () => revertRole(guild, id))); break;
    case A.MemberRoleUpdate: {
      const list = (key) => (entry.changes.find((x) => x.key === key)?.new ?? []).map((r) => r.id);
      if (id !== inc.actorId) go('رولات أعضاء انضبطت', Promise.all(list('$remove').map((r) => currentId(guild, r, 'role'))).then((add) => fixMember(guild, id, { add: add.filter(Boolean), remove: list('$add') })));
      break;
    }
    case A.MemberBanAdd: go('باندات انفكت', del(lane(), Routes.guildBan(guild.id, id))); break;
    case A.MemberUpdate: go('تايم أوت انشال', lane().patch(Routes.guildMember(guild.id, id), { body: { communication_disabled_until: null }, reason: REASON })); break;
    case A.BotAdd: go('بوتات انطردت', del(client.rest, Routes.guildMember(guild.id, id))); break;
    case A.WebhookCreate: go('ويب هوك انحذف', del(client.rest, Routes.webhook(id))); break;
    case A.GuildUpdate: go('إعدادات السيرفر رجعت', revertGuild(guild, entry, inc)); break;
    case A.EmojiDelete: go('إيموجي رجع', restoreAsset(guild, id, 'emoji')); break;
    case A.StickerDelete: go('ستيكر رجع', restoreAsset(guild, id, 'sticker')); break;
    case A.MemberKick: lose(inc, 'أعضاء انطردوا'); break;
    case A.MemberPrune: lose(inc, 'أعضاء انطردوا بـ Prune', entry.extra?.removed || 1); break;
    default: lose(inc, ACTIONS[entry.action]?.[1] ?? 'عملية');
  }
}

const lose = (inc, label, count = 1) => inc.lost.set(label, (inc.lost.get(label) ?? 0) + count);

/** The groups system recreates its own rooms and roles. Step in only if it did not. */
async function leaveToGroups(guild, id, kind) {
  const d = originalOf(guild, id, kind);
  await wait(12 * SEC);
  const cache = kind === 'role' ? guild.roles.cache : guild.channels.cache;
  const found = cache.find((x) => x.id !== id && x.name === d?.name && (kind === 'role' || x.type === d.type) && SnowflakeUtil.timestampFrom(x.id) > Date.now() - 60 * SEC);
  if (found) return true;
  return kind === 'role' ? recreateRole(guild, id) : recreateChannel(guild, id);
}

const AUDIT_CHANNEL_KEYS = new Set(['name', 'topic', 'nsfw', 'bitrate', 'user_limit', 'rate_limit_per_user', 'rtc_region', 'video_quality_mode', 'default_auto_archive_duration', 'available_tags']);

async function revertChannel(guild, id, entry) {
  const gs = state(guild.id);
  if (gs.gone.has(id)) return false;
  const d = originalOf(guild, id, 'channel');
  if (!d) throw new Error('لا توجد نسخة قبل التعديل');
  const live = guild.channels.cache.get(id);
  const wanted = channelBody(guild, d);
  const current = live ? channelBody(guild, channelData(live)) : {};
  const touched = new Set(entry.changes.map((x) => x.key).filter((key) => AUDIT_CHANNEL_KEYS.has(key)));
  const body = Object.fromEntries(Object.entries(wanted).filter(([key, value]) => touched.has(key) || !same(value, current[key])));
  if (entry.action !== A.ChannelUpdate || !live || !same(d.permissionOverwrites, overwritesOf(live))) body.permission_overwrites = await mapOverwrites(guild, withLost(guild, id, d.permissionOverwrites));
  // Discord allows only two name or topic edits per ten minutes; the rest must not wait for them.
  const slow = {};
  for (const key of ['name', 'topic']) if (key in body) { slow[key] = body[key]; delete body[key]; }
  const parts = [body, slow].filter((part) => Object.keys(part).length);
  const rest = lane();
  await Promise.all(parts.map((part) => rest.patch(Routes.channel(id), { body: part, reason: REASON }).catch((error) => { if (error.status !== 404) throw error; })));
  return parts.length > 0;
}

async function revertRole(guild, id) {
  if (state(guild.id).gone.has(id)) return false;
  const d = originalOf(guild, id, 'role');
  if (!d) throw new Error('لا توجد نسخة قبل التعديل');
  const body = id === guild.id ? { permissions: d.permissions } : roleBody(d);
  if (d.managed) delete body.name;
  await lane().patch(Routes.guildRole(guild.id, id), { body, reason: REASON }).catch((error) => { if (error.status !== 404) throw error; });
  return true;
}

async function revertGuild(guild, entry, inc) {
  const d = entry.shieldBefore;
  if (!d) throw new Error('لا توجد نسخة من الإعدادات');
  const keys = new Set(entry.changes.map((x) => x.key));
  if (keys.has('vanity_url_code')) inc.failed.push(`رابط السيرفر تغيّر، ولا يقدر البوت يرجعه. ارجعه يدويًا فورًا${d.vanity ? ` إلى: ${d.vanity}` : ''}`);
  const edit = {};
  const map = {
    name: 'name', verification_level: 'verificationLevel', explicit_content_filter: 'explicitContentFilter', default_message_notifications: 'defaultMessageNotifications',
    afk_channel_id: 'afkChannel', afk_timeout: 'afkTimeout', system_channel_id: 'systemChannel', icon_hash: 'icon', banner_hash: 'banner'
  };
  for (const [key, field] of Object.entries(map)) if (keys.has(key)) edit[field] = d[field];
  if (!Object.keys(edit).length) return false;
  await guild.edit({ ...edit, reason: REASON });
  return true;
}

async function restoreAsset(guild, id, kind) {
  for (let i = 0; i < 10 && !state(guild.id).deleted.has(id); i += 1) await wait(200);
  const d = state(guild.id).deleted.get(id)?.data;
  if (!d) throw new Error('لا توجد صورة محفوظة');
  if (kind === 'emoji') await guild.emojis.create({ attachment: d.url, name: d.name, reason: REASON });
  else await guild.stickers.create({ file: d.url, name: d.name, tags: d.tags || d.name, description: d.description, reason: REASON });
  return true;
}

/** Webhooks keep working after their author loses every role, so recent ones are removed as well. */
function sweepWebhooks(guild, inc) {
  if (inc.tier === 'owner') return;
  guild.fetchWebhooks().then((hooks) => {
    const known = new Set(inc.entries.filter((x) => x.action === A.WebhookCreate).map((x) => x.targetId));
    for (const hook of hooks.values()) {
      if (hook.owner?.id === inc.actorId && !known.has(hook.id) && hook.createdTimestamp > Date.now() - 24 * 60 * MIN) {
        track(guild, inc, 'ويب هوك انحذف', client.rest.delete(Routes.webhook(hook.id), { reason: REASON }));
      }
    }
  }).catch(() => null);
}

/** Ends the quarantine and, unless asked otherwise, gives everything back. */
async function release(guild, userId, giveBack = true) {
  const cfg = conf(guild.id);
  const jail = cfg?.quarantine[userId];
  if (!jail) return false;
  delete cfg.quarantine[userId];
  const actor = state(guild.id).actors.get(userId);
  if (actor) { actor.incident = null; actor.events = []; }
  save();
  if (jail.banned) await guild.bans.remove(userId, REASON).catch(() => null);
  const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
  if (!member) return true;
  const work = [client.rest.patch(Routes.guildMember(guild.id, userId), { body: { communication_disabled_until: null }, reason: REASON }).catch(() => null)];
  if (giveBack) {
    const roles = (await Promise.all(jail.roles.map((id) => currentId(guild, id, 'role')))).filter(Boolean);
    work.push(client.rest.patch(Routes.guildMember(guild.id, userId), { body: { roles: [...new Set([...member._roles, ...roles])] }, reason: REASON }));
    for (const role of jail.managed) work.push(client.rest.patch(Routes.guildRole(guild.id, role.id), { body: { permissions: role.permissions }, reason: REASON }).catch(() => null));
  }
  await Promise.all(work);
  return true;
}

// ───────────────────────── reports ─────────────────────────

const embed = (title, text) => require('../utils/colorManager').createEmbed().setTitle(title).setDescription(String(text).slice(0, 4000));
const button = (id, label, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
const row = (...items) => new ActionRowBuilder().addComponents(...items);
const TIERS = { owner: 'صاحب السيرفر', trusted: 'موثوق', staff: 'إداري', bot: 'بوت', newbot: 'بوت جديد' };

function report(inc) {
  const lines = [`**الفاعل:** <@${inc.actorId}> (${TIERS[inc.tier] ?? inc.tier})`, `**السبب:** ${inc.reason}`];
  if (inc.kind === 'observe') lines.push(`**العمليات:** ${inc.summary}`, '', 'وضع المراقبة شغال، فما سويت شيئًا. لو كان التنفيذ مفعّل كنت أوقفته ورجّعت اللي سواه.');
  else if (inc.kind === 'owner') lines.push(`**العمليات:** ${inc.summary}`, '', 'ما أقدر أوقف صاحب السيرفر. إذا مو أنت، غيّر كلمة المرور فورًا ثم اضغط «تراجع عن العمليات».');
  else {
    lines.push(inc.left ? '**الإيقاف:** خرج من السيرفر قبل ما أوقفه' : inc.stopped ? `**الإيقاف:** ✅ خلال ${inc.stoppedIn}ms`
      : `**الإيقاف:** ❌ ${inc.above?.length ? `معه رول أعلى من رول البوت (${inc.above.join('، ')})، نزّل الرول أو اسحبه يدويًا الآن` : inc.stopError}`);
  }
  if (inc.stats.size) lines.push('', ...[...inc.stats].map(([label, count]) => `• ${label}: **${count}**`));
  if (inc.pending) lines.push(`⏳ الإصلاح مستمر، باقي ${inc.pending}`);
  const returning = memberLimit.waiting();
  if (inc.kind === 'enforce' && returning) lines.push(`⏳ إرجاع الرولات لأصحابها مستمر في الخلفية (باقي ${returning})`);
  if (inc.finishedAt && inc.stats.size) lines.push(`**مدة الإصلاح:** ${((inc.finishedAt - (inc.reverted || inc.at)) / 1000).toFixed(1)} ثانية`);
  if (inc.lost.size) lines.push('', '**ما ينرجع تلقائيًا:**', ...[...inc.lost].map(([label, count]) => `• ${label}: ${count}`));
  if (inc.failed.length) lines.push('', '**تحتاج تدخلك:**', ...[...new Set(inc.failed)].slice(0, 8).map((text) => `• ${text}`));
  if (state(inc.guildId).remap.size && inc.finishedAt) lines.push('', 'الرومات والرولات الراجعة لها أرقام جديدة. أعد تشغيل البوت مرة لتتحدث في إعداداته.');
  const buttons = [];
  if (inc.kind === 'owner' && !inc.reverted) buttons.push(button(`shield_revert:${inc.guildId}:${inc.id}`, 'تراجع عن العمليات', ButtonStyle.Danger));
  if (inc.kind === 'enforce') buttons.push(button(`shield_free:${inc.guildId}:${inc.actorId}`, 'إلغاء العقوبة', ButtonStyle.Success), button(`shield_ban:${inc.guildId}:${inc.actorId}`, 'باند', ButtonStyle.Danger));
  const title = { observe: '👁️ حماية: مراقبة', owner: '⚠️ نشاط كبير من صاحب السيرفر', enforce: '🚨 حماية: تم التدخل' }[inc.kind];
  return { embeds: [embed(title, lines.join('\n'))], components: buttons.length ? [row(...buttons)] : [] };
}

async function sendAlert(guild, payload, avoid) {
  const cfg = conf(guild.id);
  const people = [...new Set([guild.ownerId, ...(global.BOT_OWNERS ?? []).map(String)])].filter((id) => id === guild.ownerId || id !== avoid).slice(0, 4);
  const channelId = cfg?.logChannelId && await currentId(guild, cfg.logChannelId, 'channel');
  const sends = people.map((id) => client.users.fetch(id).then((user) => user.send(payload)));
  if (channelId) sends.push(client.channels.fetch(channelId).then((channel) => channel.send({ ...payload, allowedMentions: { parse: [] } })));
  return (await Promise.allSettled(sends)).filter((x) => x.status === 'fulfilled').map((x) => x.value);
}

function announce(guild, inc) {
  inc.queue = (inc.queue ?? Promise.resolve()).then(async () => {
    const payload = report(inc);
    if (inc.messages.length) await Promise.allSettled(inc.messages.map((message) => message.edit(payload)));
    else inc.messages = await sendAlert(guild, payload, inc.actorId);
  }).catch((error) => console.error('[shield] report failed:', errText(error)));
}

// ───────────────────────── readiness ─────────────────────────

function health(guild) {
  const me = guild.members.me;
  const bad = [];
  const warn = [];
  const missing = Object.keys(NEEDED).filter((name) => !me.permissions.has(P[name]));
  if (missing.length) bad.push(`البوت ناقصه صلاحيات: ${missing.map((name) => NEEDED[name]).join('، ')}`);
  if (!client.options.intents.has(GatewayIntentBits.GuildModeration)) bad.push('البوت ما يستقبل سجل التدقيق (GuildModeration)');
  const strong = guild.roles.cache.filter((r) => r.id !== guild.id && r.permissions.any(DANGEROUS));
  const above = strong.filter((r) => r.comparePositionTo(me.roles.highest) > 0);
  if (above.size) bad.push(`رولات خطيرة فوق رول البوت وما يقدر يوقف أصحابها: ${above.map((r) => r.name).slice(0, 8).join('، ')}`);
  if (guild.roles.everyone.permissions.any(DANGEROUS)) bad.push('رول @everyone معه صلاحيات خطيرة');
  const admins = guild.members.cache.filter((m) => !m.user.bot && m.id !== guild.ownerId && m.permissions.has(P.Administrator));
  if (admins.size > 5) warn.push(`${admins.size} أعضاء معهم Administrator. كل ما قلّوا زادت الحماية`);
  const cfg = conf(guild.id);
  const bots = guild.members.cache.filter((m) => m.user.bot && m.id !== me.id && m.permissions.any(DANGEROUS) && !cfg?.trustedUsers.includes(m.id));
  if (bots.size) warn.push(`بوتات معها صلاحيات خطيرة وغير موثوقة: ${bots.map((m) => m.user.username).slice(0, 8).join('، ')}. أضف اللي تعتمد عليه للموثوقين`);
  if (guild.members.cache.size < guild.memberCount * 0.9) warn.push('قائمة الأعضاء ما اكتمل تحميلها، فممكن ما ترجع الرولات المحذوفة لكل أصحابها');
  const base = baseline(guild.id);
  if (!base) warn.push('ما فيه نسخة أساسية معتمدة');
  else if (Date.now() - base.createdAt > 30 * 24 * 60 * MIN) warn.push('النسخة الأساسية أقدم من 30 يومًا، اعتمد نسخة جديدة');
  return { bad, warn };
}

const healthText = ({ bad, warn }) => [...bad.map((x) => `❌ ${x}`), ...warn.map((x) => `⚠️ ${x}`)].join('\n') || '✅ كل شيء جاهز';

// ───────────────────────── backups ─────────────────────────

const db = () => require('../utils/database').getDatabase();
let tableReady = null;
const ensureTable = () => (tableReady ??= db().run('CREATE TABLE IF NOT EXISTS guild_backups (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT, user_id TEXT, name TEXT, snapshot_json TEXT, hash TEXT, created_at INTEGER)')
  .catch((error) => { tableReady = null; throw error; }));

async function snapshot(guild, { full = false } = {}) {
  const roles = guild.roles.cache.filter((r) => r.id !== guild.id && !r.managed).map(roleData).sort((a, b) => a.position - b.position);
  const channels = guild.channels.cache.filter((c) => !c.isThread()).map(channelData);
  const holders = {};
  for (const m of guild.members.cache.values()) for (const id of m._roles) (holders[id] ??= []).push(m.id);
  const snap = {
    version: 2, guildId: guild.id, guildName: guild.name, createdAt: Date.now(), everyone: guild.roles.everyone.permissions.bitfield.toString(),
    settings: guildData(guild), roles, channels, holders,
    emojis: guild.emojis.cache.map((e) => ({ id: e.id, name: e.name, url: e.imageURL() })),
    stickers: guild.stickers.cache.map((s) => ({ id: s.id, name: s.name, url: s.url, description: s.description, tags: s.tags }))
  };
  if (full) {
    const pool = limiter(6);
    await Promise.all(channels.filter((d) => [T.GuildText, T.GuildAnnouncement].includes(d.type)).map((d) => pool(async () => {
      const messages = await guild.channels.cache.get(d.id)?.messages.fetch({ limit: 100, cache: false }).catch(() => null);
      d.messages = messages ? [...messages.values()].reverse().map((m) => ({
        username: m.author.username, avatar: m.author.displayAvatarURL(), content: m.content, embeds: m.embeds.map((e) => e.toJSON()),
        attachments: m.attachments.map((x) => x.url), timestamp: m.createdTimestamp
      })) : [];
    })));
    snap.bans = await guild.bans.fetch().then((bans) => bans.map((b) => ({ id: b.user.id, reason: b.reason ?? null })), () => []);
  }
  return snap;
}

const fingerprint = (snap) => require('crypto').createHash('sha256').update(JSON.stringify([snap.roles, snap.channels.map(({ messages, ...x }) => x), snap.settings])).digest('hex');

async function saveBackup(guild, userId, name, snap) {
  await ensureTable();
  const result = await db().run('INSERT INTO guild_backups (guild_id, user_id, name, snapshot_json, hash, created_at) VALUES (?, ?, ?, ?, ?, ?)', [guild.id, userId, name, JSON.stringify(snap), fingerprint(snap), Date.now()]);
  return result.id;
}

async function loadBackup(guildId, id) {
  await ensureTable();
  const found = await db().get('SELECT * FROM guild_backups WHERE id = ? AND guild_id = ?', [id, guildId]);
  if (!found) return null;
  const snap = JSON.parse(found.snapshot_json);
  if (!Array.isArray(snap?.roles) || !Array.isArray(snap?.channels)) throw new Error('النسخة تالفة');
  return { ...found, snap };
}

async function autoBackup(guild) {
  const gs = state(guild.id);
  if (gs.busy || Date.now() - gs.lastIncidentAt < 60 * MIN) return false; // Never save a damaged server.
  const snap = await snapshot(guild);
  await ensureTable();
  const last = await db().get("SELECT id, hash FROM guild_backups WHERE guild_id = ? AND user_id = 'shield-auto' ORDER BY id DESC LIMIT 1", [guild.id]);
  if (last?.hash === fingerprint(snap)) { // Same rooms and roles: only refresh who holds which role.
    await db().run('UPDATE guild_backups SET snapshot_json = ? WHERE id = ?', [JSON.stringify(snap), last.id]);
    return false;
  }
  await saveBackup(guild, 'shield-auto', `تلقائية ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`, snap);
  await db().run("DELETE FROM guild_backups WHERE guild_id = ? AND user_id = 'shield-auto' AND id NOT IN (SELECT id FROM guild_backups WHERE guild_id = ? AND user_id = 'shield-auto' ORDER BY id DESC LIMIT ?)", [guild.id, guild.id, AUTO_KEEP]);
  return true;
}

function setBaseline(guild, snap) {
  const { emojis, stickers, ...base } = snap;
  base.createdAt = Date.now();
  base.channels = base.channels.map(({ messages, ...x }) => x);
  state(guild.id).baseline = base;
  writeJson(baselinePath(guild.id), base);
}

/** Pairs every saved item with the live one: same id first, then a single item of the same name. */
async function compare(guild, snap) {
  const out = { roles: [], channels: [] };
  const usedRoles = new Set();
  for (const d of snap.roles) {
    if (d.managed) continue;
    let id = await currentId(guild, d.id, 'role');
    if (!id) { const m = guild.roles.cache.filter((r) => !r.managed && r.name === d.name && !snap.roles.some((x) => x.id === r.id) && !usedRoles.has(r.id)); if (m.size === 1) id = m.first().id; }
    if (id) usedRoles.add(id);
    out.roles.push([d, id]);
  }
  const parentName = (d) => snap.channels.find((x) => x.id === d.parentId)?.name ?? null;
  const used = new Set();
  for (const d of snap.channels) {
    let id = await currentId(guild, d.id, 'channel');
    if (!id) { const m = guild.channels.cache.filter((c) => c.type === d.type && c.name === d.name && !used.has(c.id) && (c.parent?.name ?? null) === parentName(d) && !snap.channels.some((x) => x.id === c.id)); if (m.size === 1) id = m.first().id; }
    if (id) used.add(id);
    out.channels.push([d, id]);
  }
  out.missingRoles = out.roles.filter(([, id]) => !id).length;
  out.missingChannels = out.channels.filter(([, id]) => !id).length;
  return out;
}

/** Restores the chosen parts side by side. Additions made after the backup are kept. */
async function restore(guild, snap, scopes, { onlyMissing = false } = {}) {
  const gs = state(guild.id);
  const result = { at: Date.now(), done: new Map(), failed: [] };
  const count = (label, promise) => promise.then((ok) => { if (ok !== false) result.done.set(label, (result.done.get(label) ?? 0) + 1); }, (error) => result.failed.push(`${label}: ${errText(error)}`));
  gs.busy += 1;
  try {
    const pairs = await compare(guild, snap);
    const seed = (d, kind) => { gs.deleted.set(d.id, { kind, at: Date.now(), data: d, children: new Set(), holders: snap.holders?.[d.id] ?? [] }); gs.gone.add(d.id); };
    for (const [d, id] of [...pairs.roles, ...pairs.channels]) if (id && id !== d.id) gs.alias.set(d.id, id);
    const missingRoles = scopes.has('roles') ? pairs.roles.filter(([, id]) => !id).map(([d]) => d) : [];
    const missingChannels = scopes.has('channels') ? pairs.channels.filter(([, id]) => !id).map(([d]) => d) : [];
    for (const d of missingRoles) seed(d, 'role');
    for (const d of missingChannels) seed({ ...d, permissionOverwrites: d.permissionOverwrites ?? [] }, 'channel');

    const work = [
      ...missingRoles.map((d) => count('رولات رجعت', recreateRole(guild, d.id))),
      // Categories go first so their channels can wait for them.
      ...[...missingChannels].sort((a, b) => (b.type === T.GuildCategory) - (a.type === T.GuildCategory) || a.position - b.position)
        .map((d) => count('رومات رجعت', recreateChannel(guild, d.id).then((newId) => { if (scopes.has('messages')) return replay(guild, newId, d.messages).then(() => true); return true; })))
    ];
    if (!onlyMissing) {
      const top = guild.members.me.roles.highest;
      if (scopes.has('roles')) for (const [d, id] of pairs.roles.filter(([, x]) => x)) {
        const live = guild.roles.cache.get(id);
        if (!live || live.comparePositionTo(top) >= 0) continue;
        const now = roleData(live);
        if (now.name === d.name && now.color === (Number(d.color) || 0) && now.permissions === String(d.permissions) && now.hoist === Boolean(d.hoist) && now.mentionable === Boolean(d.mentionable)) continue;
        work.push(count('رولات تعدلت', lane().patch(Routes.guildRole(guild.id, id), { body: roleBody({ ...d, color2: d.color2 ?? now.color2, color3: d.color3 ?? now.color3 }), reason: REASON })));
      }
      if (scopes.has('channels')) for (const [d, id] of pairs.channels.filter(([, x]) => x)) {
        work.push((async () => {
          const live = guild.channels.cache.get(id);
          if (!live) return;
          const current = channelBody(guild, channelData(live));
          const known = Object.keys(d);
          const body = Object.fromEntries(Object.entries(channelBody(guild, { ...channelData(live), ...Object.fromEntries(known.map((k) => [k, d[k]])), type: live.type })).filter(([key, value]) => !same(value, current[key])));
          const overwrites = await mapOverwrites(guild, d.permissionOverwrites);
          const sorted = (list) => [...list].sort((a, b) => a.id.localeCompare(b.id));
          if (!same(sorted(overwrites), sorted(overwritesOf(live)))) body.permission_overwrites = overwrites;
          const parent = d.parentId ? await currentId(guild, d.parentId, 'channel') : null;
          if (parent && parent !== live.parentId) body.parent_id = parent;
          if (Object.keys(body).length) await count('رومات تعدلت', client.rest.patch(Routes.channel(id), { body, reason: REASON }));
        })());
      }
    }
    if (scopes.has('members')) {
      const wanted = new Map();
      for (const [roleId, users] of Object.entries(snap.holders ?? {})) for (const userId of users) wanted.set(userId, [...(wanted.get(userId) ?? []), roleId]);
      for (const m of snap.members ?? []) wanted.set(m.id, m.roles);
      for (const [userId, roles] of wanted) {
        const member = guild.members.cache.get(userId);
        if (!member || member.user.bot || userId === guild.ownerId) continue;
        work.push(count('أعضاء رجعت رولاتهم', Promise.all(roles.map((id) => currentId(guild, id, 'role'))).then((ids) => {
          const add = ids.filter((id) => id && id !== guild.id && !member._roles.includes(id) && !guild.roles.cache.get(id)?.managed);
          return add.length ? fixMember(guild, userId, { add }) : false;
        })));
      }
    }
    if (scopes.has('settings') && snap.settings) {
      const { name, icon, verificationLevel, explicitContentFilter, defaultMessageNotifications, afkTimeout } = snap.settings;
      const edit = Object.fromEntries(Object.entries({ name, verificationLevel, explicitContentFilter, defaultMessageNotifications, afkTimeout }).filter(([key, value]) => value !== undefined && value !== guild[key]));
      if (icon && icon !== guild.iconURL({ extension: 'png', size: 1024 })) edit.icon = icon;
      if (Object.keys(edit).length) work.push(count('إعدادات السيرفر', guild.edit({ ...edit, reason: REASON }).then(() => true)));
    }
    if (scopes.has('assets')) {
      for (const e of snap.emojis ?? []) if (!guild.emojis.cache.some((x) => x.name === e.name)) work.push(count('إيموجي', guild.emojis.create({ attachment: e.url, name: e.name, reason: REASON }).then(() => true)));
      for (const s of snap.stickers ?? []) if (!guild.stickers.cache.some((x) => x.name === s.name)) work.push(count('ستيكر', guild.stickers.create({ file: s.url, name: s.name, tags: s.tags || s.name, description: s.description, reason: REASON }).then(() => true)));
    }
    if (scopes.has('bans')) for (const b of snap.bans ?? []) work.push(count('باندات', lane().put(Routes.guildBan(guild.id, b.id), { body: {}, reason: b.reason ?? REASON }).then(() => true)));
    await Promise.all(work);
  } finally { gs.busy -= 1; gs.alias.clear(); }
  result.ms = Date.now() - result.at;
  return result;
}

async function replay(guild, channelId, messages) {
  if (!messages?.length) return;
  const { WebhookClient } = require('discord.js');
  const hook = await client.rest.post(Routes.channelWebhooks(channelId), { body: { name: 'Backup' }, reason: REASON });
  const sender = new WebhookClient({ id: hook.id, token: hook.token }, { rest: client.options.rest });
  try {
    for (const m of messages) {
      const content = [m.content, ...(m.attachments ?? [])].filter(Boolean).join('\n').slice(0, 2000);
      if (!content && !m.embeds?.length) continue;
      await sender.send({ content: content || undefined, embeds: (m.embeds ?? []).slice(0, 10), username: String(m.username || 'عضو').replace(/discord|clyde/gi, '-').slice(0, 80), avatarURL: m.avatar, allowedMentions: { parse: [] } }).catch(() => null);
    }
  } finally { sender.destroy?.(); await client.rest.delete(Routes.webhook(hook.id), { reason: REASON }).catch(() => null); }
}

const resultText = (r) => [
  `انتهت خلال ${(r.ms / 1000).toFixed(1)} ثانية.`,
  ...([...r.done].map(([label, n]) => `• ${label}: **${n}**`)), r.done.size ? null : 'ما فيه شيء يحتاج استعادة.',
  r.failed.length ? `\n**ما نجح (${r.failed.length}):**\n${[...new Set(r.failed)].slice(0, 8).map((x) => `• ${x}`).join('\n')}` : null
].filter(Boolean).join('\n');

// ───────────────────────── control panel ─────────────────────────

const isManager = (guild, user) => {
  if (!guild || conf(guild.id)?.quarantine[user.id]) return false;
  return user.id === guild.ownerId || Boolean(global.isBotOwner?.(guild.members.cache.get(user.id) || { id: user.id }));
};

function panel(guild) {
  const cfg = conf(guild.id, true);
  const base = baseline(guild.id);
  const check = health(guild);
  const trusted = [...cfg.trustedRoles.map((id) => `<@&${id}>`), ...cfg.trustedUsers.map((id) => `<@${id}>`)];
  const jailed = Object.keys(cfg.quarantine);
  const text = [
    `**الحالة:** ${cfg.enabled ? (cfg.mode === 'observe' ? '👁️ مراقبة فقط' : '🟢 مفعّلة') : '🔴 متوقفة'}`,
    `**العقوبة:** ${cfg.punishment === 'ban' ? 'باند' : 'سحب الرولات (قابل للتراجع)'}`,
    `**الحساسية:** ${SENSITIVITY[cfg.sensitivity]}`,
    `**أونرات البوت:** ${cfg.ownersExempt ? 'مستثنين' : 'لهم حد أعلى'}`,
    `**الموثوقون:** ${trusted.slice(0, 15).join(' ') || 'لا يوجد'}`,
    `**روم السجل:** ${cfg.logChannelId ? `<#${cfg.logChannelId}>` : 'الخاص فقط'}`,
    `**النسخة الأساسية:** ${base ? `<t:${Math.floor(base.createdAt / 1000)}:R> (${base.channels.length} روم، ${base.roles.length} رول)` : 'لا يوجد'}`,
    jailed.length ? `**المعزولون:** ${jailed.slice(0, 10).map((id) => `<@${id}>`).join(' ')}` : null,
    '', '**الجاهزية:**', healthText(check)
  ].filter((x) => x !== null).join('\n');
  const id = (name) => `shield_${name}:${guild.id}`;
  return {
    embeds: [embed('🛡️ الحماية والنسخ الاحتياطي', text)],
    components: [
      row(button(id('toggle'), cfg.enabled ? 'إيقاف' : 'تفعيل', cfg.enabled ? ButtonStyle.Danger : ButtonStyle.Success),
        button(id('mode'), cfg.mode === 'observe' ? 'تحويل للتنفيذ' : 'تحويل للمراقبة'),
        button(id('punish'), cfg.punishment === 'ban' ? 'العقوبة: باند' : 'العقوبة: سحب رولات'),
        button(id('sense'), `الحساسية: ${SENSITIVITY[cfg.sensitivity]}`),
        button(id('owners'), cfg.ownersExempt ? 'الأونرات: مستثنين' : 'الأونرات: حد أعلى')),
      row(button(id('trust'), 'الموثوقون', ButtonStyle.Primary), button(id('log'), 'روم السجل', ButtonStyle.Primary),
        button(id('base'), 'اعتماد نسخة أساسية', ButtonStyle.Primary), button(id('repair'), 'إصلاح الناقص', ButtonStyle.Primary), button(id('refresh'), 'تحديث')),
      row(button(id('new'), 'نسخة احتياطية جديدة', ButtonStyle.Success), button(id('list'), 'استعادة نسخة'), ...(jailed.length ? [button(id('jail'), 'المعزولون')] : []))
    ]
  };
}

const SCOPES = [
  ['roles', 'الرولات'], ['channels', 'الرومات'], ['members', 'رولات الأعضاء'], ['settings', 'إعدادات السيرفر'],
  ['assets', 'الإيموجي والستيكرز'], ['messages', 'رسائل الرومات الراجعة'], ['bans', 'الباندات']
];

async function handle(interaction) {
  const [action, guildId, extra, more] = interaction.customId.slice('shield_'.length).split(':');
  const guild = client.guilds.cache.get(guildId);
  const quiet = { flags: MessageFlags.Ephemeral };
  if (!isManager(guild, interaction.user)) return interaction.reply({ content: 'هذه اللوحة لصاحب السيرفر وأونرات البوت فقط.', ...quiet });
  const cfg = conf(guild.id, true);
  const refresh = () => { save(); return interaction.update(panel(guild)); };
  const tellOwner = (what) => {
    if (interaction.user.id === guild.ownerId) return;
    client.users.fetch(guild.ownerId).then((owner) => owner.send({ embeds: [embed('🛡️ تغيير في إعدادات الحماية', `<@${interaction.user.id}>: ${what}`)] })).catch(() => null);
  };
  /** Runs long work after acknowledging, so the button never times out. */
  const long = async (fn, reply = true) => {
    if (reply) await interaction.deferReply(quiet); else await interaction.deferUpdate();
    fn().then((payload) => interaction.editReply(payload)).catch((error) => { console.error('[shield] panel action failed:', error); return interaction.editReply({ content: `❌ ما نجحت العملية: ${errText(error)}`, embeds: [], components: [] }); })
      .catch(() => null);
    return true;
  };

  switch (action) {
    case 'refresh': return refresh();
    case 'toggle':
      cfg.enabled = !cfg.enabled;
      if (cfg.enabled) { if (!baseline(guild.id)) setBaseline(guild, await snapshot(guild)); prepare(guild); autoBackup(guild).catch((error) => console.error('[shield] auto backup failed:', errText(error))); }
      tellOwner(cfg.enabled ? 'فعّل الحماية' : 'أوقف الحماية');
      return refresh();
    case 'mode': cfg.mode = cfg.mode === 'observe' ? 'enforce' : 'observe'; tellOwner(cfg.mode === 'observe' ? 'حوّل الحماية للمراقبة فقط' : 'حوّل الحماية للتنفيذ'); return refresh();
    case 'punish': cfg.punishment = cfg.punishment === 'ban' ? 'strip' : 'ban'; return refresh();
    case 'sense': {
      const keys = Object.keys(LIMITS);
      cfg.sensitivity = keys[(keys.indexOf(cfg.sensitivity) + 1) % keys.length];
      tellOwner(`غيّر الحساسية إلى ${SENSITIVITY[cfg.sensitivity]}`);
      return refresh();
    }
    case 'owners':
      if (interaction.user.id !== guild.ownerId) return interaction.reply({ content: 'هذا الخيار لصاحب السيرفر فقط.', ...quiet });
      cfg.ownersExempt = !cfg.ownersExempt; return refresh();
    case 'trust': {
      const menu = new MentionableSelectMenuBuilder().setCustomId(`shield_trustset:${guild.id}`).setPlaceholder('اختر الموثوقين (أعضاء، بوتات، رولات)').setMinValues(0).setMaxValues(25);
      const known = [...cfg.trustedRoles.filter((id) => guild.roles.cache.has(id)).map((id) => ({ id, type: 'role' })), ...cfg.trustedUsers.map((id) => ({ id, type: 'user' }))].slice(0, 25);
      if (known.length) menu.setDefaultValues(known);
      return interaction.reply({ content: 'اختيارك يستبدل القائمة الحالية. الموثوق له حد أعلى بثلاث مرات، وما هو مستثنى.', components: [row(menu)], ...quiet });
    }
    case 'trustset':
      if (interaction.roles.has(guild.id)) return interaction.reply({ content: 'ما ينفع توثيق @everyone.', ...quiet });
      cfg.trustedRoles = [...interaction.roles.keys()];
      cfg.trustedUsers = [...interaction.users.keys()];
      save();
      tellOwner(`غيّر الموثوقين إلى: ${[...cfg.trustedRoles.map((id) => `<@&${id}>`), ...cfg.trustedUsers.map((id) => `<@${id}>`)].join(' ') || 'لا أحد'}`);
      return interaction.update({ content: '✅ انحفظت قائمة الموثوقين.', components: [] });
    case 'log': return interaction.reply({ content: 'اختر روم التنبيهات. وتوصل نسخة منها لصاحب السيرفر في الخاص.', components: [row(new ChannelSelectMenuBuilder().setCustomId(`shield_logset:${guild.id}`).setChannelTypes(T.GuildText))], ...quiet });
    case 'logset': cfg.logChannelId = interaction.values[0]; save(); return interaction.update({ content: `✅ التنبيهات في <#${cfg.logChannelId}>.`, components: [] });
    case 'base': return long(async () => {
      if (Date.now() - state(guild.id).lastIncidentAt < 10 * MIN || state(guild.id).busy) return { content: '⚠️ فيه حادثة أو إصلاح قبل قليل. تأكد أن السيرفر سليم وانتظر 10 دقائق ثم اعتمد النسخة.' };
      setBaseline(guild, await snapshot(guild));
      return { content: '✅ اعتمدت وضع السيرفر الحالي كنسخة أساسية. ما تتغير إلا إذا ضغطت الزر مرة ثانية.' };
    });
    case 'repair': return long(async () => {
      const base = baseline(guild.id);
      if (!base) return { content: 'ما فيه نسخة أساسية. اعتمد نسخة أول.' };
      const diff = await compare(guild, base);
      if (!diff.missingRoles && !diff.missingChannels) return { content: '✅ ما فيه شيء ناقص عن النسخة الأساسية.' };
      const names = (list) => list.filter(([, id]) => !id).map(([d]) => d.name).slice(0, 30).join('، ');
      return {
        embeds: [embed('الناقص عن النسخة الأساسية', `**رومات (${diff.missingChannels}):** ${names(diff.channels) || '-'}\n**رولات (${diff.missingRoles}):** ${names(diff.roles) || '-'}\n\nتشمل اللي حذفتها أنت بعد اعتماد النسخة.`)],
        components: [row(button(`shield_repairgo:${guild.id}`, 'رجّع الناقص', ButtonStyle.Success))]
      };
    });
    case 'repairgo': return long(async () => ({ embeds: [embed('إصلاح الناقص', resultText(await restore(guild, baseline(guild.id), new Set(['roles', 'channels']), { onlyMissing: true })))], components: [] }), false);
    case 'new': return interaction.showModal(new ModalBuilder().setCustomId(`shield_newname:${guild.id}`).setTitle('نسخة احتياطية جديدة')
      .addComponents(row(new TextInputBuilder().setCustomId('name').setLabel('اسم النسخة').setStyle(TextInputStyle.Short).setMaxLength(80).setRequired(true))));
    case 'newname': return long(async () => {
      const name = interaction.fields.getTextInputValue('name').trim() || 'نسخة';
      const snap = await snapshot(guild, { full: true });
      await saveBackup(guild, interaction.user.id, name, snap);
      const messages = snap.channels.reduce((sum, c) => sum + (c.messages?.length ?? 0), 0);
      return { content: `✅ انحفظت **${name}**: ${snap.channels.length} روم، ${snap.roles.length} رول، ${messages} رسالة.\nالصور والملفات محفوظة كروابط، وتنتهي صلاحيتها مع الوقت.` };
    });
    case 'list': return long(async () => {
      await ensureTable();
      const list = await db().all('SELECT id, name, user_id, created_at FROM guild_backups WHERE guild_id = ? ORDER BY (user_id = ?), id DESC LIMIT 25', [guild.id, 'shield-auto']);
      if (!list.length) return { content: 'ما فيه نسخ محفوظة.' };
      const menu = new StringSelectMenuBuilder().setCustomId(`shield_pick:${guild.id}`).setPlaceholder('اختر نسخة')
        .addOptions(list.map((b) => ({ label: String(b.name || 'نسخة').slice(0, 100), value: String(b.id), description: new Date(b.created_at).toISOString().slice(0, 16).replace('T', ' ') })));
      return { content: 'اختر النسخة:', components: [row(menu)] };
    });
    case 'pick': return long(async () => {
      const found = await loadBackup(guild.id, Number(interaction.values[0]));
      if (!found) return { content: 'النسخة غير موجودة.', components: [] };
      const diff = await compare(guild, found.snap);
      const menu = new StringSelectMenuBuilder().setCustomId(`shield_scope:${guild.id}:${found.id}`).setPlaceholder('وش تبي تستعيد؟').setMinValues(1).setMaxValues(SCOPES.length).addOptions(SCOPES.map(([value, label]) => ({ value, label })));
      return { content: '', embeds: [embed(found.name, `<t:${Math.floor(found.created_at / 1000)}:f>\nالرومات: ${found.snap.channels.length} (الناقص الآن ${diff.missingChannels})\nالرولات: ${found.snap.roles.length} (الناقص الآن ${diff.missingRoles})\n\nالاستعادة ترجع الناقص وتعدّل الموجود، **وما تحذف شيئًا**. والرول الراجع يرجع لأصحابه وقت النسخة.`)], components: [row(menu)] };
    }, false);
    case 'scope': {
      const labels = SCOPES.filter(([value]) => interaction.values.includes(value)).map(([, label]) => label).join('، ');
      const mask = SCOPES.reduce((sum, [value], index) => sum | (interaction.values.includes(value) ? 1 << index : 0), 0);
      return interaction.update({ content: `بستعيد: **${labels}**`, components: [row(button(`shield_restore:${guild.id}:${extra}:${mask}`, 'تأكيد الاستعادة', ButtonStyle.Danger))] });
    }
    case 'restore': return long(async () => {
      if (state(guild.id).restoring) return { content: 'فيه استعادة شغالة الآن.', components: [] };
      state(guild.id).restoring = true;
      try {
        const found = await loadBackup(guild.id, Number(extra));
        if (!found) return { content: 'النسخة غير موجودة.', components: [] };
        await saveBackup(guild, interaction.user.id, `قبل استعادة ${found.name}`.slice(0, 80), await snapshot(guild));
        const result = await restore(guild, found.snap, new Set(SCOPES.filter((_, index) => Number(more) & (1 << index)).map(([value]) => value)));
        const payload = { content: '', embeds: [embed(`استعادة ${found.name}`, resultText(result))], components: [] };
        if (result.ms > 14 * MIN) await sendAlert(guild, payload);
        return payload;
      } finally { state(guild.id).restoring = false; }
    }, false);
    case 'jail': {
      const people = Object.entries(cfg.quarantine).slice(0, 5);
      if (!people.length) return interaction.reply({ content: 'ما فيه أحد معزول.', ...quiet });
      return interaction.reply({ content: people.map(([id, jail]) => `<@${id}>: ${jail.reason}`).join('\n'), components: people.map(([id]) => row(button(`shield_free:${guild.id}:${id}`, `إلغاء عقوبة ${guild.members.cache.get(id)?.user.username ?? id}`.slice(0, 80), ButtonStyle.Success))), allowedMentions: { parse: [] }, ...quiet });
    }
    case 'free': return long(async () => ({ content: await release(guild, extra) ? `✅ رجعت رولات <@${extra}> وانلغت عقوبته.` : 'ما عليه عقوبة الآن.' }));
    case 'ban': return long(async () => {
      await guild.bans.create(extra, { reason: `${REASON}: ${interaction.user.username}` });
      if (cfg.quarantine[extra]) { cfg.quarantine[extra].banned = true; save(); }
      return { content: `✅ انعطى <@${extra}> باند.` };
    });
    case 'revert': {
      const inc = incidents.get(extra);
      if (!inc) return interaction.reply({ content: 'انتهت صلاحية هذا التنبيه. استخدم «إصلاح الناقص» من اللوحة.', ...quiet });
      if (inc.reverted) return interaction.reply({ content: 'التراجع شغال أو انتهى.', ...quiet });
      inc.reverted = Date.now();
      if (!inc.messages.length) inc.messages = [interaction.message];
      await interaction.reply({ content: 'بدأ التراجع، والنتيجة تطلع في التنبيه.', ...quiet });
      state(guild.id).lastIncidentAt = Date.now();
      const actor = state(guild.id).actors.get(inc.actorId);
      if (actor) actor.reverting = true;
      for (const entry of actor?.events.map((x) => x.entry) ?? inc.entries) if (!inc.entries.includes(entry)) inc.entries.push(entry);
      for (const entry of inc.entries) undo(entry, inc);
      follow(guild, inc);
      return true;
    }
    default: return interaction.reply({ content: 'هذا الزر قديم. افتح اللوحة من جديد.', ...quiet });
  }
}

// ───────────────────────── wiring ─────────────────────────

/** Used by other systems: resolves to the new id if a deleted role or channel is brought back in time. */
async function whenRestored(guildId, id, timeout = 60 * SEC) {
  const gs = state(guildId);
  for (const end = Date.now() + timeout; Date.now() < end; await wait(500)) {
    if (gs.remap.has(id)) return gs.remap.get(id);
    if (!conf(guildId)?.enabled) return null;
  }
  return null;
}

/** If the live audit entry did not arrive, ask for the log directly. */
function expectEntry(guild, action, id) {
  if (!conf(guild.id)?.enabled) return;
  const gs = state(guild.id);
  setTimeout(() => {
    if (gs.handled.delete(`${action}:${id}`)) return;
    clearTimeout(gs.fallbackTimer);
    gs.fallbackTimer = setTimeout(async () => {
      const logs = await guild.fetchAuditLogs({ limit: 100 }).catch(() => null);
      for (const entry of [...(logs?.entries.values() ?? [])].reverse()) if (entry.createdTimestamp > Date.now() - MIN) ingest(entry, guild);
    }, 200);
  }, 2 * SEC).unref?.();
}

async function refreshGroups(guild) {
  try {
    const groups = await require('../utils/groupManager').listGroups(guild.id, true);
    const gs = state(guild.id);
    for (const g of groups) if (g.status !== 'deleted') for (const id of [g.text_channel_id, g.voice_channel_id, g.role_id]) if (id) gs.groupIds.add(String(id));
  } catch { /* Groups are optional. */ }
}

function prepare(guild) {
  refreshGroups(guild);
  if (guild.members.cache.size < guild.memberCount * 0.9) guild.members.fetch().catch((error) => console.warn('[shield] members not fully loaded:', errText(error)));
}

async function startupCheck(guild) {
  prepare(guild);
  await ensureTable();
  const last = await db().get("SELECT snapshot_json FROM guild_backups WHERE guild_id = ? AND user_id = 'shield-auto' ORDER BY id DESC LIMIT 1", [guild.id]);
  if (!last) return;
  const diff = await compare(guild, JSON.parse(last.snapshot_json));
  if (diff.missingRoles + diff.missingChannels >= 3) {
    state(guild.id).lastIncidentAt = Date.now();
    await sendAlert(guild, {
      embeds: [embed('⚠️ نقص بعد تشغيل البوت', `أثناء توقف البوت نقص السيرفر **${diff.missingChannels}** روم و**${diff.missingRoles}** رول عن آخر نسخة. ما رجعت شيئًا لأني ما أعرف مين حذفها.`)],
      components: [row(button(`shield_repair:${guild.id}`, 'عرض الناقص', ButtonStyle.Primary))]
    });
  }
}

async function dailyHealth(guild) {
  const cfg = conf(guild.id);
  const text = health(guild).bad.join('\n');
  if (text && text !== cfg.lastHealth) await sendAlert(guild, { embeds: [embed('🛡️ الحماية تحتاج انتباهك', healthText(health(guild)))] });
  cfg.lastHealth = text;
  save();
}

const enabledGuilds = () => [...client.guilds.cache.values()].filter((guild) => conf(guild.id)?.enabled);
const safely = (label, fn) => (...args) => { try { const out = fn(...args); out?.catch?.((error) => console.error(`[shield] ${label}:`, error)); } catch (error) { console.error(`[shield] ${label}:`, error); } };

const roleKey = (d) => { const { position, ...x } = d; return x; };
const channelKey = (d) => { const { position, parentId, ...x } = d; return x; };

function register(target) {
  if (client) return;
  client = target;
  const on = (event, fn) => client.on(event, safely(event, fn));
  const active = (guild) => Boolean(guild && conf(guild.id)?.enabled);

  on('guildAuditLogEntryCreate', ingest);
  on('channelDelete', (channel) => { if (active(channel.guild)) { stash(channel.guild, channel.id, 'channel', channel); expectEntry(channel.guild, A.ChannelDelete, channel.id); } });
  on('roleDelete', (role) => { if (active(role.guild)) { stash(role.guild, role.id, 'role', role); expectEntry(role.guild, A.RoleDelete, role.id); } });
  on('guildBanAdd', (ban) => { if (active(ban.guild)) expectEntry(ban.guild, A.MemberBanAdd, ban.user.id); });
  on('channelUpdate', (before, after) => {
    if (!active(after.guild)) return;
    const gs = state(after.guild.id);
    const old = channelData(before);
    if (!same(channelKey(old), channelKey(channelData(after)))) pushUpdate(gs, after.id, old);
    for (const o of before.permissionOverwrites?.cache?.values() ?? []) if (o.type === 0 && !after.permissionOverwrites.cache.has(o.id)) noteLostOverwrite(after.guild, o.id, before);
    if (before.parentId && before.parentId !== after.parentId && (gs.gone.has(before.parentId) || !after.guild.channels.cache.has(before.parentId))) {
      gs.deleted.get(before.parentId)?.children.add(after.id);
      const renewed = gs.remap.get(before.parentId);
      if (renewed && !after.parentId) client.rest.patch(Routes.channel(after.id), { body: { parent_id: renewed }, reason: REASON }).catch(() => null);
    }
  });
  on('roleUpdate', (before, after) => {
    if (!active(after.guild)) return;
    const old = roleData(before);
    if (!same(roleKey(old), roleKey(roleData(after)))) pushUpdate(state(after.guild.id), after.id, old);
  });
  on('guildUpdate', (before, after) => { if (active(after)) state(after.id).guildOld.push({ data: guildData(before), at: Date.now() }); });
  on('emojiDelete', (e) => { if (active(e.guild)) state(e.guild.id).deleted.set(e.id, { kind: 'asset', at: Date.now(), data: { name: e.name, url: e.imageURL() } }); });
  on('stickerDelete', (s) => { if (active(s.guild)) state(s.guild.id).deleted.set(s.id, { kind: 'asset', at: Date.now(), data: { name: s.name, url: s.url, tags: s.tags, description: s.description } }); });
  on('guildMemberUpdate', (before, after) => {
    if (!conf(after.guild.id)?.quarantine[after.id]) return;
    const dangerous = () => after.guild.members.cache.get(after.id)?.roles.cache.some((r) => canManage(after.guild, r) && r.permissions.any(DANGEROUS));
    if (dangerous()) setTimeout(() => { if (conf(after.guild.id)?.quarantine[after.id] && dangerous()) enforceQuarantine(after.guild, after.id); }, 1500);
  });

  require('../utils/interactionRouter').register('shield_', async (interaction) => { await handle(interaction); return true; }, { name: 'shield', priority: 100 });

  const start = safely('startup', () => {
    setTimeout(() => enabledGuilds().forEach((guild) => startupCheck(guild).catch((error) => console.error('[shield] startup check failed:', errText(error)))), 45 * SEC).unref?.();
    setInterval(() => enabledGuilds().forEach((guild) => { refreshGroups(guild); }), MIN).unref?.();
    setInterval(prune, MIN).unref?.();
    setInterval(() => enabledGuilds().forEach((guild) => autoBackup(guild).catch((error) => console.error('[shield] auto backup failed:', errText(error)))), AUTO_EVERY).unref?.();
    setInterval(() => enabledGuilds().forEach((guild) => dailyHealth(guild).catch(() => null)), 24 * 60 * MIN).unref?.();
  });
  if (client.isReady?.()) start(); else client.once('clientReady', start);
}

module.exports = {
  name: 'حمايه',
  aliases: ['حماية', 'protect', 'protection', 'shield', 'backup', 'back', 'backupx', 'باكب'],
  async execute(message) {
    if (!message.guild || !isManager(message.guild, message.author)) return message.reply('هذا الأمر لصاحب السيرفر وأونرات البوت فقط.');
    return message.channel.send({ ...panel(message.guild), allowedMentions: { parse: [] } });
  },
  registerInteractionHandler: register,
  applyPendingRemaps,
  applyPendingDatabaseRemaps,
  whenRestored,
  _test: { conf, state, health, snapshot, restore, compare, setBaseline, autoBackup, saveBackup, loadBackup, release, flushRemap, incidents, handle, panel, startupCheck, prune }
};
