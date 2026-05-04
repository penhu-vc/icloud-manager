const express = require('express');
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const THUMB_DIR = '/data/thumbs';
fs.mkdirSync(THUMB_DIR, { recursive: true });

function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const proto = url.startsWith('https') ? https : http;
    const file = fs.createWriteStream(dest);
    proto.get(url, res => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        file.close();
        return downloadFile(res.headers.location, dest).then(resolve).catch(reject);
      }
      res.pipe(file);
      file.on('finish', () => { file.close(); resolve(); });
    }).on('error', e => { fs.unlink(dest, () => {}); reject(e); });
  });
}

const app = express();
const DATA_FILE = '/data/albums.json';
const PORT = 3100;

app.use((req, res, next) => {
  const origin = req.headers.origin || '';
  if (origin.includes('localhost') || origin.includes('127.0.0.1')) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json());
app.use((req, res, next) => {
  if (req.path.endsWith('.html') || req.path === '/') {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
  }
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

// ── Data helpers ──────────────────────────────────────────────
function loadAlbums() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch { return []; }
}
function saveAlbums(albums) {
  fs.mkdirSync('/data', { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(albums, null, 2));
}
function uid() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

// ── Albums CRUD ───────────────────────────────────────────────
app.get('/api/albums', (req, res) => {
  res.json(loadAlbums());
});

app.post('/api/albums', (req, res) => {
  const albums = loadAlbums();
  const album = { id: uid(), createdAt: Date.now(), ...req.body };
  albums.unshift(album);
  saveAlbums(albums);
  res.json(album);
});

app.put('/api/albums/:id', (req, res) => {
  const albums = loadAlbums();
  const idx = albums.findIndex(a => a.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  albums[idx] = { ...albums[idx], ...req.body };
  saveAlbums(albums);
  res.json(albums[idx]);
});

app.delete('/api/albums/:id', (req, res) => {
  const albums = loadAlbums().filter(a => a.id !== req.params.id);
  saveAlbums(albums);
  // 刪除縮圖
  const thumbPath = path.join(THUMB_DIR, `${req.params.id}.jpg`);
  if (fs.existsSync(thumbPath)) fs.unlinkSync(thumbPath);
  res.json({ ok: true });
});

// ── Thumbnail ─────────────────────────────────────────────────
app.get('/api/thumb/:id', (req, res) => {
  const p = path.join(THUMB_DIR, `${req.params.id}.jpg`);
  if (fs.existsSync(p)) {
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(p);
  } else {
    res.status(404).end();
  }
});

// ── Scrape iCloud link ────────────────────────────────────────
app.post('/api/scrape', async (req, res) => {
  const { url, albumId } = req.body;
  if (!url || !url.includes('icloud.com')) {
    return res.status(400).json({ ok: false, error: 'invalid url' });
  }

  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      locale: 'zh-TW'
    });

    // 攔截縮圖 URL
    let thumbUrl = null;
    context.on('response', async (response) => {
      if (thumbUrl) return;
      const u = response.url();
      const ct = response.headers()['content-type'] || '';
      if (u.includes('icloud-content.com') && (ct.includes('image') || u.match(/\.(jpg|jpeg|png|webp)/i))) {
        thumbUrl = u;
      }
    });

    const page = await context.newPage();

    // share.icloud.com redirects to www.icloud.com/photos/#...
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(6000);

    // The photos app loads inside an iframe (photos3 app)
    const frames = page.frames();
    const icloudFrame = frames.find(f => f.url().includes('photos3'));

    let info = { ok: true };

    if (icloudFrame) {
      try {
        await icloudFrame.waitForLoadState('networkidle', { timeout: 10000 });
      } catch (_) {}

      const text = await icloudFrame.evaluate(() => document.body?.innerText || '');

      const byMatch = text.match(/由\s*(.+?)\s*共享/);
      const countMatch = text.match(/(\d+)\s*個項目/);
      const expiryMatch = text.match(/到期日[：:]\s*(.+)/);
      const dateMatch = text.match(/(\d+月\d+日)/);
      const videoMatch = text.match(/(\d+)\s*部影片/);
      const photoMatch = text.match(/(\d+)\s*張照片/);

      if (byMatch) info.sharedBy = byMatch[1].trim();
      if (countMatch) info.itemCount = parseInt(countMatch[1]);
      if (expiryMatch) info.expiryDate = expiryMatch[1].trim();
      if (dateMatch) info.mediaDate = dateMatch[1];

      const parts = [];
      if (videoMatch) parts.push(`${videoMatch[1]} 部影片`);
      if (photoMatch) parts.push(`${photoMatch[1]} 張照片`);
      if (parts.length) info.mediaType = parts.join('、');

      info.rawText = text.slice(0, 300);
    } else {
      info.warning = 'iframe not found, page may not have loaded';
    }

    // 下載縮圖
    if (thumbUrl && albumId) {
      try {
        const dest = path.join(THUMB_DIR, `${albumId}.jpg`);
        await downloadFile(thumbUrl, dest);
        info.hasThumb = true;
      } catch (e) {
        info.thumbError = e.message;
      }
    } else if (thumbUrl) {
      info.thumbUrl = thumbUrl; // 新增時還沒有 id，回傳 URL 讓前端用
    }

    await browser.close();
    res.json(info);
  } catch (e) {
    if (browser) await browser.close().catch(() => {});
    res.json({ ok: false, error: e.message });
  }
});

app.listen(PORT, () => console.log(`iCloud Manager on port ${PORT}`));
