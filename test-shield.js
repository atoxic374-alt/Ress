'use strict';

/**
 * Attacks a fake Discord server and checks what the shield does about it.
 * The fake keeps real state, checks permissions like Discord does, answers over
 * HTTP with a delay, and feeds gateway packets to a real discord.js client.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-test-'));
process.env.RAILWAY_VOLUME_MOUNT_PATH = tmp;
require('sqlite3');
const { Client, GatewayIntentBits, PermissionFlagsBits: P, AuditLogEvent: A, ChannelType: T } = require('discord.js');
const shield = require('./commands/shield.js');
const router = require('./utils/interactionRouter');
const { getDataDir, getDatabasePath } = require('./utils/storagePaths');

const LATENCY = 40;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, what, timeout = 20000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await wait(20)) if (await check()) return;
  throw new Error(`timeout: ${what}`);
};
let sequence = 0n;
const snowflake = (at = Date.now()) => (((BigInt(at) - 1420070400000n) << 22n) | (sequence++ & 0x3fffffn)).toString();
const DAY = 86400000;
const old = () => snowflake(Date.now() - 30 * DAY);

class FakeDiscord {
  constructor({ categories = 8, extraRoles = 0, crowd = 0 } = {}) {
    this.requests = [];
    this.active = 0;
    this.maxActive = 0;
    this.auditFirst = true;
    this.liveAudit = true;
    this.audit = [];
    this.dms = [];
    this.guildId = old();
    this.ids = { bot: old(), owner: old(), staff: old(), staff2: old(), admin: old(), boss: old(), botOwner: old(), trusted: old(), ticketBot: old() };
    const id = this.guildId;
    const role = (name, position, permissions = 0n, extra = {}) => ({ id: old(), name, position, permissions: permissions.toString(), color: position, colors: { primary_color: position, secondary_color: null, tertiary_color: null }, hoist: false, mentionable: false, managed: false, flags: 0, ...extra });
    this.r = {
      everyone: { ...role('@everyone', 0, P.ViewChannel | P.SendMessages), id },
      vip: role('VIP', 1), mute: role('Muted', 2), helper: role('Helper', 3),
      staff: role('Staff', 5, P.ManageChannels | P.ManageRoles | P.BanMembers | P.KickMembers | P.ManageWebhooks | P.ManageGuild),
      admin: role('Admin', 6, P.Administrator),
      ticket: role('TicketBot', 7, P.ManageChannels, { managed: true }),
      shield: role('Shield', 50, P.Administrator, { managed: true }),
      above: role('Above', 60, P.Administrator)
    };
    this.roles = new Map(Object.values(this.r).map((r) => [r.id, r]));
    this.members = new Map();
    const member = (userId, name, roles, bot = false) => this.members.set(userId, { user: { id: userId, username: name, discriminator: '0', global_name: name, avatar: null, bot }, roles: roles.map((r) => r.id), joined_at: new Date(Date.now() - 20 * DAY).toISOString(), deaf: false, mute: false, flags: 0, nick: null, avatar: null, premium_since: null, pending: false, communication_disabled_until: null });
    member(this.ids.bot, 'shield', [this.r.shield], true);
    member(this.ids.owner, 'owner', []);
    member(this.ids.staff, 'staff', [this.r.staff, this.r.vip]);
    member(this.ids.staff2, 'staff2', [this.r.staff]);
    member(this.ids.admin, 'admin', [this.r.admin]);
    member(this.ids.boss, 'boss', [this.r.above]);
    member(this.ids.botOwner, 'botowner', [this.r.admin]);
    member(this.ids.trusted, 'trusted', [this.r.admin]);
    member(this.ids.ticketBot, 'tickets', [this.r.ticket], true);
    this.fans = Array.from({ length: 40 }, (_, i) => { const u = old(); member(u, `fan${i}`, [this.r.vip, ...(i < 10 ? [this.r.helper] : [])]); return u; });
    for (let i = 0; i < extraRoles; i += 1) { const extra = role(`extra${i}`, 8 + (i % 40)); this.roles.set(extra.id, extra); }
    for (let i = 0; i < crowd; i += 1) member(old(), `crowd${i}`, [this.r.mute]);
    this.channels = new Map();
    const channel = (name, type, position, parent_id = null, overwrites = [], extra = {}) => { const c = { id: old(), guild_id: id, name, type, position, parent_id, permission_overwrites: overwrites, nsfw: false, topic: type === T.GuildText ? `topic ${name}` : null, rate_limit_per_user: 0, flags: 0, ...(type === T.GuildVoice ? { bitrate: 64000, user_limit: 7, rtc_region: null } : {}), ...extra }; this.channels.set(c.id, c); return c; };
    for (let c = 0; c < categories; c += 1) {
      const category = channel(`cat${c}`, T.GuildCategory, c, null, [{ id: this.r.vip.id, type: 0, allow: P.ViewChannel.toString(), deny: '0' }]);
      for (let i = 0; i < 7; i += 1) {
        channel(`room${c}-${i}`, i === 6 ? T.GuildVoice : T.GuildText, i, category.id, [
          { id, type: 0, allow: '0', deny: P.ViewChannel.toString() }, { id: this.r.vip.id, type: 0, allow: P.ViewChannel.toString(), deny: '0' },
          ...(i % 2 ? [{ id: this.r.helper.id, type: 0, allow: P.SendMessages.toString(), deny: '0' }] : [])]);
      }
    }
    this.name = 'Home';
    this.bans = new Map();
    this.webhooks = new Map();
    this.said = [];
  }

  guildPayload() {
    return {
      id: this.guildId, name: this.name, icon: null, owner_id: this.ids.owner, roles: [...this.roles.values()], channels: [...this.channels.values()].map((c) => ({ ...c })), members: [...this.members.values()], member_count: this.members.size,
      emojis: [], stickers: [], features: [], verification_level: 1, explicit_content_filter: 0, default_message_notifications: 0, afk_timeout: 300, afk_channel_id: null, system_channel_id: null,
      system_channel_flags: 0, premium_tier: 0, premium_subscription_count: 0, nsfw_level: 0, mfa_level: 0, preferred_locale: 'en-US', voice_states: [], presences: [], threads: [], stage_instances: [], guild_scheduled_events: [], soundboard_sounds: [], vanity_url_code: null, joined_at: new Date().toISOString(), large: false
    };
  }

  send(t, d) { this.client.ws.handlePacket(JSON.parse(JSON.stringify({ op: 0, t, d })), { id: 0 }); }

  /** Gateway event and audit entry arrive separately, in either order. */
  record(by, action, target, changes, packets, options) {
    const entry = { id: snowflake(), guild_id: this.guildId, user_id: by, action_type: action, target_id: target, changes, options, reason: null };
    this.audit.unshift(entry);
    const events = () => packets.forEach(([t, d]) => this.send(t, d));
    const log = () => { if (this.liveAudit) this.send('GUILD_AUDIT_LOG_ENTRY_CREATE', entry); };
    if (this.auditFirst) { log(); setImmediate(events); } else { events(); setImmediate(log); }
  }

  can(userId, permission) {
    if (userId === this.ids.owner) return true;
    const member = this.members.get(userId);
    if (!member || (member.communication_disabled_until && Date.parse(member.communication_disabled_until) > Date.now())) return false;
    const all = [this.guildId, ...member.roles].reduce((sum, id) => sum | BigInt(this.roles.get(id)?.permissions ?? 0), 0n);
    return Boolean(all & P.Administrator) || (all & permission) === permission;
  }

  top(userId) { return userId === this.ids.owner ? Infinity : Math.max(0, ...(this.members.get(userId)?.roles ?? []).map((id) => this.roles.get(id)?.position ?? 0)); }

  need(by, permission) { if (!this.can(by, permission)) throw Object.assign(new Error('Missing Permissions'), { status: 403 }); }

  deleteChannel(by, id) {
    this.need(by, P.ManageChannels);
    const c = this.channels.get(id);
    if (!c) throw Object.assign(new Error('Unknown Channel'), { status: 404 });
    this.channels.delete(id);
    const packets = [['CHANNEL_DELETE', c]];
    for (const child of this.channels.values()) if (child.parent_id === id) { child.parent_id = null; packets.push(['CHANNEL_UPDATE', { ...child }]); }
    this.record(by, A.ChannelDelete, id, [{ key: 'name', old_value: c.name }], packets);
    return c;
  }

  checkOverwrites(list = []) {
    for (const o of list) if (Number(o.type) === 0 && !this.roles.has(o.id)) throw Object.assign(new Error('Invalid overwrite role'), { status: 400 });
  }

  createChannel(by, body) {
    this.need(by, P.ManageChannels);
    this.checkOverwrites(body.permission_overwrites);
    if (body.parent_id && !this.channels.has(body.parent_id)) throw Object.assign(new Error('Unknown parent'), { status: 400 });
    const c = { id: snowflake(), guild_id: this.guildId, position: 0, parent_id: null, permission_overwrites: [], topic: null, nsfw: false, rate_limit_per_user: 0, flags: 0, ...body };
    this.channels.set(c.id, c);
    this.record(by, A.ChannelCreate, c.id, [{ key: 'name', new_value: c.name }], [['CHANNEL_CREATE', { ...c }]]);
    return c;
  }

  editChannel(by, id, body) {
    this.need(by, P.ManageChannels);
    const c = this.channels.get(id);
    if (!c) throw Object.assign(new Error('Unknown Channel'), { status: 404 });
    this.checkOverwrites(body.permission_overwrites);
    const changes = Object.keys(body).filter((k) => k !== 'permission_overwrites').map((key) => ({ key, old_value: c[key], new_value: body[key] }));
    Object.assign(c, body);
    if (changes.length) this.record(by, A.ChannelUpdate, id, changes, [['CHANNEL_UPDATE', { ...c }]]);
    else this.record(by, A.ChannelOverwriteUpdate, id, [], [['CHANNEL_UPDATE', { ...c }]], { id: this.guildId, type: '0', role_name: 'x' });
    return c;
  }

  overwrite(by, id, target, value) {
    this.need(by, P.ManageChannels);
    this.checkOverwrites([{ id: target, ...value }]);
    const c = this.channels.get(id);
    if (!c) throw Object.assign(new Error('Unknown Channel'), { status: 404 });
    const before = c.permission_overwrites.find((o) => o.id === target);
    c.permission_overwrites = [...c.permission_overwrites.filter((o) => o.id !== target), { id: target, type: Number(value.type), allow: String(value.allow), deny: String(value.deny) }];
    this.record(by, before ? A.ChannelOverwriteUpdate : A.ChannelOverwriteCreate, id, [{ key: 'deny', old_value: before?.deny ?? '0', new_value: String(value.deny) }], [['CHANNEL_UPDATE', { ...c }]], { id: target, type: String(value.type), role_name: 'x' });
  }

  deleteRole(by, id) {
    this.need(by, P.ManageRoles);
    const r = this.roles.get(id);
    if (!r) throw Object.assign(new Error('Unknown Role'), { status: 404 });
    if (r.managed || r.position >= this.top(by)) throw Object.assign(new Error('Missing Permissions'), { status: 403 });
    this.roles.delete(id);
    const packets = [['GUILD_ROLE_DELETE', { guild_id: this.guildId, role_id: id }]];
    for (const m of this.members.values()) if (m.roles.includes(id)) { m.roles = m.roles.filter((x) => x !== id); packets.push(['GUILD_MEMBER_UPDATE', { guild_id: this.guildId, ...m }]); }
    for (const c of this.channels.values()) if (c.permission_overwrites.some((o) => o.id === id)) { c.permission_overwrites = c.permission_overwrites.filter((o) => o.id !== id); packets.push(['CHANNEL_UPDATE', { ...c }]); }
    this.record(by, A.RoleDelete, id, [{ key: 'name', old_value: r.name }], packets);
  }

  createRole(by, body) {
    this.need(by, P.ManageRoles);
    const r = { id: snowflake(), name: 'new role', position: 1, permissions: '0', color: body.colors?.primary_color ?? 0, hoist: false, mentionable: false, managed: false, flags: 0, colors: { primary_color: 0, secondary_color: null, tertiary_color: null }, ...body };
    this.roles.set(r.id, r);
    this.record(by, A.RoleCreate, r.id, [{ key: 'permissions', new_value: r.permissions }], [['GUILD_ROLE_CREATE', { guild_id: this.guildId, role: { ...r } }]]);
    return r;
  }

  editRole(by, id, body) {
    this.need(by, P.ManageRoles);
    const r = this.roles.get(id);
    if (!r) throw Object.assign(new Error('Unknown Role'), { status: 404 });
    if (r.position >= this.top(by)) throw Object.assign(new Error('Missing Permissions'), { status: 403 });
    const changes = Object.keys(body).map((key) => ({ key, old_value: r[key], new_value: body[key] }));
    Object.assign(r, body);
    this.record(by, A.RoleUpdate, id, changes, [['GUILD_ROLE_UPDATE', { guild_id: this.guildId, role: { ...r } }]]);
    return r;
  }

  setMemberRoles(by, userId, next) {
    this.need(by, P.ManageRoles);
    const m = this.members.get(userId);
    if (!m) throw Object.assign(new Error('Unknown Member'), { status: 404 });
    const added = next.filter((id) => !m.roles.includes(id));
    const removed = m.roles.filter((id) => !next.includes(id));
    for (const id of [...added, ...removed]) {
      const r = this.roles.get(id);
      if (!r) throw Object.assign(new Error('Unknown Role'), { status: 400 });
      if (r.managed || r.position >= this.top(by)) throw Object.assign(new Error('Missing Permissions'), { status: 403 });
    }
    m.roles = [...next];
    const named = (ids) => ids.map((id) => ({ id, name: this.roles.get(id).name }));
    const changes = [...(added.length ? [{ key: '$add', new_value: named(added) }] : []), ...(removed.length ? [{ key: '$remove', new_value: named(removed) }] : [])];
    if (changes.length) this.record(by, A.MemberRoleUpdate, userId, changes, [['GUILD_MEMBER_UPDATE', { guild_id: this.guildId, ...m }]]);
    return m;
  }

  removeMember(by, userId, action) {
    if (by !== userId) { this.need(by, action === A.MemberKick ? P.KickMembers : P.BanMembers); if (this.top(userId) >= this.top(by)) throw Object.assign(new Error('Missing Permissions'), { status: 403 }); }
    const m = this.members.get(userId);
    this.members.delete(userId);
    const packets = m ? [['GUILD_MEMBER_REMOVE', { guild_id: this.guildId, user: m.user }]] : [];
    if (action === A.MemberBanAdd) { this.bans.set(userId, m?.user ?? { id: userId }); packets.push(['GUILD_BAN_ADD', { guild_id: this.guildId, user: m?.user ?? { id: userId, username: 'x', discriminator: '0' } }]); }
    this.record(by, action, userId, [], packets);
  }

  addBot(by, permissions) {
    const user = { id: old(), username: 'nuker', discriminator: '0', avatar: null, bot: true };
    const r = { ...this.createRoleSilently('nuker', permissions), managed: true };
    this.roles.set(r.id, r);
    this.members.set(user.id, { user, roles: [r.id], joined_at: new Date().toISOString(), flags: 0, nick: null, avatar: null, deaf: false, mute: false, pending: false, premium_since: null, communication_disabled_until: null });
    this.record(by, A.BotAdd, user.id, [], [['GUILD_ROLE_CREATE', { guild_id: this.guildId, role: r }], ['GUILD_MEMBER_ADD', { guild_id: this.guildId, ...this.members.get(user.id) }]]);
    return user.id;
  }

  createRoleSilently(name, permissions) { return { id: snowflake(), name, position: 4, permissions: permissions.toString(), color: 0, colors: { primary_color: 0 }, hoist: false, mentionable: false, flags: 0 }; }

  async handle(method, url, body) {
    const me = this.ids.bot;
    const g = `/guilds/${this.guildId}`;
    const [pathname] = url.replace(/^\/api\/v\d+/, '').split('?');
    const parts = pathname.split('/').slice(1);
    const key = `${method} ${pathname}`;
    if (key === `POST ${g}/channels`) return this.createChannel(me, body);
    if (key === `POST ${g}/roles`) return this.createRole(me, body);
    if (key === `PATCH ${g}/roles`) { for (const { id, position } of body) { const r = this.roles.get(id); if (r) { r.position = position; this.send('GUILD_ROLE_UPDATE', { guild_id: this.guildId, role: r }); } } return [...this.roles.values()]; }
    if (key === `PATCH ${g}`) { const before = this.name; Object.assign(this, { name: body.name ?? this.name }); this.record(me, A.GuildUpdate, this.guildId, [{ key: 'name', old_value: before, new_value: this.name }], [['GUILD_UPDATE', this.guildPayload()]]); return this.guildPayload(); }
    if (key === `GET ${g}/webhooks`) return [...this.webhooks.values()];
    if (key === `GET ${g}/bans`) return [...this.bans.values()].map((user) => ({ user, reason: null }));
    if (key === `GET ${g}/audit-logs`) return { audit_log_entries: this.audit.slice(0, 100), users: [], webhooks: [], integrations: [], guild_scheduled_events: [], threads: [], application_commands: [], auto_moderation_rules: [] };
    if (parts[0] === 'guilds' && parts[2] === 'roles') return method === 'DELETE' ? this.deleteRole(me, parts[3]) : this.editRole(me, parts[3], body);
    if (parts[0] === 'guilds' && parts[2] === 'bans') {
      if (method === 'PUT') { this.removeMember(me, parts[3], A.MemberBanAdd); return null; }
      if (!this.bans.delete(parts[3])) throw Object.assign(new Error('Unknown Ban'), { status: 404 });
      return null;
    }
    if (parts[0] === 'guilds' && parts[2] === 'members') {
      const m = this.members.get(parts[3]);
      if (!m) throw Object.assign(new Error('Unknown Member'), { status: 404 });
      if (parts[4] === 'roles') { this.setMemberRoles(me, parts[3], method === 'PUT' ? [...new Set([...m.roles, parts[5]])] : m.roles.filter((id) => id !== parts[5])); return null; }
      if (method === 'DELETE') { this.removeMember(me, parts[3], A.MemberKick); return null; }
      if (method === 'PATCH') {
        if (body.roles) this.setMemberRoles(me, parts[3], body.roles);
        if ('communication_disabled_until' in body) { m.communication_disabled_until = body.communication_disabled_until; this.send('GUILD_MEMBER_UPDATE', { guild_id: this.guildId, ...m }); }
      }
      return m;
    }
    if (parts[0] === 'channels' && parts[2] === 'permissions') { this.overwrite(me, parts[1], parts[3], body); return null; }
    if (parts[0] === 'channels' && parts[2] === 'webhooks') { const hook = { id: snowflake(), token: 'tok', type: 1, channel_id: parts[1], name: body.name }; this.webhooks.set(hook.id, hook); return hook; }
    if (parts[0] === 'webhooks' && method === 'POST') { this.said.push([this.channels.get(this.webhooks.get(parts[1]).channel_id).name, body.username, body.content, body.allowed_mentions.parse.length]); return null; }
    if (parts[0] === 'channels' && parts[2] === 'messages' && method === 'GET') return (this.channels.get(parts[1])?.name === 'room0-0' ? ['two', 'one'] : []).map((content) => ({ id: snowflake(), channel_id: parts[1], author: this.members.get(this.ids.staff).user, content, embeds: [], attachments: [], timestamp: new Date().toISOString(), edited_timestamp: null, type: 0, mentions: [], mention_roles: [], components: [], pinned: false, tts: false, mention_everyone: false }));
    if (parts[0] === 'channels' && parts[2] === 'messages' && method === 'PATCH') { const sent = this.dms.find((x) => x.message.id === parts[3]); Object.assign(sent.message, body); return sent.message; }
    if (parts[0] === 'channels' && parts[2] === 'messages') { const message = { id: snowflake(), channel_id: parts[1], author: this.members.get(me).user, content: '', embeds: [], attachments: [], timestamp: new Date().toISOString(), ...body, type: 0, mentions: [], mention_roles: [], components: [] }; this.dms.push({ channel: parts[1], message }); return message; }
    if (parts[0] === 'channels' && parts.length === 2) return method === 'DELETE' ? this.deleteChannel(me, parts[1]) : method === 'PATCH' ? this.editChannel(me, parts[1], body) : this.channels.get(parts[1]) ?? { id: parts[1], type: 1, recipients: [] };
    if (parts[0] === 'webhooks') { this.webhooks.delete(parts[1]); return null; }
    if (key === 'POST /users/@me/channels') return { id: `9${body.recipient_id.slice(1)}`, type: 1, recipients: [this.members.get(body.recipient_id)?.user ?? { id: body.recipient_id, username: 'x', discriminator: '0' }] };
    if (parts[0] === 'users') return this.members.get(parts[1])?.user ?? { id: parts[1], username: 'x', discriminator: '0', avatar: null };
    throw new Error(`fake Discord has no ${key}`);
  }

  /** Discord's limits: 50 requests a second in total, and a few a second per guild for rooms and members. */
  limited(method, url) {
    if (!this.limits) return null;
    const now = Date.now();
    const route = method === 'POST' && url.endsWith('/channels') ? 'rooms' : /\/members\//.test(url) ? 'members' : null;
    for (const [name, max] of [['global', 50], ...(route ? [[route, 5]] : [])]) {
      const recent = (this.limits.get(name) ?? []).filter((x) => x > now - 1000);
      this.limits.set(name, recent);
      if (recent.length >= max) { this.refused = (this.refused ?? 0) + 1; return { after: (recent[0] + 1000 - now) / 1000, global: name === 'global' }; }
      recent.push(now);
    }
    return null;
  }

  async listen() {
    this.server = http.createServer(handlerOf(this));
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildModeration],
      rest: { api: `http://127.0.0.1:${this.server.address().port}/api` }
    });
    const { client } = this;
    client.token = 'x'.repeat(24);
    client.rest.setToken(client.token);
    client.ws.status = 0;
    client.isReady = () => true;
    const ClientUser = require('discord.js').ClientUser;
    client.user = new ClientUser(client, this.members.get(this.ids.bot).user);
    client.users.cache.set(client.user.id, client.user);
    client.guilds._add(this.guildPayload());
    this.guild = client.guilds.cache.get(this.guildId);
  }

  shape() {
    const roleName = (id) => (id === this.guildId ? '@everyone' : this.roles.get(id)?.name ?? `dead:${id}`);
    return {
      channels: [...this.channels.values()].map((c) => `${this.channels.get(c.parent_id)?.name ?? '-'}/${c.name}/${c.type}/${c.topic}/${c.user_limit ?? ''}/${c.permission_overwrites.map((o) => `${roleName(o.id)}+${o.allow}-${o.deny}`).sort().join(',')}`).sort(),
      roles: [...this.roles.values()].map((r) => `${r.name}/${r.permissions}`).sort(),
      fans: this.fans.map((id) => `${(this.members.get(id)?.roles ?? ['gone']).map(roleName).sort().join(',')}`)
    };
  }
}

