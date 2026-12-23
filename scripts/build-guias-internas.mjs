// PDF de las guías internas del equipo: docs/guias-internas/*.html -> *.pdf (no se publican en la web).
// Uso: node scripts/build-guias-internas.mjs   (necesita Google Chrome o Edge)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const dir = path.resolve(import.meta.dirname, '../docs/guias-internas');
const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome'].find((b) => fs.existsSync(b));
if (!exe) throw new Error('No encontré Chrome ni Edge.');
await Promise.all(fs.readdirSync(dir).filter((f) => f.endsWith('.html')).map(async (f) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'guia-int-'));
  const out = path.join(dir, f.replace('.html', '.pdf'));
  await promisify(execFile)(exe, ['--headless=new', '--disable-gpu', '--no-pdf-header-footer', '--virtual-time-budget=8000',
    `--user-data-dir=${profile}`, `--print-to-pdf=${out}`, pathToFileURL(path.join(dir, f)).href], { timeout: 45_000 });
  console.log(`${path.basename(out)} (${Math.round(fs.statSync(out).size / 1024)} KB)`);
}));
