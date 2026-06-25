/**
 * AniWatch Proxy Server
 * ─────────────────────
 * This is the "ani-cli backend" for the browser.
 * ani-cli uses curl with custom headers (Referer, User-Agent) piped into mpv.
 * Browsers can't set Referer on <video> requests — so this server does it.
 *
 * What it does:
 *  1. /api/search?q=...        → searches AllAnime's GraphQL API (same as ani-cli)
 *  2. /api/episodes?id=...     → fetches episode list for an anime
 *  3. /api/stream?id=...&ep=...→ resolves the actual HLS/MP4 stream URL
 *  4. /proxy?url=...           → proxies the m3u8/ts segments with correct Referer header
 *
 * Usage:
 *   npm install
 *   node server.js
 *   Open http://localhost:3000 in your browser
 */

const http  = require('http');
const https = require('https');
const url   = require('url');
const path  = require('path');
const fs    = require('fs');

const PORT = process.env.PORT || 3000;

// ── AllAnime API constants (from ani-cli source) ──────────────────────────────
const ALLANIME_API  = 'https://api.allanime.day';
const ALLANIME_REFR = 'https://allanime.to';
const USER_AGENT    = 'Mozilla/5.0 (X11; Linux x86_64; rv:109.0) Gecko/20100101 Firefox/121.0';

// GraphQL queries (identical to ani-cli)
const SEARCH_GQL = `
query(
  $search: SearchInput
  $limit: Int
  $page: Int
  $translationType: VaildTranslationTypeEnumType
  $countryOrigin: VaildCountryOriginEnumType
) {
  shows(
    search: $search
    limit: $limit
    page: $page
    translationType: $translationType
    countryOrigin: $countryOrigin
  ) {
    edges {
      _id
      name
      englishName
      nativeName
      thumbnail
      description
      type
      season { quarter year }
      score
      availableEpisodes { sub dub raw }
      episodeCount
    }
  }
}`;

const EPISODES_GQL = `
query($showId: String!) {
  show(_id: $showId) {
    _id
    availableEpisodesDetail
  }
}`;

const EPISODE_EMBED_GQL = `
query(
  $showId: String!
  $translationType: VaildTranslationTypeEnumType!
  $episodeString: String!
) {
  episode(
    showId: $showId
    translationType: $translationType
    episodeString: $episodeString
  ) {
    episodeString
    sourceUrls
  }
}`;

// ── HTTP helper ───────────────────────────────────────────────────────────────
function fetchJSON(targetUrl, opts = {}) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(targetUrl);
    const lib = parsedUrl.protocol === 'https:' ? https : http;
    const reqOpts = {
      hostname: parsedUrl.hostname,
      path:     parsedUrl.pathname + parsedUrl.search,
      method:   opts.method || 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        'Referer':    ALLANIME_REFR,
        'Accept':     'application/json, */*',
        ...(opts.headers || {})
      }
    };

    const req = lib.request(reqOpts, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(data) }); }
        catch(e) { resolve({ status: res.statusCode, data: null, raw: data }); }
      });
    });

    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

// ── AllAnime search ───────────────────────────────────────────────────────────
async function searchAnime(query, translationType = 'sub') {
  const variables = {
    search: { query, allowAdult: false, allowUnknown: false },
    limit: 26, page: 1,
    translationType,
    countryOrigin: 'ALL'
  };

  const body = JSON.stringify({ variables, query: SEARCH_GQL });
  const { data } = await fetchJSON(`${ALLANIME_API}/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body
  });

  return (data?.data?.shows?.edges || []).map(show => ({
    id:          show._id,
    title:       show.englishName || show.name,
    nativeTitle: show.nativeName,
    thumbnail:   show.thumbnail ? `https://wp.youtube-anime.com/aln.youtube-anime.com/${show.thumbnail}` : null,
    description: show.description,
    type:        show.type,
    score:       show.score,
    season:      show.season,
    episodes:    show.availableEpisodes,
    episodeCount: show.episodeCount
  }));
}

