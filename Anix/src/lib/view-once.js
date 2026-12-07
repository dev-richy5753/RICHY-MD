const { normalizeMessageContent } = require('./baileys');

const VIEW_ONCE_WRAPPERS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'];
const NESTED_WRAPPERS = ['ephemeralMessage', 'documentWithCaptionMessage', 'editedMessage'];
const cachedMessages = new Map();
const CACHE_TTL = 60 * 60 * 1000;
const MAX_CACHE_SIZE = 1000;

function hasViewOnceWrapper(message) {
    if (!message || typeof message !== 'object') return false;
    if (VIEW_ONCE_WRAPPERS.some((key) => message[key])) return true;
    return NESTED_WRAPPERS.some((key) => message[key]?.message && hasViewOnceWrapper(message[key].message));
}

function hasMediaKey(media) {
    return typeof media?.mediaKey === 'string'
        ? media.mediaKey.length > 0
        : media?.mediaKey?.length > 0;
}

function messageId(sessionId, remoteJid, id) {
    return `${sessionId}:${remoteJid}:${id}`;
}

function rememberViewOnce(sessionId, raw) {
    if (!sessionId || !raw?.key?.remoteJid || !raw?.key?.id || !raw.message) return;
    const message = normalizeMessageContent(raw.message);
    if (!message) return;
    const type = message.imageMessage ? 'imageMessage' : message.videoMessage ? 'videoMessage' : null;
    if (!type || (!message[type].viewOnce && !hasViewOnceWrapper(raw.message)) || !hasMediaKey(message[type])) return;

    const key = messageId(sessionId, raw.key.remoteJid, raw.key.id);
    cachedMessages.delete(key);
    cachedMessages.set(key, { raw, savedAt: Date.now() });
    for (const [cachedId, cached] of cachedMessages) {
        if (Date.now() - cached.savedAt > CACHE_TTL) cachedMessages.delete(cachedId);
    }
    while (cachedMessages.size > MAX_CACHE_SIZE) {
        cachedMessages.delete(cachedMessages.keys().next().value);
    }
}

function getViewOnceMedia(quoted, sessionId) {
    let rawMessage = quoted?.rawMessage || quoted?.message;
    let message = normalizeMessageContent(quoted?.message || rawMessage);
    if (!message || typeof message !== 'object') return null;

    const type = message.imageMessage ? 'imageMessage' : message.videoMessage ? 'videoMessage' : null;
    if (!type) return null;
    let media = message[type];
    if (!media.viewOnce && !hasViewOnceWrapper(rawMessage)) return null;

    let key = quoted.key;
    if (!hasMediaKey(media) && sessionId && quoted?.key?.remoteJid && quoted?.key?.id) {
        const cached = cachedMessages.get(messageId(sessionId, quoted.key.remoteJid, quoted.key.id));
        if (cached && Date.now() - cached.savedAt <= CACHE_TTL) {
            rawMessage = cached.raw.message;
            message = normalizeMessageContent(rawMessage);
            media = message[type];
            key = cached.raw.key;
        }
    }

    return {
        type,
        media,
        message: rawMessage,
        key,
        missingMediaKey: !hasMediaKey(media),
    };
}

module.exports = { getViewOnceMedia, rememberViewOnce };
