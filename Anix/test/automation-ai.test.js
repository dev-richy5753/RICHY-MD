const assert = require('node:assert/strict');
const test = require('node:test');

const { chatReply, clearHistory } = require('../src/lib/chatbot');
const { apiGet } = require('../src/lib/api');
const { handleStatus } = require('../src/lib/status');
const { serializeMessage } = require('../src/lib/serializer');

test('Gemini keeps recent turns, answers concisely, and supports clearing chat memory', async () => {
    const originalFetch = global.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const requests = [];
    const responses = ['A'.repeat(900), 'The answer is orange.', 'Fresh conversation.'];
    process.env.GEMINI_API_KEY = 'test-gemini-key';
    global.fetch = async (input, options) => {
        requests.push({ url: String(input), options, body: JSON.parse(options.body) });
        const response = responses.shift();
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: response }] } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        });
    };

    const sessionId = `test-session-${Date.now()}`;
    const chat = 'test-chat';
    clearHistory(sessionId, chat);
    try {
        const firstRequest = chatReply(sessionId, chat, 'Remember that my favorite color is orange.');
        const secondRequest = chatReply(sessionId, chat, 'What is my favorite color?');
        const [first, second] = await Promise.all([firstRequest, secondRequest]);
        assert.equal(first.answer.length, 900);

        assert.equal(second.answer, 'The answer is orange.');
        assert.equal(requests[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent');
        assert.equal(requests[0].options.headers['x-goog-api-key'], 'test-gemini-key');
        assert.match(requests[1].body.systemInstruction.parts[0].text, /few clear sentences/);
        assert.ok(requests[1].body.contents.some((item) => item.parts[0].text === 'Remember that my favorite color is orange.'));
        assert.ok(requests[1].body.contents.some((item) => item.parts[0].text === 'A'.repeat(900)));
        assert.equal(requests[1].body.generationConfig.maxOutputTokens, 512);

        clearHistory(sessionId, chat);
        await chatReply(sessionId, chat, 'Start fresh.');
        assert.ok(requests[2].body.contents.every((item) => !item.parts[0].text.includes('favorite color is orange')));
    } finally {
        clearHistory(sessionId, chat);
        global.fetch = originalFetch;
        if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = originalKey;
    }
});

test('free Gemini mode refuses image generation and live search without making paid requests', async () => {
    const originalFetch = global.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'test-gemini-key';
    global.fetch = async () => {
        throw new Error('fetch should not be called for paid-only tools');
    };

    try {
        await assert.rejects(chatReply('image-session', 'image-chat', 'Draw a blue bird.', { mode: 'image' }), /did not make a paid image request/);
        await assert.rejects(chatReply('search-session', 'search-chat', 'Search current news.', { mode: 'search' }), /did not make a paid search request/);
    } finally {
        global.fetch = originalFetch;
        if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = originalKey;
    }
});

test('AI reports missing Gemini configuration before making a request', async () => {
    const originalFetch = global.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    global.fetch = async () => {
        throw new Error('fetch should not be called without a key');
    };

    try {
        await assert.rejects(chatReply('missing-key-session', 'missing-key-chat', 'Hello'), /Set GEMINI_API_KEY/);
    } finally {
        global.fetch = originalFetch;
        if (originalKey !== undefined) process.env.GEMINI_API_KEY = originalKey;
    }
});

test('AI API failures report HTTP and JSON errors clearly', async () => {
    const originalFetch = global.fetch;
    try {
        global.fetch = async () => new Response('<html>maintenance</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
        });
        await assert.rejects(apiGet('/ai/unliai'), /API returned invalid JSON with HTTP 200/);

        global.fetch = async () => new Response('unavailable', { status: 503 });
        await assert.rejects(apiGet('/ai/unliai'), /API request failed with HTTP 503/);
    } finally {
        global.fetch = originalFetch;
    }
});

test('new status view and reaction are started immediately and reaction targets only the poster', () => {
    const calls = [];
    const poster = '12345@s.whatsapp.net';
    const key = {
        remoteJid: 'status@broadcast',
        id: `status-${Date.now()}`,
        participant: poster,
    };
    const sock = {
        readMessages(keys) {
            calls.push(['view', keys]);
            return Promise.resolve();
        },
        sendMessage(...args) {
            calls.push(['like', args]);
            return Promise.resolve();
        },
    };
    const settings = {
        get(name, fallback) {
            return ({
                autoStatusView: true,
                autoStatusLike: true,
                statusEmojis: ['🔥'],
            })[name] ?? fallback;
        },
    };

    assert.equal(handleStatus(sock, { key, message: { conversation: 'status text' } }, settings, 'session-a'), true);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], ['view', [key]]);
    assert.equal(calls[1][0], 'like');
    assert.equal(calls[1][1][0], 'status@broadcast');
    assert.deepEqual(calls[1][1][1].react, { text: '🔥', key });
    assert.deepEqual(calls[1][1][2].statusJidList, [poster]);

    handleStatus(sock, { key, message: { conversation: 'duplicate delivery' } }, settings, 'session-a');
    assert.equal(calls.length, 2);
});

test('ghost status reactions are immediate and do not mark statuses viewed', () => {
    const calls = [];
    const key = {
        remoteJid: 'status@broadcast',
        id: `ghost-status-${Date.now()}`,
        participant: '12345@s.whatsapp.net',
    };
    const sock = {
        readMessages() {
            calls.push('view');
            return Promise.resolve();
        },
        sendMessage(...args) {
            calls.push(['like', args]);
            return Promise.resolve();
        },
    };
    const settings = {
        get(name, fallback) {
            return ({
                autoStatusView: false,
                autoStatusLike: true,
                statusEmojis: ['👻'],
            })[name] ?? fallback;
        },
    };

    assert.equal(handleStatus(sock, { key, message: { conversation: 'status text' } }, settings, 'ghost-session'), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'like');
    assert.deepEqual(calls[0][1][1].react, { text: '👻', key });
});

test('serializer recognizes text wrapped in an ephemeral message', () => {
    const message = {
        key: { remoteJid: '12345@s.whatsapp.net', id: 'wrapped-message', fromMe: false },
        message: {
            ephemeralMessage: {
                message: { conversation: 'hello from an expiring chat' },
            },
        },
    };
    const settings = { get: () => null };
    const serialized = serializeMessage({}, message, settings);

    assert.equal(serialized.type, 'conversation');
    assert.equal(serialized.body, 'hello from an expiring chat');
});