// ── Episode list ──────────────────────────────────────────────────────────────
async function getEpisodes(showId) {
  const body = JSON.stringify({
    variables: { showId },
    query: EPISODES_GQL
  });

  const { data } = await fetchJSON(`${ALLANIME_API}/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body
  });

  const detail = data?.data?.show?.availableEpisodesDetail || {};
  return {
    sub: detail.sub || [],
    dub: detail.dub || [],
    raw: detail.raw || []
  };
}

// ── Episode stream sources ────────────────────────────────────────────────────
async function getStreamSources(showId, episodeString, translationType = 'sub') {
  const body = JSON.stringify({
    variables: { showId, translationType, episodeString },
    query: EPISODE_EMBED_GQL
  });

  const { data } = await fetchJSON(`${ALLANIME_API}/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body
  });

  const sourceUrls = data?.data?.episode?.sourceUrls || [];
  return sourceUrls.map(s => ({
    sourceName: s.sourceName,
    // Decode the "--" obfuscated URL (XOR decoding ani-cli does)
    sourceUrl:  decodeSourceUrl(s.sourceUrl || '')
  })).filter(s => s.sourceUrl);
}

// ani-cli decodes the "--" prefix URLs with a simple character rotation
function decodeSourceUrl(raw) {
  if (!raw.startsWith('--')) return raw;
  const encoded = raw.slice(2);
  // AllAnime uses a simple XOR-style rotation on the URL
  // (matching ani-cli's openssl aes-256-ctr decode + base64)
  // For the /Luf-mp4 (gogoanime) and /clock providers, URL is base64-like
  try {
    // Simple base64 decode attempt first
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    if (decoded.startsWith('/') || decoded.startsWith('http')) return decoded;
  } catch {}
  return encoded;
}

