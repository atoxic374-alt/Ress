const { ChannelType, PermissionFlagsBits } = require('discord.js');

const BOT_FORUM_PERMISSIONS = {
    ViewChannel: true,
    SendMessages: true,
    CreatePublicThreads: true,
    SendMessagesInThreads: true,
    EmbedLinks: true,
    ReadMessageHistory: true,
};

async function syncForumPermissions(client) {
    let forums = 0;
    let posts = 0;
    let skipped = 0;

    for (const guild of client.guilds.cache.values()) {
        const channels = await guild.channels.fetch().catch(() => null);
        if (!channels) continue;

        for (const forum of channels.filter(channel => channel?.type === ChannelType.GuildForum).values()) {
            const permissions = forum.permissionsFor?.(client.user);
            if (!permissions?.has(PermissionFlagsBits.ManageChannels)) {
                skipped++;
                console.warn(`[forumPermissions] لا يمكن تعديل ${guild.name}/${forum.name}: البوت يحتاج Manage Channels.`);
                continue;
            }

            try {
                await forum.permissionOverwrites.edit(client.user.id, BOT_FORUM_PERMISSIONS, {
                    reason: 'مزامنة صلاحيات البوت على Forum السجلات',
                });
                forums++;
            } catch (error) {
                console.warn(`[forumPermissions] فشل تعديل Forum ${forum.name}:`, error.message);
                continue;
            }

            const allPosts = new Map();
            const active = await forum.threads.fetchActive().catch(() => null);
            for (const post of active?.threads?.values?.() || []) allPosts.set(post.id, post);
            const archived = await forum.threads.fetchArchived({ type: 'public', fetchAll: true, limit: 100 }).catch(() => null);
            for (const post of archived?.threads?.values?.() || []) allPosts.set(post.id, post);

            for (const post of allPosts.values()) {
                try {
                    if (post.permissionOverwrites?.edit) {
                        await post.permissionOverwrites.edit(client.user.id, BOT_FORUM_PERMISSIONS, {
                            reason: 'مزامنة صلاحيات البوت على Post السجلات',
                        });
                        posts++;
                    }
                } catch (error) {
                    console.warn(`[forumPermissions] فشل تعديل Post ${post.name}:`, error.message);
                }
            }
        }
    }

    console.log(`[forumPermissions] تمت المزامنة: ${forums} Forum و${posts} Post. تم تجاوز ${skipped} Forum بسبب الصلاحيات.`);
    return { forums, posts, skipped };
}

module.exports = { syncForumPermissions };
