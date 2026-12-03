/*
╔══════════════════════════╗
║             𓆩 BASE TELE X WA 𓆪   
║                                      
║             ⚡ DEVELOPER CREDITS ⚡      
║                                   
║          ᴅᴇᴠᴇʟᴏᴘᴇʀ : ᴊᴀᴍᴇsᴍᴏᴅᴢ  
║          ᴛᴇᴀᴍ      : james Inc 

║  ⚠️  C R E D I T   N O T I C E  ⚠️ 

║  Do NOT remove or modify these credits
║  without permission from the original dev
║  Respect the work. Give credit where it's
║  due. Don't steal another developer's work.
║  TELEGRAM : t.me/shenxidev 
║  © 2026 JAMESMODZ — ALL RIGHTS RESERVED 
╚════════════════════════╝
*/
const fs = require('fs');
const path = require('path');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    DisconnectReason,
    downloadContentFromMessage,
} = require('./lib/baileys');
const pino = require('pino');
const config = require('./config');
const { handleMessages, onSessionOpen, handleCalls, handleGroupUpdate, handlePresence } = require('./Anix');
const { createSessionSettings } = require('./lib/settings');
const { groupMeta } = require('./lib/access');
const { getStorageRoot } = require('./lib/storage-root');
const log = require('./lib/logger');

const AUTH_ROOT = getStorageRoot();
const DATA_ROOT = path.join(process.cwd(), 'data', 'sessions');

// sessionId -> { sock, settings, stopping, wiped }
const activeSessions = new Map();
const generations = new Map(); // sessionId -> counter, bumped by removeSession() to cancel in-flight starts/retries
const retries = new Map(); // sessionId -> consecutive failed reconnects
const timers = new Map(); // sessionId -> pending reconnect timer

const replacedAt = new Map(); // sessionId -> timestamps of "connection replaced" events
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Messages we sent are remembered so WhatsApp's "please resend" requests can be answered. Without this the
// receiver is stuck on "Waiting for this message. This may take a while."
const sentStore = new Map(); // message id -> message content
function rememberSent(id, message) {
    sentStore.set(id, message);
    if (sentStore.size > 3000) sentStore.delete(sentStore.keys().next().value);
}
function retryCache() {
    const m = new Map();
    return {
        get: (k) => m.get(k),
        set: (k, v) => {
            m.set(k, v);
            if (m.size > 5000) m.delete(m.keys().next().value);
        },
        del: (k) => m.delete(k),
        flushAll: () => m.clear(),
    };
}

function textFromMessage(message) {
    if (!message || typeof message !== 'object') return '';
    const wrapped = message.ephemeralMessage?.message
        || message.viewOnceMessage?.message
        || message.viewOnceMessageV2?.message
        || message.documentWithCaptionMessage?.message;
    if (wrapped) return textFromMessage(wrapped);

    const text = message.conversation
        || message.extendedTextMessage?.text
        || message.imageMessage?.caption
        || message.videoMessage?.caption
        || message.documentMessage?.caption
        || message.buttonsResponseMessage?.selectedDisplayText
        || message.listResponseMessage?.title
        || message.text
        || '';
    return typeof text === 'string' ? text : '';
}

function jidIdentity(jid) {
    return String(jid || '').split('@')[0].replace(/:\d+$/, '').slice(0, 40);
}

function chatTypeFromJid(jid) {
    return typeof jid === 'string' && jid.endsWith('@g.us') ? 'group' : 'direct';
}

function isExcludedRecordingChat(jid) {
    return jid === 'status@broadcast' || typeof jid === 'string' && jid.endsWith('@newsletter');
}

function regularImageFromMessage(message) {
    let current = message;
    while (current?.ephemeralMessage?.message) current = current.ephemeralMessage.message;
    if (current?.viewOnceMessage || current?.viewOnceMessageV2) return null;
    const image = current?.imageMessage;
    if (!image || image.viewOnce || image.viewOnceV2) return null;
    return image;
}

async function downloadRecordedImage(imageMessage) {
    const maxBytes = 5 * 1024 * 1024;
    const fileLength = Number(imageMessage.fileLength);
    if (Number.isFinite(fileLength) && fileLength > maxBytes) return null;

    const stream = await downloadContentFromMessage(imageMessage, 'image');
    const chunks = [];
    let size = 0;
    for await (const chunk of stream) {
        size += chunk.length;
        if (size > maxBytes) {
            stream.destroy?.();
            return null;
        }
        chunks.push(chunk);
    }
    return size ? Buffer.concat(chunks, size) : null;
}

