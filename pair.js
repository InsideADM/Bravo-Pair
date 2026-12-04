import express from 'express';
import path from 'path';
import fs from 'fs';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  Browsers,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  delay
} from '@whiskeysockets/baileys';

const router = express.Router();
const logger = pino({ level: 'silent' });
const jobs = new Map();

let cachedVersion = [2, 3000, 1023223821];
fetchLatestBaileysVersion()
  .then(({ version }) => {
    cachedVersion = version;
  })
  .catch(() => {});

function cleanupDir(dirPath) {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {}
}

function buildSessionToken(sessionDir) {
  const credsPath = path.join(sessionDir, 'creds.json');
  const rawCreds = fs.readFileSync(credsPath, 'utf8');
  JSON.parse(rawCreds);
  return `BRAVO~${Buffer.from(rawCreds, 'utf8').toString('base64')}`;
}

async function stopJob(number) {
  const job = jobs.get(number);
  if (!job) return;
  job.cancelled = true;
  try {
    job.sock?.end?.();
  } catch {}
  await delay(200);
  cleanupDir(job.sessionDir);
  jobs.delete(number);
}

async function connectSocket(job) {
  if (job.cancelled) return;

  const { state, saveCreds } = await useMultiFileAuthState(job.sessionDir);

  const sock = makeWASocket({
    version: cachedVersion,
    auth: state,
    logger,
    browser: Browsers.macOS('Safari'),
    connectTimeoutMs: 30_000,
    defaultQueryTimeoutMs: 30_000,
    syncFullHistory: false
  });

  job.sock = sock;
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    if (job.cancelled) return;
    const { connection, lastDisconnect, qr } = update;

    if (qr && !sock.authState.creds.registered) {
      if (job.mode === 'code' && !job.codeRequested) {
        job.codeRequested = true;
        try {
          await delay(400);
          const rawCode = await sock.requestPairingCode(job.number);
          job.code = String(rawCode || '').trim();
          job.status = 'code_ready';
        } catch (err) {
          job.status = 'error';
          job.error = err.message || 'Failed to request pairing code';
          await stopJob(job.number);
        }
      } else if (job.mode === 'qr') {
        try {
          job.qr = await QRCode.toDataURL(qr);
          job.status = 'qr_ready';
        } catch (err) {
          job.status = 'error';
          job.error = err.message || 'Failed to generate QR code';
        }
      }
    }

    if (connection === 'open') {
      try {
        await delay(1000);
        const sessionId = buildSessionToken(job.sessionDir);
        job.sessionId = sessionId;
        job.status = 'connected';

        if (sock.user?.id) {
          sock.sendMessage(sock.user.id, {
            text: `*BRAVO SESSION GENERATED*\n\n\`${sessionId}\``
          }).catch(() => {});
        }
      } catch (err) {
        job.status = 'error';
        job.error = err.message || 'Failed to export session';
      } finally {
        await delay(1500);
        try {
          sock.end?.();
        } catch {}
        cleanupDir(job.sessionDir);
      }
    }

    if (connection === 'close' && job.status !== 'connected') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
        await connectSocket(job);
        return;
      }

      if (statusCode === DisconnectReason.loggedOut) {
        job.status = 'error';
        job.error = 'Session logged out. Try again.';
        await stopJob(job.number);
      } else if (!job.cancelled) {
        job.status = 'error';
        job.error = `Connection closed (${statusCode || 'unknown'}). Try again.`;
        await stopJob(job.number);
      }
    }
  });
}

router.post('/start/:number', async (req, res) => {
  const number = String(req.params.number || '').replace(/\D/g, '');
  const mode = req.query.mode === 'qr' ? 'qr' : 'code';

  if (!number || number.length < 8) {
    return res.status(400).json({ success: false, message: 'Invalid phone number' });
  }

  await stopJob(number);

  const sessionDir = path.resolve('./temp_sessions', `job_${number}_${Date.now()}`);
  fs.mkdirSync(sessionDir, { recursive: true });

  const job = {
    number,
    mode,
    sessionDir,
    status: 'starting',
    code: null,
    qr: null,
    sessionId: null,
    error: null,
    codeRequested: false,
    cancelled: false,
    sock: null
  };

  jobs.set(number, job);
  res.json({ success: true });

  connectSocket(job).catch(async (err) => {
    job.status = 'error';
    job.error = err.message || 'Failed to start pairing';
    await stopJob(number);
  });

  setTimeout(async () => {
    const current = jobs.get(number);
    if (current && current.status !== 'connected' && current.status !== 'error') {
      current.status = 'error';
      current.error = 'Pairing timed out. Try again.';
      await stopJob(number);
    }
  }, 120_000);
});

router.get('/status/:number', (req, res) => {
  const number = String(req.params.number || '').replace(/\D/g, '');
  const job = jobs.get(number);

  if (!job) {
    return res.json({ success: true, status: 'idle' });
  }

  return res.json({
    success: true,
    status: job.status,
    code: job.code,
    qr: job.qr,
    sessionId: job.sessionId,
    error: job.error
  });
});

router.post('/cancel/:number', async (req, res) => {
  const number = String(req.params.number || '').replace(/\D/g, '');
  await stopJob(number);
  res.json({ success: true });
});

export default router;
