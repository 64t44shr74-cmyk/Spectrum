// Spectrum Treasury - zero-dependency demo server.
// Serves the web app and persists all data to ./data/db.json (no database needed).
// Generated pain.001 files are also written to ./data/outbox/.
// Usage: node server.js   (then open http://localhost:3000)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const PUB = path.join(__dirname, 'public');
const DATA = path.join(__dirname, 'data');
const DB = path.join(DATA, 'db.json');
const OUTBOX = path.join(DATA, 'outbox');
fs.mkdirSync(OUTBOX, { recursive: true });

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.xml': 'application/xml' };

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req, limit = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('Payload too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
// Atomic write: write a temp file, keep one backup, then rename.
function writeAtomic(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak');
  fs.renameSync(tmp, file);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/state') {
      if (req.method === 'GET') {
        if (!fs.existsSync(DB)) return send(res, 200, 'null');
        return send(res, 200, fs.readFileSync(DB, 'utf8'));
      }
      if (req.method === 'PUT') {
        const body = await readBody(req);
        JSON.parse(body); // validate
        writeAtomic(DB, body);
        return send(res, 200, JSON.stringify({ ok: true, savedAt: new Date().toISOString(), file: 'data/db.json' }));
      }
      if (req.method === 'DELETE') {
        if (fs.existsSync(DB)) fs.unlinkSync(DB);
        return send(res, 200, JSON.stringify({ ok: true }));
      }
    }
    if (url.pathname === '/api/outbox' && req.method === 'POST') {
      const { name, xml } = JSON.parse(await readBody(req));
      const safe = String(name || 'pain001').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
      fs.writeFileSync(path.join(OUTBOX, safe.endsWith('.xml') ? safe : safe + '.xml'), String(xml));
      return send(res, 200, JSON.stringify({ ok: true, file: 'data/outbox/' + safe }));
    }
    if (url.pathname.startsWith('/api/')) return send(res, 404, JSON.stringify({ error: 'not found' }));

    // Static files
    let p = decodeURIComponent(url.pathname);
    if (p === '/') p = '/index.html';
    const file = path.normalize(path.join(PUB, p));
    if (!file.startsWith(PUB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'Not found', 'text/plain');
    let content = fs.readFileSync(file);
    const ext = path.extname(file);
    // index.html is written as a page fragment (so it can also be hosted as an artifact); give it a full document shell here.
    if (ext === '.html' && !content.toString('utf8', 0, 20).toLowerCase().startsWith('<!doctype')) {
      content = Buffer.from('<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"></head><body style="margin:0">\n' + content.toString('utf8') + '\n</body></html>');
    }
    send(res, 200, content, TYPES[ext] || 'application/octet-stream');
  } catch (e) {
    send(res, 500, JSON.stringify({ error: e.message }));
  }
});

server.listen(PORT, () => console.log(`Spectrum Treasury running on http://localhost:${PORT}  (data: ${DB})`));
