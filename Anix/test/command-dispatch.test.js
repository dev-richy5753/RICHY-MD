const assert = require('node:assert/strict');
const test = require('node:test');

const { handleMessages } = require('../src/Anix');

test('incoming .ping messages reach the WhatsApp command handler', async () => {
    const sent = [];
    const sock = {
        sendMessage: async (...args) => {
            sent.push(args);
            return { key: { id: String(sent.length) } };
        },
        sendPresenceUpdate: async () => {},
    };
    const values = {
        prefix: '.',
        public: true,
        owners: [],
        banned: [],
        sudo: [],
        workMode: 'all',
        antidelete: { enabled: false },
        autoType: false,
        autoRecord: false,
        autoRecordType: false,
    };
    const settings = {
        get(key, fallback) {
            return Object.hasOwn(values, key) ? values[key] : fallback;
        },
    };
    const message = {
        key: {
            id: 'incoming-ping',
            remoteJid: '14155550999@s.whatsapp.net',
            fromMe: false,
        },
        message: { conversation: '.ping' },
    };

    await handleMessages(sock, { type: 'notify', messages: [message] }, {
        sessionId: 'command-dispatch-test',
        settings,
    });

    const replies = sent.map(([, content]) => content.caption || content.text);
    assert.equal(replies.length, 2);
    assert.equal(replies[0], 'Pinging...');
    assert.match(replies[1], /^🏓 Pong! \d+ms$/);
});

test('the .ai command sends a concise Gemini answer to WhatsApp', async () => {
    const originalFetch = global.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'test-gemini-key';
    let requestUrl;
    global.fetch = async (input) => {
        requestUrl = String(input);
        return new Response(JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'A blue bird.' }] } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const sent = [];
    const sock = {
        sendMessage: async (...args) => {
            sent.push(args);
            return { key: { id: String(sent.length) } };
        },
        sendPresenceUpdate: async () => {},
    };
    const values = {
        prefix: '.',
        public: true,
        owners: [],
        banned: [],
        sudo: [],
        workMode: 'all',
        antidelete: { enabled: false },
        autoType: false,
        autoRecord: false,
        autoRecordType: false,
    };
    const settings = { get: (key, fallback) => Object.hasOwn(values, key) ? values[key] : fallback };
    const message = {
        key: { id: 'ai-text', remoteJid: '14155550998@s.whatsapp.net', fromMe: false },
        message: { conversation: '.ai what is a blue bird?' },
    };

    try {
        await handleMessages(sock, { type: 'notify', messages: [message] }, { sessionId: 'ai-text-test', settings });
        assert.match(requestUrl, /gemini-3\.1-flash-lite:generateContent$/);
        const answer = sent.find(([, content]) => (content.caption || content.text) === 'A blue bird.');
        assert.ok(answer);
    } finally {
        global.fetch = originalFetch;
        if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = originalKey;
    }
});

test('the .ai image command refuses a paid image call in free-only mode', async () => {
    const originalFetch = global.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'test-gemini-key';
    global.fetch = async () => {
        throw new Error('must not call the paid image API');
    };

    const sent = [];
    const sock = {
        sendMessage: async (...args) => {
            sent.push(args);
            return { key: { id: String(sent.length) } };
        },
        sendPresenceUpdate: async () => {},
    };
    const values = {
        prefix: '.',
        public: true,
        owners: [],
        banned: [],
        sudo: [],
        workMode: 'all',
        antidelete: { enabled: false },
        autoType: false,
        autoRecord: false,
        autoRecordType: false,
    };
    const settings = { get: (key, fallback) => Object.hasOwn(values, key) ? values[key] : fallback };
    const message = {
        key: { id: 'ai-image', remoteJid: '14155550997@s.whatsapp.net', fromMe: false },
        message: { conversation: '.ai image a blue bird' },
    };

    try {
        await handleMessages(sock, { type: 'notify', messages: [message] }, { sessionId: 'ai-image-test', settings });
        const refusal = sent.find(([, content]) => (content.caption || content.text)?.includes('did not make a paid image request'));
        assert.ok(refusal);
    } finally {
        global.fetch = originalFetch;
        if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = originalKey;
    }
});
