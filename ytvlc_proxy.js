'use strict';

const http = require('http');
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const CHUNK_SIZE = 4 * 1024 * 1024;
const MAX_CHUNK_RETRIES = 4;
const REFRESH_COOLDOWN_MS = 5 * 1000;

process.on('uncaughtException', (err) => {
  if (err && (err.code === 'ECONNRESET' || err.code === 'EPIPE' || err.name === 'AbortError')) return;
  console.error('[PROXY ERROR]', err.message);
});

const VLC_CANDIDATES = [
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'VideoLAN', 'VLC', 'vlc.exe'),
  path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'VideoLAN', 'VLC', 'vlc.exe'),
];

const YTDLP_CANDIDATES = [
  path.join(__dirname, 'yt-dlp.exe'),
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'VideoLAN', 'VLC', 'yt-dlp.exe'),
  path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'VideoLAN', 'VLC', 'yt-dlp.exe'),
];

function findExe(candidates, fallback) {
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return fallback;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveStream(ytdlpPath, url, quiet = false) {
  if (!quiet) console.log('Loading...');
  const args = [
    '--js-runtimes', 'node',
    '--no-warnings',
    '-f', 'bv*[ext=mp4][protocol=https]+ba[ext=m4a][protocol=https]/bv*[protocol=https]+ba[protocol=https]/bv*+ba/b',
    '-J',
    url,
  ];
  const raw = execFileSync(ytdlpPath, args, {
    encoding: 'utf8',
    maxBuffer: 50 * 1024 * 1024,
  });
  const info = JSON.parse(raw);

  if (info.requested_formats && info.requested_formats.length >= 2) {
    return {
      title: info.title || 'YouTube Video',
      video: info.requested_formats[0],
      audio: info.requested_formats[1],
    };
  }
  return {
    title: info.title || 'YouTube Video',
    video: info,
    audio: null,
  };
}

function buildUpstreamHeaders(format, rangeHeader) {
  const headers = {};
  if (format.http_headers) {
    for (const [k, v] of Object.entries(format.http_headers)) {
      if (v != null && k.toLowerCase() !== 'host') {
        headers[k] = String(v);
      }
    }
  }
  if (rangeHeader) {
    headers['Range'] = rangeHeader;
  }
  return headers;
}

function parseRange(rangeHeader, totalSize) {
  if (!rangeHeader) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) return null;
  const start = m[1] ? parseInt(m[1], 10) : 0;
  let end = m[2] ? parseInt(m[2], 10) : (totalSize ? totalSize - 1 : null);
  if (Number.isNaN(start) || (end !== null && Number.isNaN(end))) return null;
  if (totalSize && end !== null && end >= totalSize) end = totalSize - 1;
  return { start, end };
}

async function getTotalSize(format) {
  if (format.filesize) return Number(format.filesize);
  try {
    const r = await fetch(format.url, {
      method: 'GET',
      headers: buildUpstreamHeaders(format, 'bytes=0-0'),
    });
    const cr = r.headers.get('content-range');
    if (r.body) { try { await r.body.cancel(); } catch (_) {} }
    if (cr) {
      const m = /\/(\d+)$/.exec(cr);
      if (m) return parseInt(m[1], 10);
    }
  } catch (_) {}
  return null;
}