const results = [];
const [shard, shards] = (process.argv[2] || '1/1').split('/').map(Number);
let index = 0;
async function scenario(name, run, size) {
  index += 1;
  if (index % shards !== shard % shards) return;
  const fake = await fresh(size);
  const started = Date.now();
  try {
    const note = await run(fake);
    results.push([true, name, note]);
    console.log(`✅ ${name}${note ? ` — ${note}` : ''} (${Date.now() - started}ms)`);
  } catch (error) {
    results.push([false, name]);
    console.log(`❌ ${name}\n${error.stack}`);
  }
}

// One client serves all scenarios because the shield, like the bot, has one; each scenario gets its own guild.
let shared = null;
async function fresh(size) {
  const fake = new FakeDiscord(size);
  if (!shared) {
    await fake.listen();
    shared = fake;
    shield.registerInteractionHandler(fake.client);
  } else {
    fake.ids.bot = shared.ids.bot;
    const mine = [...fake.members.entries()].find(([, m]) => m.user.username === 'shield');
    fake.members.delete(mine[0]);
    mine[1].user = shared.members.get(shared.ids.bot).user;
    fake.members.set(shared.ids.bot, mine[1]);
    fake.client = shared.client;
    shared.server.removeAllListeners('request');
    shared.server.on('request', handlerOf(fake));
    fake.client.guilds.cache.clear();
    fake.client.channels.cache.clear();
    fake.client.guilds._add(fake.guildPayload());
    fake.guild = fake.client.guilds.cache.get(fake.guildId);
  }
  global.BOT_OWNERS = [fake.ids.botOwner];
  global.isBotOwner = (x) => global.BOT_OWNERS.includes(String(x?.id));
  const cfg = shield._test.conf(fake.guildId, true);
  cfg.enabled = true;
  cfg.trustedUsers = [fake.ids.trusted];
  shield._test.setBaseline(fake.guild, await shield._test.snapshot(fake.guild));
  fake.cfg = cfg;
  fake.before = fake.shape();
  return fake;
}