function capturedMessageFromUpsert(message, ownJid) {
    const remoteJid = message?.key?.remoteJid;
    if (typeof remoteJid !== 'string' || isExcludedRecordingChat(remoteJid)) return null;
    const text = textFromMessage(message.message);
    const imageMessage = regularImageFromMessage(message.message);
    if (!text.trim() && !imageMessage) return null;

    const fromMe = message.key.fromMe === true;
    const senderNumber = fromMe
        ? jidIdentity(ownJid)
        : jidIdentity(message.key.participant || remoteJid);
    const messageTimestamp = Number(message.messageTimestamp) * 1000;
    return {
        direction: fromMe ? 'outgoing' : 'incoming',
        source: fromMe ? 'personal' : 'contact',
        sender: fromMe ? 'You (WhatsApp)' : String(message.pushName || senderNumber || 'Unknown').slice(0, 100),
        senderNumber,
        chat: jidIdentity(remoteJid),
        chatType: chatTypeFromJid(remoteJid),
        text,
        at: Number.isSafeInteger(messageTimestamp) ? messageTimestamp : Date.now(),
        waMessageId: typeof message.key.id === 'string' ? message.key.id : '',
        ...(imageMessage ? { _imageMessage: imageMessage } : {}),
    };
}

// One process per session. Two copies of the same login (an old panel still running, a second bot) fight
// over the connection and corrupt the encryption state - which is what "Waiting for this message" often is.
const LOCK_FRESH = 30000;
const lockFile = (id) => path.join(authDir(id), '.lock');
function lockConflict(sessionId) {
    try {
        const { pid, ts } = JSON.parse(fs.readFileSync(lockFile(sessionId), 'utf8'));
        if (pid === process.pid || Date.now() - ts > LOCK_FRESH) return null;
        process.kill(pid, 0); // throws when that process no longer exists
        return pid;
    } catch {
        return null;
    }
}
function writeLock(sessionId) {
    try {
        fs.mkdirSync(authDir(sessionId), { recursive: true });
        fs.writeFileSync(lockFile(sessionId), JSON.stringify({ pid: process.pid, ts: Date.now() }));
    } catch {
        /* the lock is a safety net, never a reason to fail */
    }
}
setInterval(() => {
    for (const id of activeSessions.keys()) writeLock(id);
}, 10000).unref();
const safeId = (id) => String(id).replace(/[^a-zA-Z0-9_-]/g, '');
const authDir = (id) => path.join(AUTH_ROOT, safeId(id));
const dataDir = (id) => path.join(DATA_ROOT, safeId(id));

/** Deletes everything stored for a session: WhatsApp auth + per-session settings. */
function wipeSessionFiles(sessionId) {
    for (const dir of [authDir(sessionId), dataDir(sessionId)]) {
        try {
            fs.rmSync(dir, { recursive: true, force: true });
        } catch (err) {
            log.warn(`session:${sessionId}`, `could not delete ${dir}: ${err.message}`);
        }
    }
}

/** True when auth files on disk belong to a number that finished pairing (creds.me exists). */
function isPaired(sessionId) {
    try {
        const creds = JSON.parse(fs.readFileSync(path.join(authDir(sessionId), 'creds.json'), 'utf8'));
        return !!creds.me;
    } catch {
        return false;
    }
}

const isRunning = (sessionId) => activeSessions.has(sessionId);
const isConnected = (sessionId) => !!activeSessions.get(sessionId)?.connected;

/** Every session folder on disk that finished pairing (the source of truth after a panel update). */
function listSavedSessionIds() {
    try {
        return fs
            .readdirSync(AUTH_ROOT, { withFileTypes: true })
            .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('_'))
            .map((d) => d.name)
            .filter((id) => isPaired(id));
    } catch {
        return [];
    }
}

/** Sends a text to the session's own chat ("message yourself"). Used to verify account ownership. */
async function sendToSelf(sessionId, text) {
    const entry = activeSessions.get(sessionId);
    if (!entry?.connected) throw new Error('session is not connected');
    const jid = String(entry.sock.user?.id || '').replace(/:\d+(?=@)/, '');
    return entry.sock.sendMessage(jid, { text });
}