// ── Resolve actual video URL from provider URL ────────────────────────────────
async function resolveProviderUrl(providerPath, sourceName) {
  // Convert relative paths to full AllAnime CDN URLs
  if (providerPath.startsWith('/')) {
    // GogoAnime / AllAnime CDN paths
    const fullUrl = `https://allanimenews.com${providerPath}`;
    try {
      const { data, raw } = await fetchJSON(fullUrl, {
        headers: { 'Referer': 'https://allanime.to' }
      });

      if (data?.links) {
        return data.links.map(l => ({
          url:     l.link,
          quality: l.resolutionStr || 'auto',
          type:    l.link?.includes('.m3u8') ? 'hls' : 'mp4'
        }));
      }

      // Try extracting from raw response
      const m3u8Match = raw?.match(/"hls"[^"]*"url":"([^"]+)"/);
      if (m3u8Match) return [{ url: m3u8Match[1], quality: 'auto', type: 'hls' }];

      const mp4Matches = [...(raw || '').matchAll(/"link":"([^"]+\.mp4[^"]*)"/g)];
      if (mp4Matches.length) {
        return mp4Matches.map(m => ({ url: m[1], quality: 'auto', type: 'mp4' }));
      }
    } catch(e) {
      console.error('Provider resolve error:', e.message);
    }
  }
  return [];
}

// ── HLS/M3U8 proxy (the critical piece browsers can't do themselves) ──────────
function proxyRequest(targetUrl, referer, res) {
  const parsedUrl = new URL(targetUrl);
  const lib = parsedUrl.protocol === 'https:' ? https : http;

  const reqOpts = {
    hostname: parsedUrl.hostname,
    path:     parsedUrl.pathname + parsedUrl.search,
    method:   'GET',
    headers:  {
      'User-Agent': USER_AGENT,
      'Referer':    referer || ALLANIME_REFR,
      'Origin':     referer || ALLANIME_REFR,
      'Accept':     '*/*'
    }
  };

  const proxyReq = lib.request(reqOpts, (proxyRes) => {
    const contentType = proxyRes.headers['content-type'] || '';
    const isM3U8 = targetUrl.includes('.m3u8') || contentType.includes('mpegurl');

    // CORS headers so browser can fetch this
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');

    if (isM3U8) {
      // Rewrite M3U8 playlist so segment URLs also go through our proxy
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      let body = '';
      proxyRes.on('data', chunk => body += chunk);
      proxyRes.on('end', () => {
        const baseUrl   = targetUrl.substring(0, targetUrl.lastIndexOf('/') + 1);
        const rewritten = body.split('\n').map(line => {
          line = line.trim();
          if (!line || line.startsWith('#')) return line;
          // Make relative URLs absolute, then route through proxy
          const absUrl = line.startsWith('http') ? line : baseUrl + line;
          return `/proxy?url=${encodeURIComponent(absUrl)}&ref=${encodeURIComponent(reqOpts.headers['Referer'])}`;
        }).join('\n');
        res.end(rewritten);
      });
    } else {
      // Pass through binary (TS segments, MP4)
      res.setHeader('Content-Type', contentType || 'application/octet-stream');
      if (proxyRes.headers['content-length'])
        res.setHeader('Content-Length', proxyRes.headers['content-length']);
      proxyRes.pipe(res);
    }
  });

  proxyReq.on('error', (e) => {
    console.error('Proxy error:', e.message);
    res.writeHead(502);
    res.end('Proxy error: ' + e.message);
  });
  proxyReq.end();
}

// ── HTTP server ───────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const parsed   = url.parse(req.url, true);
  const pathname = parsed.pathname;
  const query    = parsed.query;

  // CORS preflight
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const json = (data, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };

  try {
    // ── Serve index.html ──
    if (pathname === '/' || pathname === '/index.html') {
      const htmlPath = path.join(__dirname, 'index.html');
      if (fs.existsSync(htmlPath)) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        fs.createReadStream(htmlPath).pipe(res);
      } else {
        res.writeHead(404); res.end('index.html not found');
      }
      return;
    }

    // ── API: search ──
    if (pathname === '/api/search') {
      const q    = query.q || '';
      const type = query.type || 'sub';
      if (!q) { json({ error: 'Missing ?q=' }, 400); return; }
      const results = await searchAnime(q, type);
      json({ results });
      return;
    }

    // ── API: episodes ──
    if (pathname === '/api/episodes') {
      const id = query.id;
      if (!id) { json({ error: 'Missing ?id=' }, 400); return; }
      const episodes = await getEpisodes(id);
      json(episodes);
      return;
    }

    // ── API: stream sources ──
    if (pathname === '/api/stream') {
      const { id, ep, type = 'sub' } = query;
      if (!id || !ep) { json({ error: 'Missing ?id= or ?ep=' }, 400); return; }

      const sources = await getStreamSources(id, ep, type);
      const resolved = [];

      for (const src of sources) {
        if (!src.sourceUrl) continue;
        const links = await resolveProviderUrl(src.sourceUrl, src.sourceName);
        for (const link of links) {
          resolved.push({
            ...link,
            provider: src.sourceName,
            // Route through our proxy so browser can play it
            proxyUrl: `/proxy?url=${encodeURIComponent(link.url)}&ref=${encodeURIComponent(ALLANIME_REFR)}`
          });
        }
      }

      // Deduplicate + sort (prefer HLS, then 1080p)
      const unique = [...new Map(resolved.map(r => [r.url, r])).values()];
      const sorted = unique.sort((a, b) => {
        const qualityScore = q => q.includes('1080') ? 0 : q.includes('720') ? 1 : q.includes('480') ? 2 : 3;
        const typeScore    = t => t === 'hls' ? 0 : 1;
        return (typeScore(a.type) - typeScore(b.type)) || (qualityScore(a.quality) - qualityScore(b.quality));
      });

      json({ sources: sorted, episode: ep, type });
      return;
    }

    // ── Proxy: pass stream through with Referer header ──
    if (pathname === '/proxy') {
      const targetUrl = query.url;
      const referer   = query.ref || ALLANIME_REFR;
      if (!targetUrl) { res.writeHead(400); res.end('Missing ?url='); return; }
      proxyRequest(decodeURIComponent(targetUrl), decodeURIComponent(referer), res);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));

  } catch(e) {
    console.error('Server error:', e);
    json({ error: e.message }, 500);
  }
});

server.listen(PORT, () => {
  console.log(`\n⛩  AniWatch server running at http://localhost:${PORT}`);
  console.log(`   Open http://localhost:${PORT} in your browser\n`);
  console.log('   API endpoints:');
  console.log(`     http://localhost:${PORT}/api/search?q=naruto`);
  console.log(`     http://localhost:${PORT}/api/episodes?id=SHOW_ID`);
  console.log(`     http://localhost:${PORT}/api/stream?id=SHOW_ID&ep=1&type=sub`);
});