const handlerOf = (fake) => (req, res) => {
  const at = Date.now();
  fake.active += 1;
  fake.maxActive = Math.max(fake.maxActive, fake.active);
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', async () => {
    const body = raw ? JSON.parse(raw) : undefined;
    fake.requests.push({ at, method: req.method, url: req.url, body });
    await wait(LATENCY);
    const stop = fake.limited(req.method, req.url);
    if (stop) {
      fake.active -= 1;
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': String(stop.after), ...(stop.global ? { 'x-ratelimit-global': 'true' } : {}) });
      res.end(JSON.stringify({ message: 'You are being rate limited.', retry_after: stop.after, global: stop.global }));
      return;
    }
    let status = 200;
    let out;
    try { out = await fake.handle(req.method, req.url, body); } catch (error) { status = error.status ?? 500; out = { message: error.message, code: 0 }; if (status === 500) console.error(error); }
    fake.active -= 1;
    if (out === null || out === undefined) { res.writeHead(204); res.end(); return; }
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out));
  });
};

/** Repeats an attack step until Discord refuses it; returns how many succeeded. */
async function attack(steps, gap = 5) {
  let ok = 0;
  for (const step of steps) { try { step(); ok += 1; } catch (error) { if (error.status === 403) break; if (error.status !== 404) throw error; } await wait(gap); }
  return ok;
}
const settled = (fake) => wait(100).then(() => until(() => {
  const gs = shield._test.state(fake.guildId);
  return !gs.busy && !gs.positions.size && incident(fake).every((x) => x.kind === 'observe' || (x.kind === 'owner' && !x.reverted) || (!x.following && x.finishedAt));
}, 'repairs')).then(() => wait(100));
const incident = (fake) => [...shield._test.incidents.values()].filter((x) => x.guildId === fake.guildId);
const clean = (fake) => { for (const inc of incident(fake)) assert.deepEqual(inc.failed, []); };
const intact = (fake) => { clean(fake); const now = fake.shape(); for (const key of Object.keys(now)) assert.deepEqual(now[key], fake.before[key], key); };
const rolesOf = (fake, who) => fake.members.get(fake.ids[who])?.roles;

