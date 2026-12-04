import fs from 'fs';
import path from 'path';

export function buildBravoSessionToken(sessionDir) {
  const credsPath = path.join(sessionDir, 'creds.json');
  if (!fs.existsSync(credsPath)) {
    throw new Error('creds.json not found in session directory');
  }

  const rawCreds = fs.readFileSync(credsPath, 'utf8');
  JSON.parse(rawCreds); // Ensure valid JSON before encoding

  const encoded = Buffer.from(rawCreds, 'utf8').toString('base64');
  return `BRAVO~${encoded}`;
}

export function cleanupDir(dirPath) {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
  }
}
