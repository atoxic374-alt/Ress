const { ChannelType } = require('discord.js');

const LOG_DESTINATION_TYPES = [
    ChannelType.GuildText,
    ChannelType.GuildAnnouncement,
    ChannelType.PublicThread,
    ChannelType.PrivateThread,
    ChannelType.AnnouncementThread,
    ChannelType.GuildForum,
];

/**
 * Discord forum posts are represented by threads under a ForumChannel. The
 * configured destination can therefore be a normal channel, an existing
 * thread/post, or the forum channel itself.
 */
async function fetchLogDestination(client, destinationId) {
    if (!client || !destinationId) return null;
    const destination = await client.channels.fetch(String(destinationId)).catch(() => null);
    if (!destination || !destination.isTextBased?.()) return null;
    return destination;
}

async function listForumPosts(client, forumId) {
    const forum = await fetchLogDestination(client, forumId);
    if (!forum || forum.type !== ChannelType.GuildForum || !forum.threads?.fetchActive) return [];

    const posts = new Map();
    const active = await forum.threads.fetchActive().catch(() => null);
    for (const post of active?.threads?.values?.() || []) posts.set(post.id, post);

    const archived = await forum.threads.fetchArchived({ type: 'public', fetchAll: true, limit: 100 }).catch(() => null);
    for (const post of archived?.threads?.values?.() || []) posts.set(post.id, post);

    return [...posts.values()]
        .sort((a, b) => (b.createdTimestamp || 0) - (a.createdTimestamp || 0))
        .slice(0, 25);
}

/**
 * Send to a configured destination. A ForumChannel is only used as a picker
 * for its existing posts; logs must always target an existing post/thread.
 */
async function sendLogDestination(client, destinationId, payload, postName = 'سجل النظام') {
    const destination = await fetchLogDestination(client, destinationId);
    if (!destination) return null;

    if (destination.type === ChannelType.GuildForum && destination.threads?.create) {
        console.error(`[logDestination] تم اختيار Forum نفسه (${destination.name}) وليس Post موجودًا. لن يتم إنشاء Post جديد.`);
        return null;
    }

    if (!destination.send) return null;
    return destination.send(payload);
}

module.exports = {
    LOG_DESTINATION_TYPES,
    fetchLogDestination,
    listForumPosts,
    sendLogDestination,
};