function interaction(fake, who, customId, extra = {}) {
  const calls = [];
  const note = (kind) => async (payload) => { calls.push([kind, payload]); return {}; };
  return { customId, user: { id: fake.ids[who], username: who }, message: { edit: note('messageEdit') }, reply: note('reply'), update: note('update'), deferReply: note('deferReply'), deferUpdate: note('deferUpdate'), editReply: note('editReply'), showModal: note('modal'), calls, ...extra };
}

(async () => {
  const S = shield._test;
  await require('./utils/database').initializeDatabase();

  await scenario('إداري يحذف كل الرومات', async (f) => {
    const lost = await attack([...f.channels.keys()].map((id) => () => f.deleteChannel(f.ids.staff, id)));
    await settled(f);
    const [inc] = incident(f);
    assert.deepEqual(rolesOf(f, 'staff'), []);
    assert.ok(lost < 25, `lost ${lost}`);
    intact(f);
    const strip = f.requests.find((r) => r.method === 'PATCH' && r.url.endsWith(`/members/${f.ids.staff}`));
    assert.ok(strip.at - inc.at < 60, `dispatch took ${strip.at - inc.at}ms`);
    assert.equal(f.requests[0], strip, 'stopping the attacker must be the first request');
    await wait(200);
    assert.equal(f.dms.length, 2, 'one report each for the server owner and the bot owner, edited afterwards');
    const text = f.dms[0].message.embeds[0].description;
    assert.ok(text.includes('✅') && text.includes(`رومات رجعت: **${lost}**`) && !text.includes('⏳'), text);
    return `انحذف ${lost} ورجعت كلها خلال ${inc.finishedAt - inc.at}ms، أمر الإيقاف طلع بعد ${strip.at - inc.at}ms والتنفيذ ${inc.stoppedIn}ms`;
  });

  await scenario('حدث الحذف يوصل قبل السجل', async (f) => {
    f.auditFirst = false;
    await attack([...f.channels.keys()].map((id) => () => f.deleteChannel(f.ids.admin, id)));
    await settled(f);
    assert.deepEqual(rolesOf(f, 'admin'), []);
    intact(f);
  });

  await scenario('ثلاثة حسابات تهاجم معًا: حذف رومات ورولات، سبام، صلاحيات، باند', async (f) => {
    const channels = [...f.channels.keys()];
    f.addBot(f.ids.trusted, P.Administrator); // Trusted: allowed.
    const fans = [...f.fans];
    const counts = await Promise.all([
      attack(channels.map((id) => () => f.deleteChannel(f.ids.staff, id)), 3),
      attack([() => f.deleteRole(f.ids.admin, f.r.vip.id), () => f.deleteRole(f.ids.admin, f.r.helper.id), () => f.deleteRole(f.ids.admin, f.r.mute.id), ...Array.from({ length: 60 }, (_, i) => () => f.createChannel(f.ids.admin, { name: `raid${i}`, type: 0 }))], 3),
      attack(channels.reverse().map((id) => () => f.overwrite(f.ids.staff2, id, f.guildId, { type: 0, allow: '0', deny: String(P.ViewChannel | P.SendMessages | BigInt(1 << 20)) })), 3)
    ]);
    await settled(f);
    for (const who of ['staff', 'admin', 'staff2']) assert.deepEqual(rolesOf(f, who), [], who);
    const now = f.shape();
    assert.deepEqual(now.channels, f.before.channels);
    assert.deepEqual(now.roles.filter((x) => !x.startsWith('nuker')), f.before.roles);
    assert.deepEqual(now.fans, f.before.fans);
    assert.equal(fans.length, f.fans.length);
    clean(f);
    assert.ok(f.maxActive >= 8, `only ${f.maxActive} requests ran together`);
    return `${counts.join('+')} عملية، ${f.maxActive} طلب بنفس اللحظة`;
  });

  await scenario('حذف التصنيف ثم روماته، والرول اللي في صلاحياتها', async (f) => {
    const [cat] = f.channels.values();
    const kids = [...f.channels.values()].filter((c) => c.parent_id === cat.id).map((c) => c.id);
    await attack([() => f.deleteRole(f.ids.admin, f.r.vip.id), () => f.deleteChannel(f.ids.admin, cat.id), ...kids.slice(0, 5).map((id) => () => f.deleteChannel(f.ids.admin, id))], 2);
    await settled(f);
    intact(f);
  });

  await scenario('الروم الراجع ينحذف مرة ثانية ويرجع', async (f) => {
    const ids = [...f.channels.keys()].slice(1, 4);
    await attack(ids.map((id) => () => f.deleteChannel(f.ids.staff, id)));
    await settled(f);
    const again = [...f.channels.values()].filter((c) => c.name.startsWith('room')).slice(-3);
    await attack(again.map((c) => () => f.deleteChannel(f.ids.staff2, c.id)));
    await settled(f);
    intact(f);
  });

  await scenario('إعطاء Administrator والصلاحيات الخطيرة يتوقف فورًا', async (f) => {
    f.setMemberRoles(f.ids.admin, f.ids.staff2, [f.r.staff.id]);
    f.editRole(f.ids.admin, f.r.vip.id, { permissions: P.Administrator.toString() });
    await settled(f);
    assert.deepEqual(rolesOf(f, 'admin'), []);
    assert.equal(f.roles.get(f.r.vip.id).permissions, '0');
    intact(f);
  });

  for (const auditFirst of [true, false]) await scenario(`إداري يعطي نفسه رول أونر البوت${auditFirst ? '' : ' (التحديث يوصل قبل السجل)'}`, async (f) => {
    f.auditFirst = auditFirst;
    global.BOT_OWNER_ROLES = [f.r.vip.id];
    f.setMemberRoles(f.ids.staff2, f.fans[0], [f.r.vip.id, f.r.helper.id]);
    await wait(100);
    assert.equal(incident(f).length, 0);
    f.setMemberRoles(f.ids.staff2, f.ids.staff2, [f.r.staff.id, f.r.vip.id]);
    await settled(f);
    global.BOT_OWNER_ROLES = [];
    assert.deepEqual(rolesOf(f, 'staff2'), []);
  });

  await scenario('النسخ التلقائية وفحص التشغيل', async (f) => {
    assert.equal(await S.autoBackup(f.guild), true);
    assert.equal(await S.autoBackup(f.guild), false);
    await S.startupCheck(f.guild);
    assert.equal(f.dms.length, 0);
    f.cfg.enabled = false; // As if the bot were offline.
    for (const id of [...f.channels.keys()].slice(1, 6)) f.deleteChannel(f.ids.staff, id);
    await wait(50);
    f.cfg.enabled = true;
    await S.startupCheck(f.guild);
    assert.ok(f.dms[0].message.embeds[0].description.includes('**5** روم'));
    assert.equal(f.channels.size, 59);
    assert.equal(await S.autoBackup(f.guild), false, 'a damaged server must not be saved');
    await router.route(interaction(f, 'owner', `shield_repairgo:${f.guildId}`));
    await until(() => f.channels.size === 64, 'repair');
    await settled(f);
    intact(f);
  });

  await scenario('إداري يضيف بوت تخريب', async (f) => {
    const id = f.addBot(f.ids.staff, P.Administrator);
    await settled(f);
    assert.ok(!f.members.has(id), 'bot was not removed');
    assert.deepEqual(rolesOf(f, 'staff'), []);
  });

  await scenario('بوت قديم مخترق: تنصفر صلاحياته', async (f) => {
    await attack([...f.channels.keys()].map((id) => () => f.deleteChannel(f.ids.ticketBot, id)), 3);
    await settled(f);
    assert.equal(f.roles.get(f.r.ticket.id).permissions, '0');
    assert.deepEqual(f.shape().channels, f.before.channels);
    await S.release(f.guild, f.ids.ticketBot);
    assert.equal(f.roles.get(f.r.ticket.id).permissions, P.ManageChannels.toString());
  });

  await scenario('باندات جماعية تنفك', async (f) => {
    const n = await attack(f.fans.map((id) => () => f.removeMember(f.ids.staff, id, A.MemberBanAdd)));
    await settled(f);
    assert.ok(n >= 5);
    assert.equal(f.bans.size, 0);
    assert.deepEqual(rolesOf(f, 'staff'), []);
    return `${n} باند`;
  });

  await scenario('سيرفر كبير: 400 روم و200 رول و25 ألف عضو', async (f) => {
    const ids = [...f.channels.keys()];
    await attack([() => f.deleteRole(f.ids.admin, f.r.vip.id), ...ids.map((id) => () => f.deleteChannel(f.ids.admin, id))], 5);
    const [inc] = incident(f);
    await settled(f);
    const strip = f.requests.find((r) => r.method === 'PATCH' && r.url.endsWith(`/members/${f.ids.admin}`));
    assert.ok(strip.at - inc.at < 100, `dispatch took ${strip.at - inc.at}ms`);
    intact(f);
    return `أمر الإيقاف بعد ${strip.at - inc.at}ms والتنفيذ ${inc.stoppedIn}ms`;
  }, { categories: 50, extraRoles: 200, crowd: 25000 });

  await scenario('مع حدود Discord الحقيقية: الإصلاح ما يأخر إيقاف المهاجم الثاني', async (f) => {
    f.limits = new Map();
    const ids = [...f.channels.keys()];
    attack(ids.slice(0, 30).map((id) => () => f.deleteChannel(f.ids.owner, id)), 0);
    await wait(400);
    const [own] = incident(f);
    await S.handle(interaction(f, 'owner', `shield_revert:${f.guildId}:${own.id}`));
    await wait(300);
    const lost = await attack(ids.slice(30).map((id) => () => f.deleteChannel(f.ids.staff, id)));
    await settled(f);
    const inc = incident(f).find((x) => x.actorId === f.ids.staff);
    assert.ok(inc.stoppedIn < 1500, `took ${inc.stoppedIn}ms`);
    intact(f);
    return `الإيقاف ${inc.stoppedIn}ms وقت الزحمة، انحذف ${lost}، ${f.refused} طلب انتظر دوره`;
  });

  await scenario('الشغل العادي ما ينلمس', async (f) => {
    const [cat, a, b] = [...f.channels.values()];
    f.deleteChannel(f.ids.staff, a.id);
    f.createChannel(f.ids.staff, { name: 'new', type: 0 });
    f.editChannel(f.ids.staff, b.id, { topic: 'edited' });
    f.removeMember(f.ids.staff2, f.fans[0], A.MemberKick);
    f.setMemberRoles(f.ids.staff2, f.fans[1], [f.r.vip.id]);
    // One permission change on a category reaches every synced channel.
    for (const c of [cat, ...[...f.channels.values()].filter((x) => x.parent_id === cat.id)]) f.overwrite(f.ids.staff2, c.id, f.r.mute.id, { type: 0, allow: '0', deny: '2048' });
    await wait(900);
    assert.equal(f.requests.length, 0);
    assert.equal(incident(f).length, 0);
  });

  await scenario('تعديل تصنيف فيه 30 روم متزامن مسموح، وتعديل 30 روم مباشرة لا', async (f) => {
    const edit = (by, id) => f.overwrite(by, id, f.r.mute.id, { type: 0, allow: '0', deny: '2048' });
    const [cat, other] = [...f.channels.values()].filter((c) => c.type === T.GuildCategory);
    const add = (parent) => Array.from({ length: 30 }, (_, i) => f.createChannel(f.ids.bot, { name: `x${i}`, type: 0, parent_id: parent.id }).id);
    const [first, second] = [add(cat), add(other)];
    await wait(100);
    f.before = f.shape();
    for (const id of [...first, cat.id]) edit(f.ids.staff, id); // The category entry may even come last.
    await wait(1000);
    assert.equal(incident(f).length, 0);
    for (const id of second) edit(f.ids.staff2, id);
    await until(() => incident(f).length, 'incident');
    await settled(f);
    assert.deepEqual(rolesOf(f, 'staff2'), []);
    clean(f);
    assert.ok(second.every((id) => !f.channels.get(id).permission_overwrites.length));
    assert.ok(first.every((id) => f.channels.get(id).permission_overwrites.length === 1));
  });

  await scenario('بوت تكتات يفتح ويقفل 40 روم: مسموح', async (f) => {
    for (let i = 0; i < 40; i += 1) { const c = f.createChannel(f.ids.ticketBot, { name: `ticket${i}`, type: 0 }); f.deleteChannel(f.ids.ticketBot, c.id); await wait(1); }
    await wait(200);
    assert.equal(incident(f).length, 0);
    assert.equal(f.requests.length, 0);
  });

  await scenario('أونر البوت له حد أعلى، ثم يتوقف', async (f) => {
    const ids = [...f.channels.keys()];
    await attack(ids.slice(0, 6).map((id) => () => f.deleteChannel(f.ids.botOwner, id)));
    await wait(200);
    assert.equal(incident(f).length, 0);
    await attack(ids.slice(6).map((id) => () => f.deleteChannel(f.ids.botOwner, id)));
    await settled(f);
    assert.deepEqual(rolesOf(f, 'botOwner'), []);
    intact(f);
  });

  await scenario('صاحب السيرفر: تنبيه فقط، والتراجع بالزر', async (f) => {
    await attack([...f.channels.keys()].slice(0, 20).map((id) => () => f.deleteChannel(f.ids.owner, id)));
    await wait(400);
    const [inc] = incident(f);
    assert.equal(inc.kind, 'owner');
    assert.equal(f.channels.size, 44);
    await S.handle(interaction(f, 'owner', `shield_revert:${f.guildId}:${inc.id}`));
    await settled(f);
    intact(f);
  });

  await scenario('مهاجم رتبته فوق البوت: ينذكر بوضوح وتترجع أفعاله', async (f) => {
    const n = 6;
    await attack([...f.channels.keys()].slice(0, n).map((id) => () => f.deleteChannel(f.ids.boss, id)));
    await settled(f);
    const [inc] = incident(f);
    assert.equal(inc.stopped, false);
    assert.deepEqual(inc.above, ['Above']);
    intact(f);
  });

  await scenario('حسابين، كل واحد تحت حده', async (f) => {
    f.cfg.sensitivity = 'relaxed';
    const ids = [...f.channels.keys()];
    await Promise.all([attack(ids.slice(0, 4).map((id) => () => f.deleteChannel(f.ids.staff, id))), attack(ids.slice(4, 8).map((id) => () => f.deleteChannel(f.ids.staff2, id)))]);
    await settled(f);
    assert.deepEqual(rolesOf(f, 'staff'), []);
    assert.deepEqual(rolesOf(f, 'staff2'), []);
    intact(f);
  });

  await scenario('السجل المباشر ما وصل: يقرأ السجل بنفسه', async (f) => {
    f.liveAudit = false;
    for (const id of [...f.channels.keys()].slice(0, 8)) f.deleteChannel(f.ids.staff, id);
    await until(() => incident(f).length, 'incident');
    await settled(f);
    assert.deepEqual(rolesOf(f, 'staff'), []);
    intact(f);
  });

  await scenario('المعزول ما يقدر ياخذ رول خطير ثاني، وإلغاء العقوبة يرجع رولاته', async (f) => {
    await attack([...f.channels.keys()].slice(0, 6).map((id) => () => f.deleteChannel(f.ids.staff, id)));
    await settled(f);
    f.setMemberRoles(f.ids.admin, f.ids.staff, [f.r.staff.id]);
    await until(() => !rolesOf(f, 'staff').length, 'role removed again');
    await S.release(f.guild, f.ids.staff);
    await settled(f);
    assert.deepEqual([...rolesOf(f, 'staff')].sort(), [f.r.staff.id, f.r.vip.id].sort());
    assert.equal(f.members.get(f.ids.staff).communication_disabled_until, null);
  });

  await scenario('وضع المراقبة: ينبه وما يلمس', async (f) => {
    f.cfg.mode = 'observe';
    await attack([...f.channels.keys()].slice(0, 10).map((id) => () => f.deleteChannel(f.ids.staff, id)));
    await wait(300);
    assert.equal(incident(f)[0].kind, 'observe');
    assert.equal(rolesOf(f, 'staff').length, 2);
    assert.equal(f.channels.size, 54);
  });

  await scenario('عقوبة الباند', async (f) => {
    f.cfg.punishment = 'ban';
    await attack([...f.channels.keys()].map((id) => () => f.deleteChannel(f.ids.staff, id)));
    await settled(f);
    assert.ok(f.bans.has(f.ids.staff));
    intact(f);
  });

  for (const legacy of [false, true]) await scenario(`الاستعادة ما تحذف شيئًا، وترجع الناقص${legacy ? ' (نسخة من النظام القديم)' : ''}`, async (f) => {
    const saved = await S.snapshot(f.guild, { full: true });
    if (legacy) {
      delete saved.holders;
      delete saved.version;
      saved.members = f.guild.members.cache.map((m) => ({ id: m.id, roles: [...m._roles] }));
      saved.roles = saved.roles.map(({ id, name, color, hoist, permissions, mentionable, position }) => ({ id, name, color, hoist, permissions, mentionable, position }));
      saved.channels = saved.channels.map(({ id, name, type, parentId, position, topic, nsfw, bitrate, userLimit, permissionOverwrites, messages }) => ({ id, name, type, parentId, position, topic, nsfw, bitrate, userLimit, permissionOverwrites, messages: messages ?? [] }));
    }
    const id = await S.saveBackup(f.guild, f.ids.owner, 'test', saved);
    f.cfg.enabled = false;
    const [cat] = f.channels.values();
    for (const c of [...f.channels.values()].filter((x) => x.parent_id === cat.id || x === cat)) f.deleteChannel(f.ids.owner, c.id);
    f.deleteRole(f.ids.owner, f.r.helper.id);
    f.createChannel(f.ids.owner, { name: 'added-later', type: 0 });
    f.editChannel(f.ids.owner, [...f.channels.values()][5].id, { topic: 'vandal' });
    await wait(100);
    const { snap } = await S.loadBackup(f.guildId, id);
    const result = await S.restore(f.guild, snap, new Set(['roles', 'channels', 'members', 'messages', 'settings', 'assets', 'bans']));
    await settled(f);
    assert.deepEqual(result.failed, []);
    const now = f.shape();
    assert.ok(now.channels.some((x) => x.includes('added-later')));
    assert.deepEqual(now.channels.filter((x) => !x.includes('added-later')), f.before.channels);
    assert.deepEqual(now.roles, f.before.roles);
    assert.deepEqual(now.fans, f.before.fans);
    assert.deepEqual(f.said, [['room0-0', 'staff', 'one', 0], ['room0-0', 'staff', 'two', 0]]);
    assert.equal(f.webhooks.size, 0);
    const writes = f.requests.length;
    const again = await S.restore(f.guild, snap, new Set(['roles', 'channels', 'members']));
    assert.equal(f.requests.length, writes, `second restore must have nothing to do: ${JSON.stringify([...again.done])}`);
  });

  await scenario('اللوحة لصاحبها فقط', async (f) => {
    const sent = [];
    const message = (who) => ({ guild: f.guild, author: { id: f.ids[who] }, reply: async (x) => sent.push(x), channel: { send: async (x) => sent.push(x) } });
    await shield.execute(message('admin'));
    await shield.execute(message('botOwner'));
    assert.equal(typeof sent[0], 'string');
    assert.equal(sent[1].components.length, 3);
    const no = interaction(f, 'admin', `shield_toggle:${f.guildId}`);
    await router.route(no);
    assert.equal(no.calls[0][0], 'reply');
    assert.equal(f.cfg.enabled, true);
    const yes = interaction(f, 'owner', `shield_toggle:${f.guildId}`);
    await router.route(yes);
    assert.equal(yes.calls[0][0], 'update');
    assert.equal(f.cfg.enabled, false);
    for (const row of S.panel(f.guild).components) assert.ok(row.toJSON().components.length <= 5);
    for (const action of ['mode', 'punish', 'sense', 'owners', 'trust', 'log', 'refresh', 'list', 'new', 'repair', 'jail']) {
      const press = interaction(f, 'owner', `shield_${action}:${f.guildId}`);
      await router.route(press);
      if (press.calls[0]?.[0].startsWith('defer')) await until(() => press.calls.length > 1, action);
      const text = JSON.stringify(press.calls);
      assert.ok(press.calls.length && !text.includes('ما نجحت العملية'), `${action}: ${text}`);
    }
  });

  await scenario('الأرقام الجديدة تتحدث في ملفات البوت وقاعدته', async (f) => {
    const [, room] = f.channels.values();
    const file = path.join(getDataDir(), 'someSettings.json');
    fs.writeFileSync(file, JSON.stringify({ [room.id]: { channel: room.id }, other: f.ids.owner }));
    const sqlite3 = require('sqlite3');
    const open = () => new sqlite3.Database(getDatabasePath('other.db'));
    const run = (db, sql, args = []) => new Promise((resolve, reject) => db.all(sql, args, (error, rows) => (error ? reject(error) : resolve(rows))));
    let db = open();
    await run(db, 'CREATE TABLE cfg (k TEXT, v TEXT)');
    await run(db, 'INSERT INTO cfg VALUES (?, ?)', ['room', JSON.stringify([room.id])]);
    await new Promise((resolve) => db.close(resolve));
    await attack([...f.channels.keys()].slice(0, 6).map((id) => () => f.deleteChannel(f.ids.staff, id)));
    await settled(f);
    S.flushRemap(f.guildId);
    S.prune();
    const next = [...f.channels.values()].find((c) => c.name === room.name).id;
    assert.notEqual(next, room.id);
    shield.applyPendingRemaps();
    await shield.applyPendingDatabaseRemaps();
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { [next]: { channel: next }, other: f.ids.owner });
    db = open();
    assert.equal((await run(db, 'SELECT v FROM cfg'))[0].v, JSON.stringify([next]));
    await new Promise((resolve) => db.close(resolve));
    assert.ok(!fs.existsSync(path.join(getDataDir(), 'shield-remaps.json')));
  });

  const failed = results.filter(([ok]) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} نجحت`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((error) => { console.error(error); process.exit(1); });
