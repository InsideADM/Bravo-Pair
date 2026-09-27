const express = require('express');
const path = require('path');
const rateLimit = require('express-rate-limit');
const QRCode = require('qrcode');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers } = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const zlib = require('zlib');

const logger = pino({ level: 'error' });
const PORT = process.env.PORT || 3000;
const SESSION_PREFIX = process.env.SESSION_PREFIX || 'BRAVO-SESSION;;;';
const SESSION_TTL = 30 * 60 * 1000;

const SESSIONS_DIR = path.join(process.cwd(), 'pair_sessions');
if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });

const activeSessions = new Map();

const app = express();
app.set('trust proxy', 1);
app.use(express.json());

const limiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 15,
    message: { success: false, message: 'Too many attempts. Try again in 10 minutes.' },
    standardHeaders: true,
    legacyHeaders: false,
});

function compressCreds(credsJson) {
    const json = JSON.stringify(credsJson);
    return zlib.deflateSync(json).toString('base64');
}

function buildSessionIdFromCreds(creds) {
    if (!creds || !creds.me || !creds.me.id) return null;
    return `${SESSION_PREFIX}${compressCreds(creds)}`;
}

function readCredsFile(credsPath) {
    if (!fs.existsSync(credsPath)) return null;
    try {
        const parsed = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
        if (parsed && parsed.me && parsed.me.id) return parsed;
    } catch {}
    return null;
}

function cleanupOldSessions() {
    const now = Date.now();
    for (const [number, state] of activeSessions.entries()) {
        if (state.status === 'connected') {
            if (now - state.connectedAt > 5 * 60 * 1000) {
                console.log(`[CLEANUP] Removing delivered session for ${number}`);
                try { fs.rmSync(state.sessionPath, { recursive: true, force: true }); } catch {}
                activeSessions.delete(number);
            }
            continue;
        }
        if (now - state.startedAt > SESSION_TTL) {
            console.log(`[CLEANUP] Removing stale session for ${number}`);
            try { state.socket?.end?.(undefined); } catch {}
            try { fs.rmSync(state.sessionPath, { recursive: true, force: true }); } catch {}
            activeSessions.delete(number);
        }
    }
}
setInterval(cleanupOldSessions, 5 * 60 * 1000);
setTimeout(cleanupOldSessions, 5000);

