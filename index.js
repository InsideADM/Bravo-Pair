import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import pairRouter from './pair.js';
import qrRouter from './qr.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

fs.mkdirSync(path.join(__dirname, 'temp_sessions'), { recursive: true });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.use('/code', pairRouter);
app.use('/qr', qrRouter);

app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok', service: 'bravopair' });
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'pair.html'));
});

app.listen(PORT, () => {
  console.log(`Bravo Pair server listening on port ${PORT}`);
});
