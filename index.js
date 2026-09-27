const express = require('express');
const path = require('path');
const rateLimit = require('express-rate-limit');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers } = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const zlib = require('zlib');

const logger = pino({ level: 'error' });
const PORT = process.env.PORT || 3000;
const SESSION_PREFIX = process.env.SESSION_PREFIX || 'BRAVO-SESSION;;;';

const app = express();
app.set('trust proxy', 1);
app.use(express.json());

const pairLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 5,
    message: { success: false, message: 'Too many pairing attempts. Try again in 10 minutes.' },
    standardHeaders: true,
    legacyHeaders: false,
});

const SESSIONS_DIR = path.join(process.cwd(), 'pair_sessions');
if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });

const active = new Map();

function compressCreds(credsJson) {
    const json = JSON.stringify(credsJson);
    const compressed = zlib.deflateSync(json);
    return compressed.toString('base64');
}

function buildSessionId(credsPath) {
    if (!fs.existsSync(credsPath)) return null;
    try {
        const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
        return `${SESSION_PREFIX}${compressCreds(creds)}`;
    } catch { return null; }
}

function safeRemove(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

async function cleanupStale() {
    const now = Date.now();
    const maxAge = 30 * 60 * 1000;
    try {
        const entries = fs.readdirSync(SESSIONS_DIR);
        for (const entry of entries) {
            const full = path.join(SESSIONS_DIR, entry);
            try {
                const stats = fs.statSync(full);
                if (stats.isDirectory() && (now - stats.mtimeMs) > maxAge) {
                    safeRemove(full);
                }
            } catch {}
        }
    } catch {}
}
setInterval(cleanupStale, 10 * 60 * 1000);
setTimeout(cleanupStale, 5000);

async function pairNumber(number, res) {
    const sessionPath = path.join(SESSIONS_DIR, number);
    safeRemove(sessionPath);
    fs.mkdirSync(sessionPath, { recursive: true });

    let state, saveCreds;
    try {
        const auth = await useMultiFileAuthState(sessionPath);
        state = auth.state;
        saveCreds = auth.saveCreds;
    } catch (err) {
        if (!res.headersSent) res.status(500).json({ success: false, message: 'Auth init failed' });
        return;
    }

    const socket = makeWASocket({
        auth: state,
        logger,
        browser: Browsers.macOS('Safari'),
        markOnlineOnConnect: false,
        syncFullHistory: false,
    });

    active.set(number, socket);

    socket.ev.on('creds.update', async () => { await saveCreds(); });

    let delivered = false;
    let codeSent = false;

    socket.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;

        if (connection === 'open') {
            const credsPath = path.join(sessionPath, 'creds.json');
            await new Promise(r => setTimeout(r, 2000));
            const sessionId = buildSessionId(credsPath);

            if (sessionId && !delivered) {
                delivered = true;
                console.log(`[PAIR] ${number} paired, SESSION_ID generated`);
                if (!res.headersSent) {
                    res.send({
                        success: true,
                        sessionId,
                        prefix: SESSION_PREFIX,
                        instructions: 'Copy SESSION_ID and paste into your bot env vars as SESSION_ID'
                    });
                }
                setTimeout(async () => {
                    try { await socket.logout(); } catch {}
                    try { socket.end(undefined); } catch {}
                    active.delete(number);
                    safeRemove(sessionPath);
                    console.log(`[PAIR] ${number} session cleaned up`);
                }, 3000);
            }
        } else if (connection === 'close') {
            const code = lastDisconnect?.error?.output?.statusCode;
            if (code === DisconnectReason.loggedOut || code === 401) {
                active.delete(number);
                safeRemove(sessionPath);
            }
        }
    });

    if (!state.creds.registered) {
        setTimeout(async () => {
            try {
                const code = await socket.requestPairingCode(number);
                codeSent = true;
                const formatted = code?.match(/.{1,4}/g)?.join('-') || code;
                console.log(`[PAIR] ${number} code issued`);
                if (!res.headersSent) {
                    res.send({
                        success: true,
                        code: formatted,
                        instructions: 'WhatsApp → Linked Devices → Link with phone number → enter this code'
                    });
                }
            } catch (err) {
                console.error(`[PAIR] ${number} failed:`, err.message);
                active.delete(number);
                safeRemove(sessionPath);
                if (!res.headersSent) {
                    res.status(500).json({ success: false, message: 'Pairing failed. Number may be invalid or already linked elsewhere.' });
                }
            }
        }, 3000);
    } else {
        const sessionId = buildSessionId(path.join(sessionPath, 'creds.json'));
        if (!res.headersSent) {
            res.send({ success: true, sessionId, message: 'Session already exists' });
        }
    }
}

app.get('/pair/:number', pairLimiter, async (req, res) => {
    const raw = String(req.params.number || '');
    const number = raw.replace(/[^0-9]/g, '');
    if (!number || number.length < 8) {
        return res.status(400).json({ success: false, message: 'Invalid phone number. Include country code, no + symbol.' });
    }
    if (active.has(number)) {
        return res.status(429).json({ success: false, message: 'This number is already being paired. Wait a moment.' });
    }
    try {
        await pairNumber(number, res);
    } catch (err) {
        if (!res.headersSent) res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/pair', pairLimiter, async (req, res) => {
    const number = req.query.code;
    if (!number) return res.sendFile(path.join(__dirname, 'public', 'pair.html'));
    const clean = String(number).replace(/[^0-9]/g, '');
    if (!clean || clean.length < 8) {
        return res.status(400).json({ success: false, message: 'Invalid phone number' });
    }
    if (active.has(clean)) {
        return res.status(429).json({ success: false, message: 'Number already pairing. Wait.' });
    }
    try {
        await pairNumber(clean, res);
    } catch (err) {
        if (!res.headersSent) res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'pair.html')));
app.get('/health', (req, res) => res.json({ status: 'ok', active: active.size, uptime: process.uptime() }));

app.listen(PORT, () => {
    console.log(`Pairing service on port ${PORT}`);
    console.log(`Prefix: ${SESSION_PREFIX}`);
});