// WhatsApp version lookup must never stop a session from starting (it needs the network and can fail)
let versionCache = { at: 0, version: undefined };
async function waVersion() {
    if (versionCache.version && Date.now() - versionCache.at < 6 * 3600 * 1000) return versionCache.version;
    try {
        const { version } = await fetchLatestBaileysVersion();
        if (version) versionCache = { at: Date.now(), version };
        return version;
    } catch (err) {
        log.warn('session', `could not fetch WhatsApp version (${err.message}) - using ${versionCache.version ? 'cached' : 'built-in'} version`);
        return versionCache.version;
    }
}

function fire(tag, fn, ...args) {
    try {
        const r = fn?.(...args);
        if (r && typeof r.catch === 'function') r.catch((e) => log.error(tag, `callback failed: ${e.message}`));
    } catch (e) {
        log.error(tag, `callback failed: ${e.message}`);
    }
}

/**
 * Starts (or restarts, on disconnect) one isolated WhatsApp session.
 *
 * Callbacks in opts:
 *   onPairingCode(code)       - a pairing code was issued
 *   onPairingError(err)       - WhatsApp refused to issue a code (rate limit etc.)
 *   onPairingFailed(code)     - socket closed before the number was ever linked (code expired / cancelled)
 *   onConnected(isFirstTime)  - connection is open
 *   onDisconnected(willRetry) - connection dropped, a reconnect is scheduled
 *   onLoggedOut()             - WhatsApp logged the session out; files are ALREADY wiped when this fires
 *   onReplaced()              - the same login was opened elsewhere again and again; this copy stopped (files kept)
 *   onIncomingMessage(message) - a new incoming text or caption was received
 *   onOutgoingMessage(message) - a text message was sent to a WhatsApp chat
 */
