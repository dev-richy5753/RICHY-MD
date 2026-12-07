const assert = require('node:assert/strict');
const test = require('node:test');

const { normalizeMessageContent } = require('../src/lib/baileys');
const { getViewOnceMedia } = require('../src/lib/view-once');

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
    assert.deepEqual(result.message, { imageMessage: result.media });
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
