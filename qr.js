import express from 'express';
import path from 'path';
import fs from 'fs';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  delay
} from '@whiskeysockets/baileys';
import { buildBravoSessionToken, cleanupDir } from './sessionExport.js';

const router = express.Router();
const logger = pino({ level: 'silent' });

router.get('/', async (_req, res) => {
  const sessionDir = path.resolve('./temp_sessions', `qr_${Date.now()}`);
  fs.mkdirSync(sessionDir, { recursive: true });

  let qrSent = false;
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

      if (qr && !qrSent) {
        qrSent = true;
        try {
          const dataUrl = await QRCode.toDataURL(qr);
          if (!res.headersSent) {
            res.json({ qr: dataUrl });
          }
        } catch (err) {
          if (!res.headersSent) {
            res.status(500).json({ error: err.message || 'Failed to render QR code' });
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
            res.status(408).json({ error: 'QR session closed before scan.' });
          }
          await finalizeAndClose();
        }
      }
    });

    setTimeout(async () => {
      if (!finished) {
        if (!res.headersSent) {
          res.status(408).json({ error: 'QR session timed out.' });
        }
        await finalizeAndClose();
      }
    }, 90_000);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: err.message || 'QR initialization error' });
    }
    await finalizeAndClose();
  }
});

export default router;
