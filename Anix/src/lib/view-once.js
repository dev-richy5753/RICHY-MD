const { normalizeMessageContent } = require('./baileys');

const VIEW_ONCE_WRAPPERS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'];
const NESTED_WRAPPERS = ['ephemeralMessage', 'documentWithCaptionMessage', 'editedMessage'];

function hasViewOnceWrapper(message) {
    if (!message || typeof message !== 'object') return false;
    if (VIEW_ONCE_WRAPPERS.some((key) => message[key])) return true;
    return NESTED_WRAPPERS.some((key) => message[key]?.message && hasViewOnceWrapper(message[key].message));
}

function getViewOnceMedia(quoted) {
    const rawMessage = quoted?.rawMessage || quoted?.message;
    const message = normalizeMessageContent(quoted?.message || rawMessage);
    if (!message || typeof message !== 'object') return null;

    const type = message.imageMessage ? 'imageMessage' : message.videoMessage ? 'videoMessage' : null;
    if (!type) return null;
    const media = message[type];
    if (!media.viewOnce && !hasViewOnceWrapper(rawMessage)) return null;

    return { type, media, message: { [type]: media } };
}

module.exports = { getViewOnceMedia };