async function startPairing(number, mode) {
    if (activeSessions.has(number)) {
        const existing = activeSessions.get(number);
        if (existing.status === 'connected') {
            return existing;
        }
        if (existing.mode === mode && (existing.status === 'starting' || existing.status === 'qr_ready' || existing.status === 'code_ready')) {
            return existing;
        }
        try { existing.socket?.end?.(undefined); } catch {}
        try { fs.rmSync(existing.sessionPath, { recursive: true, force: true }); } catch {}
        activeSessions.delete(number);
    }

    const sessionPath = path.join(SESSIONS_DIR, number);
    fs.rmSync(sessionPath, { recursive: true, force: true });
    fs.mkdirSync(sessionPath, { recursive: true });

    let state, saveCreds;
    try {
        const auth = await useMultiFileAuthState(sessionPath);
        state = auth.state;
        saveCreds = auth.saveCreds;
    } catch (err) {
        throw new Error('Auth init failed: ' + err.message);
    }

    const sessionState = {
        number,
        mode,
        socket: null,
        sessionPath,
        startedAt: Date.now(),
        connectedAt: null,
        qr: null,
        qrGeneratedAt: null,
        code: null,
        sessionId: null,
        status: 'starting',
        error: null,
    };

    const socket = makeWASocket({
        auth: state,
        logger,
        browser: Browsers.macOS('Safari'),
        markOnlineOnConnect: false,
        syncFullHistory: false,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 25000,
    });

    sessionState.socket = socket;
    activeSessions.set(number, sessionState);

    socket.ev.on('creds.update', async () => {
        try { await saveCreds(); } catch (err) {
            console.error(`[PAIR ${number}] saveCreds failed:`, err.message);
        }
    });

    let pairCodeRequested = false;

    socket.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reason = lastDisconnect?.error?.message || lastDisconnect?.error?.output?.payload?.message;

        if (qr) {
            try {
                const dataUrl = await QRCode.toDataURL(qr, {
                    errorCorrectionLevel: 'M',
                    margin: 1,
                    width: 320,
                    color: { dark: '#111827', light: '#ffffff' },
                });
                sessionState.qr = dataUrl;
                sessionState.qrGeneratedAt = Date.now();
                if (mode === 'qr' && sessionState.status === 'starting') {
                    sessionState.status = 'qr_ready';
                    console.log(`[PAIR ${number}] QR ready`);
                }
            } catch (err) {
                console.error(`[PAIR ${number}] QR gen failed:`, err.message);
            }

            if (mode === 'code' && !pairCodeRequested) {
                pairCodeRequested = true;
                await new Promise(r => setTimeout(r, 2000));
                try {
                    const code = await socket.requestPairingCode(number);
                    sessionState.code = code;
                    sessionState.status = 'code_ready';
                    console.log(`[PAIR ${number}] code ready`);
                } catch (err) {
                    sessionState.status = 'error';
                    sessionState.error = 'Could not generate pairing code. Try again.';
                    console.error(`[PAIR ${number}] code request failed:`, err.message);
                }
            }
        }

        if (connection === 'open') {
            console.log(`[PAIR ${number}] connection open`);
            const credsPath = path.join(sessionPath, 'creds.json');
            let creds = null;
            for (let i = 0; i < 30; i++) {
                await new Promise(r => setTimeout(r, 200));
                creds = readCredsFile(credsPath);
                if (creds) break;
            }

            if (creds) {
                const sid = buildSessionIdFromCreds(creds);
                if (sid) {
                    sessionState.sessionId = sid;
                    sessionState.status = 'connected';
                    sessionState.connectedAt = Date.now();
                    console.log(`[PAIR ${number}] session id ready`);

                    setTimeout(async () => {
                        try { await socket.logout(); } catch {}
                        try { socket.end?.(undefined); } catch {}
                        try { fs.rmSync(sessionPath, { recursive: true, force: true }); } catch {}
                        console.log(`[PAIR ${number}] cleanup after delivery`);
                    }, 4000);
                } else {
                    sessionState.status = 'error';
                    sessionState.error = 'Could not build session ID.';
                }
            } else {
                sessionState.status = 'error';
                sessionState.error = 'Timed out waiting for credentials.';
                console.error(`[PAIR ${number}] creds.json missing after open`);
            }
        }

        if (connection === 'close') {
            const clean = (msg) => { if (sessionState.status !== 'connected') { sessionState.status = 'error'; sessionState.error = msg; } };

            if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
                clean('Logged out. Try again with a fresh code.');
                activeSessions.delete(number);
                try { fs.rmSync(sessionPath, { recursive: true, force: true }); } catch {}
            } else if (statusCode === 408 || statusCode === 428 || statusCode === 515 || statusCode === 503) {
                // Reconnectable — Baileys handles it, but if we already got the code, keep it
                if (!sessionState.code && mode === 'code' && !pairCodeRequested) {
                    pairCodeRequested = true;
                    setTimeout(async () => {
                        try {
                            const code = await socket.requestPairingCode(number);
                            sessionState.code = code;
                            sessionState.status = 'code_ready';
                            console.log(`[PAIR ${number}] code ready after reconnect`);
                        } catch (err) {
                            console.error(`[PAIR ${number}] retry code failed:`, err.message);
                        }
                    }, 2000);
                }
            } else if (reason && String(reason).toLowerCase().includes('conflict')) {
                clean('This number is already linked to another device. Unlink it first in WhatsApp → Linked Devices, then try again.');
            } else if (reason && String(reason).toLowerCase().includes('unauthorized')) {
                clean('WhatsApp rejected the request. Unlink other devices and try a fresh code.');
            } else if (!sessionState.sessionId && !sessionState.code) {
                clean(reason || 'Connection closed before pairing completed.');
            }
        }
    });

    return sessionState;
}

app.post('/pair/start/:number', limiter, async (req, res) => {
    const number = String(req.params.number || '').replace(/[^0-9]/g, '');
    const mode = String(req.query.mode || 'code').toLowerCase();

    if (!number || number.length < 8) {
        return res.status(400).json({ success: false, message: 'Invalid number. Include country code.' });
    }
    if (!['code', 'qr'].includes(mode)) {
        return res.status(400).json({ success: false, message: 'Mode must be "code" or "qr".' });
    }

    try {
        const state = await startPairing(number, mode);
        return res.json({ success: true, number, mode, status: state.status });
    } catch (err) {
        console.error('[PAIR] start failed:', err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/pair/status/:number', async (req, res) => {
    const number = String(req.params.number || '').replace(/[^0-9]/g, '');
    if (!number) return res.status(400).json({ success: false, message: 'Missing number.' });

    const state = activeSessions.get(number);
    if (!state) return res.json({ success: true, status: 'unknown' });

    return res.json({
        success: true,
        status: state.status,
        code: state.code,
        qr: state.qr,
        sessionId: state.sessionId,
        error: state.error,
        mode: state.mode,
    });
});

app.post('/pair/cancel/:number', async (req, res) => {
    const number = String(req.params.number || '').replace(/[^0-9]/g, '');
    const state = activeSessions.get(number);
    if (state) {
        try { state.socket?.end?.(undefined); } catch {}
        try { fs.rmSync(state.sessionPath, { recursive: true, force: true }); } catch {}
        activeSessions.delete(number);
    }
    res.json({ success: true });
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'pair.html')));
app.get('/health', (req, res) => res.json({ status: 'ok', active: activeSessions.size, uptime: process.uptime() }));

app.listen(PORT, () => {
    console.log(`Pairing service on port ${PORT}`);
    console.log(`Prefix: ${SESSION_PREFIX}`);
});
