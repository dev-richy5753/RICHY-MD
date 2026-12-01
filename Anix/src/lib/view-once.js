function findViewOnceMessage(message) {
    let current = message;
    for (let depth = 0; current && depth < 5; depth++) {
        const wrapped = current.viewOnceMessage?.message
            || current.viewOnceMessageV2?.message
            || current.viewOnceMessageV2Extension?.message;
        if (wrapped) return wrapped;
        if (current.imageMessage?.viewOnce || current.videoMessage?.viewOnce || current.audioMessage?.viewOnce) return current;
        current = current.ephemeralMessage?.message
            || current.documentWithCaptionMessage?.message
            || current.editedMessage?.message;
    }
    return null;
}

function getViewOnceMediaType(message) {
    if (message?.imageMessage) return 'imageMessage';
    if (message?.videoMessage) return 'videoMessage';
    if (message?.audioMessage) return 'audioMessage';
    return null;
}

function buildViewOnceMediaPayload(message, buffer) {
    const type = getViewOnceMediaType(message);
    if (type === 'imageMessage') return { image: buffer, caption: message.imageMessage.caption || '' };
    if (type === 'videoMessage') return { video: buffer, caption: message.videoMessage.caption || '' };
    if (type === 'audioMessage') {
        return {
            audio: buffer,
            mimetype: message.audioMessage.mimetype || (message.audioMessage.ptt ? 'audio/ogg; codecs=opus' : 'audio/mpeg'),
            ptt: message.audioMessage.ptt === true,
        };
    }
    return null;
}

module.exports = { findViewOnceMessage, getViewOnceMediaType, buildViewOnceMediaPayload };
