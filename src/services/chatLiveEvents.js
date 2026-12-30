const { publishToUsers, publishToAudience } = require('./liveEvents');

/** Tell every open app that can see this thread that a message arrived. */
function publishChatMessage({
  threadId,
  messageId,
  senderRole,
  senderId,
  playerId,
  title,
  preview,
  userName,
  silent = false,
}) {
  const event = {
    type: 'chat',
    threadId: Number(threadId),
    messageId: Number(messageId) || 0,
    senderRole,
    senderId: Number(senderId) || 0,
    userId: Number(playerId),
    userName: userName || '',
    title: title || '',
    preview: preview || '',
    silent,
  };
  publishToAudience('staff', event);
  publishToUsers([playerId], { ...event, userName: '' });
}

module.exports = { publishChatMessage };