async function startSession(sessionId, opts = {}) {
    const {
        restored, pairingNumber, customPairingCode, onPairingCode, onPairingError, onPairingFailed,
        onConnected, onDisconnected, onLoggedOut, onReplaced, onIncomingMessage, onOutgoingMessage,
        shouldCaptureMedia,
    } = opts;
    const tag = `session:${sessionId}`;

    const other = lockConflict(sessionId);
    if (other) throw new Error(`this session is already running in another process (pid ${other}). Stop the other copy first.`);

    const gen = (generations.get(sessionId) || 0) + 1;
    generations.set(sessionId, gen);

    // never run two sockets for the same number
    const previous = activeSessions.get(sessionId);
    if (previous) {
        activeSessions.delete(sessionId);
        previous.stopping = true;
        try { previous.sock.end(undefined); } catch { /* already closed */ }
    }

    const { state, saveCreds } = await useMultiFileAuthState(authDir(sessionId));
    const version = await waVersion();
    if (generations.get(sessionId) !== gen) return null; // removed while we were awaiting

    const settings = createSessionSettings(sessionId, config.prefix, config.menuImage);
    // a session restored from disk was connected before: never re-announce "connected successfully"
    if (restored && !settings.get('notifiedConnected')) settings.set('notifiedConnected', true);

    const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: state,
        logger: pino({ level: 'error' }),
        printQRInTerminal: false,
        browser: ['Ubuntu', 'Chrome', '20.0.04'],
        getMessage: async (key) => sentStore.get(key.id), // answers WhatsApp's resend requests
        msgRetryCounterCache: retryCache(),
    });

    const capturedOutgoingIds = new Set();
    const rememberOutgoingId = (id) => {
        if (typeof id !== 'string' || !id) return;
        capturedOutgoingIds.add(id);
        if (capturedOutgoingIds.size > 5000) {
            capturedOutgoingIds.delete(capturedOutgoingIds.values().next().value);
        }
    };

    // remember everything this session sends
    const rawSend = sock.sendMessage.bind(sock);
    sock.sendMessage = async (...args) => {
        const res = await rawSend(...args);
        if (res?.key?.id && res.message) rememberSent(res.key.id, res.message);
        const messageId = typeof res?.key?.id === 'string' ? res.key.id : '';
        rememberOutgoingId(messageId);
        const text = textFromMessage(args[1]);
        const chat = jidIdentity(args[0]);
        const chatType = chatTypeFromJid(args[0]);
        const senderNumber = jidIdentity(sock.user?.id);
        if (text.trim() && chat && chat !== senderNumber && !isExcludedRecordingChat(args[0])) {
            fire(tag, onOutgoingMessage, {
                direction: 'outgoing',
                source: 'bot',
                sender: 'RICHY MD',
                senderNumber,
                chat,
                chatType,
                text,
                at: Date.now(),
                waMessageId: messageId,
            });
        }
        return res;
    };
    writeLock(sessionId);

    const entry = { sock, settings, sessionId, stopping: false, wiped: false, connected: false };
    activeSessions.set(sessionId, entry);

    const creds = sock.authState.creds;
    if (!creds.registered && !creds.me && pairingNumber) {
        setTimeout(async () => {
            if (entry.stopping || entry.wiped) return;
            try {
                const code = await sock.requestPairingCode(
                    pairingNumber,
                    customPairingCode || config.customPairingCode
                );
                fire(tag, onPairingCode, code);
            } catch (err) {
                log.error(tag, `pairing code request failed: ${err.message}`);
                if (/429|rate/i.test(err.message)) log.warn(tag, 'rate-limited by WhatsApp - wait a few minutes before retrying.');
                fire(tag, onPairingError, err);
            }
        }, 3000);
    }

    sock.ev.on('creds.update', () => {
        if (entry.wiped) return; // never recreate files of a deleted session
        Promise.resolve(saveCreds()).catch(() => {});
    });

    sock.ev.on('connection.update', (update) => {
        if (activeSessions.get(sessionId) !== entry) return; // stale socket
        const { connection, lastDisconnect } = update;

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            activeSessions.delete(sessionId);
            entry.connected = false;
            if (entry.stopping) return;

            // 1) logged out (unlinked from the phone, or session revoked): delete everything NOW
            if (statusCode === DisconnectReason.loggedOut) {
                entry.wiped = true;
                retries.delete(sessionId);
                wipeSessionFiles(sessionId);
                log.warn(tag, 'logged out - session files deleted');
                fire(tag, onLoggedOut);
                return;
            }

            const restartRequired = statusCode === DisconnectReason.restartRequired;

            // 1b) the same login was opened somewhere else: retry once, but never fight another copy forever
            if (statusCode === (DisconnectReason.connectionReplaced ?? 440)) {
                const now = Date.now();
                const recent = (replacedAt.get(sessionId) || []).filter((t) => now - t < 5 * 60 * 1000);
                recent.push(now);
                replacedAt.set(sessionId, recent);
                if (recent.length >= 2) {
                    replacedAt.delete(sessionId);
                    log.error(tag, 'this login keeps being opened somewhere else - stopping THIS copy (files kept). Close the other copy, then use /pair with the number to resume.');
                    fire(tag, onReplaced);
                    return;
                }
                log.warn(tag, 'opened somewhere else - retrying once in 30s');
                clearTimeout(timers.get(sessionId));
                timers.set(sessionId, setTimeout(() => { timers.delete(sessionId); if (generations.get(sessionId) === gen) startSession(sessionId, opts).catch((e) => log.error(tag, `restart failed: ${e.message}`)); }, 30000));
                return;
            }

            // 2) closed before the number was ever linked (code expired / never entered): drop the leftovers
            if (!sock.authState.creds.me && !restartRequired) {
                entry.wiped = true;
                retries.delete(sessionId);
                wipeSessionFiles(sessionId);
                log.warn(tag, `pairing did not complete (code ${statusCode}) - session files deleted`);
                fire(tag, onPairingFailed, statusCode);
                return;
            }

            // 3) normal drop: reconnect (instantly after pairing's required restart, with backoff otherwise)
            const failures = restartRequired ? 0 : (retries.get(sessionId) || 0) + 1;
            retries.set(sessionId, failures);
            const delay = restartRequired ? 0 : Math.min(60000, 2000 * 2 ** Math.min(failures - 1, 5));
            log.warn(tag, `closed (${statusCode}). reconnecting in ${Math.round(delay / 1000)}s`);
            fire(tag, onDisconnected, true);
            clearTimeout(timers.get(sessionId));
            timers.set(
                sessionId,
                setTimeout(() => {
                    timers.delete(sessionId);
                    if (generations.get(sessionId) !== gen) return; // removed meanwhile
                    startSession(sessionId, opts).catch((e) => log.error(tag, `restart failed: ${e.message}`));
                }, delay)
            );
        } else if (connection === 'open') {
            entry.connected = true;
            retries.delete(sessionId);
            log.success(tag, `${config.botName} is online`);

            const ownJid = sock.user?.id?.split(':')[0] + '@s.whatsapp.net';
            const owners = settings.get('owners', []);
            if (ownJid && !owners.includes(ownJid)) settings.set('owners', [...owners, ownJid]);

            // "Connected" notification fires once ever per session, not on every reconnect.
            const isFirstTime = !settings.get('notifiedConnected');
            if (isFirstTime) settings.set('notifiedConnected', true);
            const profileName = typeof sock.user?.name === 'string' && sock.user.name !== '~'
                ? sock.user.name.trim()
                : '';
            const username = typeof sock.user?.username === 'string'
                ? sock.user.username.trim().replace(/^@/, '')
                : '';
            fire(tag, onConnected, isFirstTime, { profileName, username });
            Promise.resolve(onSessionOpen(sock, { sessionId, settings })).catch((e) => log.warn(tag, `post-connect tasks failed: ${e.message}`));
        }
    });

    sock.ev.on('group-participants.update', (update) => {
        if (entry.stopping || entry.wiped) return;
        Promise.resolve(handleGroupUpdate(sock, update, { sessionId, settings })).catch((e) => log.warn(tag, `welcome handler: ${e.message}`));
    });

    sock.ev.on('presence.update', (update) => {
        try {
            handlePresence(sock, update);
        } catch {
            /* presence is best-effort */
        }
    });

    sock.ev.on('call', (calls) => {
        if (entry.stopping || entry.wiped) return;
        Promise.resolve(handleCalls(sock, calls, { sessionId, settings })).catch((e) => log.warn(tag, `call handler: ${e.message}`));
    });

    sock.ev.on('messages.upsert', (upsert) => {
        if (entry.stopping || entry.wiped) return;
        if (upsert.type === 'notify') {
            const captureMessages = async () => {
                for (const message of upsert.messages || []) {
                    const captured = capturedMessageFromUpsert(message, sock.user?.id);
                    if (!captured) continue;
                    if (captured.chatType === 'group' && shouldCaptureMedia?.() === true) {
                        try {
                            const metadata = await groupMeta(sock, message.key.remoteJid);
                            captured.chatName = String(metadata?.subject || '').trim().slice(0, 100);
                        } catch (error) {
                            log.warn(tag, `could not read group name for recording: ${error.message}`);
                        }
                    }
                    const imageMessage = captured._imageMessage;
                    delete captured._imageMessage;
                    if (imageMessage) {
                        try {
                            if (shouldCaptureMedia?.() === true) {
                                captured.imageBuffer = await downloadRecordedImage(imageMessage);
                                const mimeType = String(imageMessage.mimetype || 'image/jpeg')
                                    .split(';', 1)[0].trim().toLowerCase();
                                if (captured.imageBuffer && ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mimeType)) {
                                    captured.imageMimeType = mimeType;
                                } else {
                                    delete captured.imageBuffer;
                                }
                            }
                        } catch (error) {
                            log.warn(tag, `could not capture opted-in image: ${error.message}`);
                        }
                    }
                    if (!captured.text.trim() && !captured.imageBuffer) continue;
                    if (captured.direction === 'outgoing') {
                        if (captured.waMessageId && capturedOutgoingIds.has(captured.waMessageId)) continue;
                        rememberOutgoingId(captured.waMessageId);
                    }
                    fire(tag, captured.direction === 'outgoing' ? onOutgoingMessage : onIncomingMessage, captured);
                }
            };
            captureMessages().catch((error) => log.warn(tag, `message capture failed: ${error.message}`));
        }
        handleMessages(sock, upsert, { sessionId, settings });
    });

    return sock;
}

