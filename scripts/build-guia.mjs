// Arma la guía del embajador y su PDF.
//   Fuente:  docs/guia-embajadores/guia.src.html
//   Salida:  public/guia-embajador.html (la muestra /panel/guia) y public/guia-embajador.pdf
// Uso: node scripts/build-guia.mjs   (necesita Google Chrome o Edge instalado para el PDF)
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const src = path.join(root, 'docs/guia-embajadores/guia.src.html');
const outHtml = path.join(root, 'public/guia-embajador.html');
const outPdf = path.join(root, 'public/guia-embajador.pdf');

const MIME = { '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg' };
const dataUri = (rel) => {
  const file = path.join(root, 'public', rel);
  return `data:${MIME[path.extname(file)]};base64,${fs.readFileSync(file).toString('base64')}`;
};

let html = fs.readFileSync(src, 'utf8')
  .replaceAll('{{LOGO_BLANCO}}', dataUri('brand/logo-blanco.svg'))
  .replaceAll('{{LOGO_VERDE}}', dataUri('brand/logo-horizontal.svg'))
  .replace(/\{\{IMG:([^}]+)\}\}/g, (_, rel) => dataUri(rel));
if (html.includes('{{')) throw new Error('Quedó un marcador sin reemplazar en la guía');
fs.writeFileSync(outHtml, html);
console.log(`HTML: ${path.relative(root, outHtml)} (${Math.round(html.length / 1024)} KB)`);

// ---- PDF con Chrome por DevTools (scale < 1 para que salga el diseño de escritorio en A4) ----
const browsers = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
];
const exe = browsers.find((b) => fs.existsSync(b));
if (!exe) { console.log('No encontré Chrome/Edge: se omite el PDF.'); process.exit(0); }

const port = 9300 + Math.floor(Math.random() * 500);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'guia-pdf-'));
const chrome = spawn(exe, ['--headless=new', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });

try {
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    await new Promise((r) => setTimeout(r, 200));
    target = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page')).catch(() => null);
  }
  if (!target) throw new Error('Chrome no respondió');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let id = 0;
  const waiting = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const n = ++id;
    waiting.set(n, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)));
    ws.send(JSON.stringify({ id: n, method, params }));
  });

  await send('Page.enable');
  await send('Page.navigate', { url: 'file:///' + outHtml.replaceAll('\\', '/') });
  await new Promise((r) => setTimeout(r, 2500)); // fuentes de Google y fotos
  await send('Runtime.evaluate', { expression: "document.querySelectorAll('details').forEach(d=>d.open=true); document.fonts.ready.then(()=>true)", awaitPromise: true });
  const { data } = await send('Page.printToPDF', {
    printBackground: true, preferCSSPageSize: true, scale: 0.6,
    marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0,
  });
  fs.writeFileSync(outPdf, Buffer.from(data, 'base64'));
  console.log(`PDF:  ${path.relative(root, outPdf)} (${Math.round(fs.statSync(outPdf).size / 1024)} KB)`);
  ws.close();
} finally {
  chrome.kill();
}