async function main() {
  const targetUrl = (process.argv[2] || '').trim().replace(/^"|"$/g, '');
  if (!targetUrl) {
    console.error('Usage: node ytvlc_proxy.js <youtube-url>');
    process.exit(1);
  }

  const vlcPath = findExe(VLC_CANDIDATES, 'vlc');
  const ytdlpPath = findExe(YTDLP_CANDIDATES, 'yt-dlp');

  let stream;
  try {
    stream = resolveStream(ytdlpPath, targetUrl);
  } catch (err) {
    console.error('[ERROR] Failed to resolve stream:', err.message);
    process.exit(1);
  }

  let [videoSize, audioSize] = await Promise.all([
    getTotalSize(stream.video),
    stream.audio ? getTotalSize(stream.audio) : Promise.resolve(null),
  ]);

  let lastRefresh = 0;
  let refreshing = null;

  async function refreshUrls(reason) {
    if (Date.now() - lastRefresh < REFRESH_COOLDOWN_MS) return false;
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        console.log(`[REFRESH] ${reason} — refreshing URLs with yt-dlp...`);
        const updated = resolveStream(ytdlpPath, targetUrl, true);
        stream.video = updated.video;
        stream.audio = updated.audio;
        [videoSize, audioSize] = await Promise.all([
          getTotalSize(stream.video),
          stream.audio ? getTotalSize(stream.audio) : Promise.resolve(null),
        ]);
        lastRefresh = Date.now();
        console.log('[REFRESH] URLs refreshed successfully.');
        return true;
      } catch (err) {
        console.error('[REFRESH ERROR]', err.message);
        return false;
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  async function fetchChunkWithRetry(kind, start, end, signal) {
    let lastErr = null;
    for (let attempt = 1; attempt <= MAX_CHUNK_RETRIES; attempt++) {
      if (signal.aborted) {
        const e = new Error('Aborted');
        e.name = 'AbortError';
        throw e;
      }
      const format = kind === 'audio' ? stream.audio : stream.video;
      try {
        const upstream = await fetch(format.url, {
          method: 'GET',
          headers: buildUpstreamHeaders(format, `bytes=${start}-${end}`),
          signal,
        });
        if ((upstream.status === 200 || upstream.status === 206) && upstream.body) {
          return upstream;
        }
        const status = upstream.status;
        if (upstream.body) { try { await upstream.body.cancel(); } catch (_) {} }
        lastErr = new Error(`Upstream HTTP ${status} on /${kind} bytes=${start}-${end}`);
        console.warn(`[RETRY ${attempt}/${MAX_CHUNK_RETRIES}] ${lastErr.message}`);
        if (status === 403) {
          await refreshUrls(`Got HTTP 403 on /${kind}`);
        }
      } catch (err) {
        if (signal.aborted || err.name === 'AbortError') throw err;
        lastErr = err;
        console.warn(`[RETRY ${attempt}/${MAX_CHUNK_RETRIES}] /${kind} ${err.message}`);
      }
      if (attempt < MAX_CHUNK_RETRIES) {
        await sleep(200 * attempt);
      }
    }
    throw lastErr || new Error('Chunk fetch failed');
  }

  async function proxyStream(kind, req, res) {
    const format = kind === 'audio' ? stream.audio : stream.video;
    const totalSize = kind === 'audio' ? audioSize : videoSize;
    const controller = new AbortController();
    let aborted = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        aborted = true;
        controller.abort();
      }
    });
    res.on('error', () => {
      aborted = true;
      controller.abort();
    });

    try {
      const contentType = format.ext === 'webm'
        ? (format.acodec && format.acodec !== 'none' && format.vcodec === 'none' ? 'audio/webm' : 'video/webm')
        : format.ext === 'm4a'
          ? 'audio/mp4'
          : 'video/mp4';

      const parsed = parseRange(req.headers.range, totalSize);
      const hasKnownSize = typeof totalSize === 'number' && totalSize > 0;
      const reqStart = parsed ? parsed.start : 0;
      const reqEnd = parsed && parsed.end !== null ? parsed.end : (hasKnownSize ? totalSize - 1 : null);

      if (hasKnownSize && req.headers.range && (reqStart >= totalSize || (reqEnd !== null && reqStart > reqEnd))) {
        res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
        res.end();
        return;
      }

      if (req.method === 'HEAD' || !hasKnownSize || reqEnd === null) {
        const upstream = await fetch(format.url, {
          method: req.method === 'HEAD' ? 'HEAD' : 'GET',
          headers: buildUpstreamHeaders(format, req.headers.range),
          signal: controller.signal,
        });
        const outHeaders = { 'Accept-Ranges': 'bytes', 'Connection': 'keep-alive' };
        for (const h of ['content-type', 'content-length', 'content-range']) {
          const val = upstream.headers.get(h);
          if (val) outHeaders[h] = val;
        }
        res.writeHead(upstream.status, outHeaders);
        if (req.method === 'HEAD' || !upstream.body) {
          res.end();
          return;
        }
        const reader = upstream.body.getReader();
        while (!aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!res.write(value)) await new Promise((resolve) => res.once('drain', resolve));
        }
        if (!aborted && !res.writableEnded) res.end();
        return;
      }

      const totalLen = reqEnd - reqStart + 1;
      const status = req.headers.range ? 206 : 200;
      const outHeaders = {
        'Accept-Ranges': 'bytes',
        'Connection': 'keep-alive',
        'Content-Type': contentType,
        'Content-Length': String(totalLen),
      };
      if (status === 206) {
        outHeaders['Content-Range'] = `bytes ${reqStart}-${reqEnd}/${totalSize}`;
      }
      res.writeHead(status, outHeaders);

      let pos = reqStart;
      while (pos <= reqEnd && !aborted) {
        const chunkEnd = Math.min(pos + CHUNK_SIZE - 1, reqEnd);
        const upstream = await fetchChunkWithRetry(kind, pos, chunkEnd, controller.signal);
        const reader = upstream.body.getReader();
        let received = 0;

        while (!aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          received += value.byteLength;
          pos += value.byteLength;
          if (!res.write(value)) {
            await new Promise((resolve) => res.once('drain', resolve));
          }
        }

        if (!aborted && received === 0) {
          throw new Error(`Empty response on /${kind} bytes=${pos}-${chunkEnd}`);
        }
      }
      if (!aborted && !res.writableEnded) res.end();
    } catch (err) {
      if (aborted || err.name === 'AbortError' || err.code === 'ECONNRESET' || err.code === 'EPIPE') return;
      console.error(`[ERROR] /${kind}: ${err.message}`);
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
      }
      if (!res.writableEnded) {
        try { res.end(`Proxy error: ${err.message}`); } catch (_) {}
      }
    }
  }

  const vInfo = `${stream.video.format_id || '?'} (${stream.video.resolution || stream.video.height + 'p'})`;
  const aInfo = stream.audio ? `${stream.audio.format_id || '?'} (${stream.audio.acodec || 'audio'})` : 'combined';
  console.log(`Title : ${stream.title}`);
  console.log(`Video : ${vInfo}`);
  console.log(`Audio : ${aInfo}`);

  const server = http.createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    if (pathname === '/video') {
      proxyStream('video', req, res);
    } else if (pathname === '/audio' && stream.audio) {
      proxyStream('audio', req, res);
    } else {
      res.writeHead(404);
      res.end('Not found');
    }
  });

  server.keepAliveTimeout = 60000;
  server.headersTimeout = 65000;

  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    console.log(`Local chunked Range proxy listening on ${base}`);

    const vlcArgs = [
      `${base}/video`,
      '--network-caching=3500',
      `:meta-title=${stream.title}`,
    ];
    if (stream.audio) {
      vlcArgs.push(`--input-slave=${base}/audio`);
    }

    console.log('Launching VLC (keep this window open while watching)...');
    const vlc = spawn(vlcPath, vlcArgs, { stdio: 'ignore' });

    const shutdown = () => {
      try { server.close(); } catch (_) {}
      process.exit(0);
    };

    vlc.on('close', shutdown);
    vlc.on('error', (err) => {
      console.error('[ERROR] Failed to launch VLC:', err.message);
      shutdown();
    });
    process.on('SIGINT', () => {
      try { vlc.kill(); } catch (_) {}
      shutdown();
    });
  });
}

main();
