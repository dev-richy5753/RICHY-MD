const assert = require('node:assert/strict');
const test = require('node:test');

const { normalizeMessageContent } = require('../src/lib/baileys');
const { getViewOnceMedia, rememberViewOnce } = require('../src/lib/view-once');

test('view-once image wrapped by WhatsApp is still recognized after quote normalization', () => {
    const rawMessage = {
        viewOnceMessageV2: {
            message: {
                imageMessage: {
                    url: 'https://example.test/media',
                    mediaKey: Buffer.from('media-key'),
                    caption: 'Look at this',
                },
            },
        },
    };
    const quoted = { rawMessage, message: normalizeMessageContent(rawMessage) };

    const result = getViewOnceMedia(quoted);

    assert.equal(result.type, 'imageMessage');
    assert.equal(result.media.caption, 'Look at this');
    assert.equal(result.message, rawMessage);
});

test('view-once wrapper nested inside an ephemeral message is recognized', () => {
    const rawMessage = {
        ephemeralMessage: {
            message: {
                viewOnceMessageV2Extension: {
                    message: {
                        imageMessage: { url: 'https://example.test/media', mediaKey: Buffer.from('key') },
                    },
                },
            },
        },
    };

    const result = getViewOnceMedia({ rawMessage, message: normalizeMessageContent(rawMessage) });

    assert.equal(result?.type, 'imageMessage');
});

test('direct view-once media and videos remain supported but regular photos are rejected', () => {
    const image = { imageMessage: { viewOnce: true, url: 'https://example.test/image' } };
    const video = { videoMessage: { viewOnce: true, url: 'https://example.test/video' } };
    const regular = { imageMessage: { url: 'https://example.test/regular' } };

    assert.equal(getViewOnceMedia({ message: image })?.type, 'imageMessage');
    assert.equal(getViewOnceMedia({ message: video })?.type, 'videoMessage');
    assert.equal(getViewOnceMedia({ message: regular }), null);
});

test('empty media keys in quoted copies are recovered from the received original message', () => {
    const original = {
        key: { remoteJid: 'group@g.us', id: 'view-once-123', participant: 'sender@s.whatsapp.net' },
        message: {
            viewOnceMessageV2: {
                message: {
                    imageMessage: {
                        url: 'https://example.test/full-media',
                        mediaKey: Buffer.from('original-media-key'),
                        caption: 'Original photo',
                    },
                },
            },
        },
    };
    const sessionId = `vv-cache-test-${Date.now()}`;
    rememberViewOnce(sessionId, original);

    const quotedMessage = {
        viewOnceMessageV2: {
            message: {
                imageMessage: {
                    url: 'https://example.test/quoted-media',
                    mediaKey: Buffer.alloc(0),
                    caption: 'Original photo',
                },
            },
        },
    };
    const quoted = {
        key: { remoteJid: 'group@g.us', id: 'view-once-123', participant: 'sender@s.whatsapp.net' },
        rawMessage: quotedMessage,
        message: normalizeMessageContent(quotedMessage),
    };

    const result = getViewOnceMedia(quoted, sessionId);

    assert.equal(result.missingMediaKey, false);
    assert.equal(result.media.mediaKey.toString(), 'original-media-key');
    assert.equal(result.key, original.key);
    assert.equal(result.message, original.message);
});

test('view-once media without a key or cached original is reported as unavailable', () => {
    const message = {
        viewOnceMessageV2: {
            message: {
                imageMessage: { url: 'https://example.test/quoted-media', mediaKey: Buffer.alloc(0) },
            },
        },
    };
    const result = getViewOnceMedia({
        key: { remoteJid: 'group@g.us', id: 'not-cached' },
        rawMessage: message,
        message: normalizeMessageContent(message),
    }, `no-cache-${Date.now()}`);

    assert.equal(result.missingMediaKey, true);
});

test('cached view-once messages stay isolated between WhatsApp sessions', () => {
    const raw = {
        key: { remoteJid: 'user@s.whatsapp.net', id: 'private-view-once' },
        message: {
            viewOnceMessage: {
                message: { imageMessage: { mediaKey: Buffer.from('session-key'), url: 'https://example.test/full' } },
            },
        },
    };
    const firstSession = `first-session-${Date.now()}`;
    rememberViewOnce(firstSession, raw);
    const quoted = {
        key: raw.key,
        rawMessage: {
            viewOnceMessage: {
                message: { imageMessage: { mediaKey: Buffer.alloc(0), url: 'https://example.test/quoted' } },
            },
        },
    };
    quoted.message = normalizeMessageContent(quoted.rawMessage);

    assert.equal(getViewOnceMedia(quoted, firstSession).missingMediaKey, false);
    assert.equal(getViewOnceMedia(quoted, `${firstSession}-other`).missingMediaKey, true);
});
