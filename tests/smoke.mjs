// Browser smoke test: serves the built game, opens it in headless Chrome, checks that the wasm engine (not the JS
// fallback) loaded, that a few seconds of play run, and that there are no page errors or CSP violations.
// usage: CHROME=/path/to/chrome node tests/smoke.mjs   (needs: npm install)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
const server = http.createServer((req, res) => {
  const p = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  const file = p.endsWith('/') ? p + 'index.html' : p;
  if (!file.startsWith(root) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}).listen(0);
const port = server.address().port;
const browser = await puppeteer.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const errors = [];
try {
  const page = await browser.newPage();
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(`http://localhost:${port}/`, { waitUntil: 'load' });
  await new Promise(r => setTimeout(r, 1500));
  const state = await page.evaluate(() => ({ engine: !!(window.SliverGame && SliverGame._debug), stub: !!window.SLIVER_STUB }));
  if (!state.engine || state.stub) throw new Error('wasm engine did not load: ' + JSON.stringify(state));
  await page.evaluate(() => SliverGame._debug.advance(5));
  if (errors.length) throw new Error('page errors:\n' + errors.join('\n'));
  console.log('ok - game loads with the wasm engine, runs, no errors or CSP violations');
} finally {
  await browser.close();
  server.close();
}
