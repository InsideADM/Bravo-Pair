import express from 'express';
import path from 'path';
import fs from 'fs';
import pino from 'pino';
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  delay
} from '@whiskeysockets/baileys';
import { buildBravoSessionToken, cleanupDir } from './sessionExport.js';

const router = express.Router();
const logger = pino({ level: 'silent' });

router.get('/', async (req, res) => {
  const phoneNumber = String(req.query.number || '').replace(/[^0-9]/g, '');

  if (!phoneNumber || phoneNumber.length < 7) {
    return res.status(400).json({
      error: 'Provide a valid phone number with country code (digits only).'
    });
  }

  const sessionDir = path.resolve('./temp_sessions', `pair_${phoneNumber}_${Date.now()}`);
  fs.mkdirSync(sessionDir, { recursive: true });

  let codeSent = false;
  let finished = false;
  let sock;

  const finalizeAndClose = async () => {
    if (finished) return;
    finished = true;
    try {
      sock?.end?.();
    } catch {
    }
    await delay(500);
    cleanupDir(sessionDir);
  };

  try {
    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      auth: state,
      logger,
      browser: ['BravoPair', 'Chrome', '1.0.0']
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && !sock.authState.creds.registered && !codeSent) {
        codeSent = true;
        try {
          await delay(800);
          const pairingCode = await sock.requestPairingCode(phoneNumber);
          if (!res.headersSent) {
            res.json({ code: pairingCode });
          }
        } catch (err) {
          if (!res.headersSent) {
            res.status(500).json({ error: err.message || 'Failed to request pairing code' });
          }
          await finalizeAndClose();
        }
      }

      if (connection === 'open') {
        try {
          await delay(2500);
          const sessionToken = buildBravoSessionToken(sessionDir);
          const targetJid = sock.user?.id;

          if (targetJid) {
            await sock.sendMessage(targetJid, {
              text: `*BRAVO SESSION GENERATED*\n\nSet this as your \`SESSION_ID\`:\n\n${sessionToken}`
            });
          }
        } finally {
          await finalizeAndClose();
        }
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        if (statusCode === DisconnectReason.loggedOut || !finished) {
          if (!res.headersSent) {
            res.status(408).json({ error: 'Pairing session closed before completion.' });
          }
          await finalizeAndClose();
        }
      }
    });
    setTimeout(async () => {
      if (!finished) {
        if (!res.headersSent) {
          res.status(408).json({ error: 'Pairing timed out. Try again.' });
        }
        await finalizeAndClose();
      }
    }, 90_000);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: err.message || 'Pairing initialization error' });
    }
    await finalizeAndClose();
  }
});

export default router;