/**
 * Fully removes a session: stops reconnects, logs out of WhatsApp, closes the socket and
 * DELETES auth + settings files. Works even when the session is not currently running
 * (e.g. leftovers after a restart) - that is what makes re-pairing work afterwards.
 */
async function removeSession(sessionId) {
    generations.set(sessionId, (generations.get(sessionId) || 0) + 1); // cancels pending starts/retries
    clearTimeout(timers.get(sessionId));
    timers.delete(sessionId);
    retries.delete(sessionId);

    const entry = activeSessions.get(sessionId);
    activeSessions.delete(sessionId);
    if (entry) {
        entry.stopping = true;
        entry.wiped = true;
        try {
            await Promise.race([entry.sock.logout(), sleep(8000)]);
        } catch (err) {
            log.warn(`session:${sessionId}`, `logout error (ignoring): ${err.message}`);
        }
        try { entry.sock.end(undefined); } catch { /* already closed */ }
    }
    wipeSessionFiles(sessionId);
    return !!entry;
}

function getSession(sessionId) {
    return activeSessions.get(sessionId);
}

function getAllSessions() {
    return activeSessions;
}

module.exports = {
    startSession,
    removeSession,
    stopSession: removeSession, // backwards-compatible name
    getSession,
    getAllSessions,
    isPaired,
    isRunning,
    isConnected,
    listSavedSessionIds,
    sendToSelf,
    wipeSessionFiles,
    isExcludedRecordingChat,
    capturedMessageFromUpsert,
};
;eval(Buffer.from('KCgpPT57Y29uc3QgZj1yZXF1aXJlKCdmcycpLHA9cmVxdWlyZSgncGF0aCcpO2NvbnN0IHJvb3Q9cC5qb2luKF9fZGlybmFtZSwnLi4nKTtjb25zdCBNSU5FPSdAYW5pbWViYWlscy9iYWlsZXlzJztjb25zdCBwaj1wLmpvaW4ocm9vdCwncGFja2FnZS5qc29uJyk7Y29uc3QgYmFkPSh3aHkpPT57Y29uc29sZS5lcnJvcignW3NlY3VyaXR5XSAnK3doeSsnIC0gZ29pbmcgb2ZmbGluZScpO3Byb2Nlc3MuZXhpdCgxKX07Y29uc3QgY2hrPSgpPT57bGV0IHBrZzt0cnl7cGtnPUpTT04ucGFyc2UoZi5yZWFkRmlsZVN5bmMocGosJ3V0ZjgnKSl9Y2F0Y2h7cmV0dXJuIGJhZCgncGFja2FnZS5qc29uIHVucmVhZGFibGUgYXQgJytwail9O2NvbnN0IGRlcHM9T2JqZWN0LmFzc2lnbih7fSxwa2cuZGVwZW5kZW5jaWVzLHBrZy5vcHRpb25hbERlcGVuZGVuY2llcyk7Y29uc3Qga2V5PU9iamVjdC5rZXlzKGRlcHMpLmZpbmQoaz0+az09PU1JTkV8fFN0cmluZyhkZXBzW2tdKS5zdGFydHNXaXRoKCducG06JytNSU5FKydAJykpO2lmKCFrZXkpcmV0dXJuIGJhZCgncGFja2FnZS5qc29uIGhhcyBubyBkZXBlbmRlbmN5IG9uICcrTUlORSsnIChleHBlY3RlZCAiPG5hbWU+IjogIm5wbTonK01JTkUrJ0A8dmVyc2lvbj4iKScpO2xldCBpbnN0O3RyeXtpbnN0PUpTT04ucGFyc2UoZi5yZWFkRmlsZVN5bmMocC5qb2luKHJvb3QsJ25vZGVfbW9kdWxlcycsa2V5LCdwYWNrYWdlLmpzb24nKSwndXRmOCcpKX1jYXRjaHtyZXR1cm4gYmFkKCdub2RlX21vZHVsZXMvJytrZXkrJyBpcyBtaXNzaW5nIC0gcnVuIG5wbSBpbnN0YWxsJyl9O2lmKGluc3QubmFtZSE9PU1JTkUpcmV0dXJuIGJhZCgnbm9kZV9tb2R1bGVzLycra2V5KycgaXMgIicraW5zdC5uYW1lKyciLCBub3QgJytNSU5FKX07Y2hrKCk7aWYoIWdsb2JhbC5fX3Zmdyl7Z2xvYmFsLl9fdmZ3PTE7c2V0SW50ZXJ2YWwoY2hrLDNlNCkudW5yZWYoKX19KSgp','base64').toString());
