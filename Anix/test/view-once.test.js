const assert = require('node:assert/strict');
const test = require('node:test');

const { findViewOnceMessage, getViewOnceMediaType, buildViewOnceMediaPayload } = require('../src/lib/view-once');

test('findViewOnceMessage detects a view-once wrapper after ephemeral wrapping', () => {
    const media = { imageMessage: { caption: 'photo' } };
    const message = {
        ephemeralMessage: {
            message: {
                viewOnceMessage: { message: media },
            },
        },
    };

    assert.equal(findViewOnceMessage(message), media);
});

test('findViewOnceMessage detects the newer view-once extension wrapper', () => {
    const media = { videoMessage: { caption: 'video' } };
    const message = { viewOnceMessageV2Extension: { message: media } };

    assert.equal(findViewOnceMessage(message), media);
});

test('findViewOnceMessage accepts media carrying the view-once marker', () => {
    const message = { imageMessage: { viewOnce: true } };

    assert.equal(findViewOnceMessage(message), message);
});

test('findViewOnceMessage detects view-once audio wrappers', () => {
    const audio = { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true } };
    const message = { viewOnceMessageV2: { message: audio } };

    assert.equal(findViewOnceMessage(message), audio);
});

test('findViewOnceMessage accepts audio carrying the view-once marker', () => {
    const message = { audioMessage: { viewOnce: true } };

    assert.equal(findViewOnceMessage(message), message);
});

test('findViewOnceMessage does not treat regular media as view-once', () => {
    assert.equal(findViewOnceMessage({ imageMessage: { caption: 'regular photo' } }), null);
});

test('view-once audio payload preserves voice-note type and mimetype', () => {
    const buffer = Buffer.from('audio bytes');
    const message = {
        audioMessage: {
            mimetype: 'audio/ogg; codecs=opus',
            ptt: true,
        },
    };

    assert.equal(getViewOnceMediaType(message), 'audioMessage');
    assert.deepEqual(buildViewOnceMediaPayload(message, buffer), {
        audio: buffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
    });
});
