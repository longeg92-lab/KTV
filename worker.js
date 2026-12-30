function extractVideosFromTree(root, limit = 18) {
  const items = [];
  const seen = new Set();
  const stack = [root];

  while (stack.length > 0 && items.length < limit) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;

    if (node.videoRenderer && node.videoRenderer.videoId) {
      const vr = node.videoRenderer;
      const vid = vr.videoId;
      if (!seen.has(vid)) {
        seen.add(vid);
        const title =
          (vr.title && vr.title.runs && vr.title.runs.map((r) => r.text).join('')) ||
          (vr.title && vr.title.simpleText) ||
          'Karaoke YouTube';
        const owner = vr.ownerText || vr.longBylineText || {};
        const channel =
          (owner.runs && owner.runs[0] && owner.runs[0].text) || 'YouTube';
        const duration = (vr.lengthText && vr.lengthText.simpleText) || '';

        items.push({
          videoId: vid,
          title,
          channel: duration ? `${channel} • ${duration}` : channel,
          category: 'YouTube',
          tone: duration || 'YouTube',
        });
      }
      continue;
    }

    const values = Array.isArray(node) ? node : Object.values(node);
    for (let i = values.length - 1; i >= 0; i--) {
      if (values[i] && typeof values[i] === 'object') {
        stack.push(values[i]);
      }
    }
  }
  return items;
}


function extractJsonObjectAfter(text, marker) {
  const idx = text.indexOf(marker);
  if (idx === -1) return null;
  const start = text.indexOf('{', idx + marker.length);
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) { esc = false; }
      else if (ch === '\\') { esc = true; }
      else if (ch === '"') { inStr = false; }
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch (e) {
          return null;
        }
      }
    }
  }
  return null;
}

function extractVideosFromHtml(html, limit = 18) {
  const markers = ['var ytInitialData =', 'window["ytInitialData"] =', 'ytInitialData ='];
  for (const m of markers) {
    const parsed = extractJsonObjectAfter(html, m);
    if (parsed) {
      const items = extractVideosFromTree(parsed, limit);
      if (items.length > 0) return items;
    }
  }
  return [];
}

const NO_CACHE_JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

// ==================== DURABLE OBJECT: REAL-TIME KTV ROOM (WS + HTTP FALLBACK) ====================
export class KtvRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Map(); // ws -> { role: 'tv' | 'controller', id: string }
    this.httpClients = new Map(); // cid -> { role: 'tv' | 'controller', lastSeen: number }
    this.eventSeq = 0;
    this.events = []; // ring buffer of transient commands for HTTP polling clients
    this.roomState = {
      currentSong: null,
      queue: [],
      history: [],
      volume: 85,
      isMuted: false,
      isPlaying: false,
      currentTime: 0,
      duration: 0,
      scoringEnabled: true,
      updatedAt: Date.now(),
    };
  }

  pruneHttpClients() {
    const now = Date.now();
    for (const [cid, meta] of this.httpClients.entries()) {
      if (now - meta.lastSeen > 10000) {
        this.httpClients.delete(cid);
      }
    }
  }

  getPresence() {
    this.pruneHttpClients();
    let tvCount = 0;
    let controllerCount = 0;
    for (const meta of this.sessions.values()) {
      if (meta.role === 'tv') tvCount++;
      else controllerCount++;
    }
    for (const meta of this.httpClients.values()) {
      if (meta.role === 'tv') tvCount++;
      else controllerCount++;
    }
    return { tvOnline: tvCount > 0, tvCount, controllerCount };
  }

  pushEvent(payload, senderId = null) {
    this.eventSeq += 1;
    this.events.push({ seq: this.eventSeq, senderId, payload });
    if (this.events.length > 40) {
      this.events.splice(0, this.events.length - 40);
    }
  }

  broadcast(payload, excludeWs = null) {
    const raw = JSON.stringify(payload);
    for (const ws of this.sessions.keys()) {
      if (ws === excludeWs) continue;
      try {
        ws.send(raw);
      } catch (e) {
        this.sessions.delete(ws);
      }
    }
  }

  broadcastState(command = null) {
    const presence = this.getPresence();
    this.roomState.updatedAt = Date.now();
    this.broadcast({
      type: 'ROOM_STATE',
      command,
      state: this.roomState,
      presence,
      ts: Date.now(),
    });
  }

  handleAction(msg, senderWs = null, senderId = null) {
    if (!msg || !msg.type) return;
    const t = msg.type;

    if (t === 'PING') {
      if (senderWs) {
        try {
          senderWs.send(JSON.stringify({ type: 'PONG', presence: this.getPresence(), ts: Date.now() }));
        } catch (e) {}
      }
      return;
    }

    if (t === 'REQUEST_STATE') {
      if (senderWs) {
        try {
          senderWs.send(JSON.stringify({
            type: 'ROOM_STATE',
            state: this.roomState,
            presence: this.getPresence(),
            ts: Date.now(),
          }));
        } catch (e) {}
      }
      return;
    }

    if (t === 'ADD_QUEUE' && msg.song) {
      const song = Object.assign({}, msg.song, {
        uid: msg.song.uid || `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      });
      if (!this.roomState.currentSong) {
        this.roomState.currentSong = song;
        this.roomState.isPlaying = true;
        this.roomState.currentTime = 0;
        this.roomState.duration = 0;
        this.broadcastState('PLAY_NEW');
      } else {
        if (msg.prioritize) this.roomState.queue.unshift(song);
        else this.roomState.queue.push(song);
        this.broadcastState('QUEUE_UPDATED');
      }
      return;
    }

    if (t === 'PLAY_NOW' && msg.song) {
      if (this.roomState.currentSong) {
        this.roomState.history.unshift(Object.assign({}, this.roomState.currentSong, { playedAt: Date.now() }));
        if (this.roomState.history.length > 40) this.roomState.history.length = 40;
      }
      const song = Object.assign({}, msg.song, {
        uid: msg.song.uid || `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      });
      if (msg.removeQueueUid) {
        this.roomState.queue = this.roomState.queue.filter((s) => s.uid !== msg.removeQueueUid);
      }
      this.roomState.currentSong = song;
      this.roomState.isPlaying = true;
      this.roomState.currentTime = 0;
      this.roomState.duration = 0;
      this.broadcastState('PLAY_NEW');
      return;
    }

    if (t === 'PLAY_NEXT') {
      if (this.roomState.currentSong) {
        this.roomState.history.unshift(Object.assign({}, this.roomState.currentSong, { playedAt: Date.now() }));
        if (this.roomState.history.length > 40) this.roomState.history.length = 40;
      }
      if (this.roomState.queue.length > 0) {
        this.roomState.currentSong = this.roomState.queue.shift();
        this.roomState.isPlaying = true;
        this.roomState.currentTime = 0;
        this.roomState.duration = 0;
        this.broadcastState('PLAY_NEW');
      } else {
        this.roomState.currentSong = null;
        this.roomState.isPlaying = false;
        this.roomState.currentTime = 0;
        this.roomState.duration = 0;
        this.broadcastState('STOPPED');
      }
      return;
    }

    if (t === 'REMOVE_QUEUE' && msg.uid) {
      this.roomState.queue = this.roomState.queue.filter((s) => s.uid !== msg.uid);
      this.broadcastState('QUEUE_UPDATED');
      return;
    }

    if (t === 'PRIORITIZE_QUEUE' && msg.uid) {
      const idx = this.roomState.queue.findIndex((s) => s.uid === msg.uid);
      if (idx > 0) {
        const [item] = this.roomState.queue.splice(idx, 1);
        this.roomState.queue.unshift(item);
        this.broadcastState('QUEUE_UPDATED');
      }
      return;
    }

    if (t === 'SHUFFLE_QUEUE') {
      for (let i = this.roomState.queue.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [this.roomState.queue[i], this.roomState.queue[j]] = [this.roomState.queue[j], this.roomState.queue[i]];
      }
      this.broadcastState('QUEUE_UPDATED');
      return;
    }

    if (t === 'CLEAR_QUEUE') {
      this.roomState.queue = [];
      this.broadcastState('QUEUE_UPDATED');
      return;
    }

    if (t === 'CMD_PLAY_PAUSE') {
      this.roomState.isPlaying = !!msg.shouldPlay;
      const ev = { type: 'CMD_PLAY_PAUSE', shouldPlay: this.roomState.isPlaying, ts: Date.now() };
      this.pushEvent(ev, senderId);
      this.broadcast(ev, senderWs);
      this.broadcastState();
      return;
    }

    if (t === 'CMD_REPLAY') {
      this.roomState.currentTime = 0;
      this.roomState.isPlaying = true;
      const ev = { type: 'CMD_REPLAY', ts: Date.now() };
      this.pushEvent(ev, senderId);
      this.broadcast(ev, senderWs);
      return;
    }

    if (t === 'CMD_SEEK' && typeof msg.seconds === 'number') {
      this.roomState.currentTime = msg.seconds;
      const ev = { type: 'CMD_SEEK', seconds: msg.seconds, ts: Date.now() };
      this.pushEvent(ev, senderId);
      this.broadcast(ev, senderWs);
      return;
    }

    if (t === 'CMD_VOLUME') {
      if (typeof msg.volume === 'number') this.roomState.volume = msg.volume;
      if (typeof msg.isMuted === 'boolean') this.roomState.isMuted = msg.isMuted;
      const ev = {
        type: 'CMD_VOLUME',
        volume: this.roomState.volume,
        isMuted: this.roomState.isMuted,
        ts: Date.now(),
      };
      this.pushEvent(ev, senderId);
      this.broadcast(ev, senderWs);
      return;
    }

    if (t === 'SET_SCORING') {
      this.roomState.scoringEnabled = !!msg.enabled;
      this.broadcastState();
      return;
    }

    if (t === 'SHOW_SCORE' && msg.scoreData) {
      if (this.roomState.currentSong) {
        this.roomState.currentSong.score = msg.scoreData.score;
      }
      const ev = { type: 'SHOW_SCORE', scoreData: msg.scoreData, ts: Date.now() };
      this.pushEvent(ev, null);
      this.broadcast(ev);
      return;
    }

    if (t === 'HIDE_SCORE') {
      const ev = { type: 'HIDE_SCORE', ts: Date.now() };
      this.pushEvent(ev, null);
      this.broadcast(ev);
      return;
    }

    if (t === 'TV_PROGRESS') {
      this.roomState.currentTime = msg.currentTime || 0;
      this.roomState.duration = msg.duration || 0;
      this.roomState.isPlaying = !!msg.isPlaying;
      const ev = {
        type: 'TV_PROGRESS',
        currentTime: this.roomState.currentTime,
        duration: this.roomState.duration,
        isPlaying: this.roomState.isPlaying,
        presence: this.getPresence(),
        ts: Date.now(),
      };
      this.broadcast(ev, senderWs);
      return;
    }

    if (t === 'TV_ENDED') {
      const ev = {
        type: 'TV_ENDED',
        songUid: msg.songUid,
        ts: Date.now(),
      };
      this.pushEvent(ev, senderId);
      this.broadcast(ev, senderWs);
      return;
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const upgradeHeader = request.headers.get('Upgrade');

    // 1. WebSocket mode (instant sync)
    if (upgradeHeader && upgradeHeader.toLowerCase() === 'websocket') {
      const role = url.searchParams.get('role') === 'tv' ? 'tv' : 'controller';
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      server.accept();
      const meta = { role, id: `${role}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` };
      this.sessions.set(server, meta);

      try {
        server.send(JSON.stringify({
          type: 'ROOM_STATE',
          state: this.roomState,
          presence: this.getPresence(),
          ts: Date.now(),
        }));
      } catch (e) {}

      this.broadcast({ type: 'PRESENCE', presence: this.getPresence(), ts: Date.now() }, server);

      server.addEventListener('message', (event) => {
        try {
          const msg = JSON.parse(event.data);
          this.handleAction(msg, server, meta.id);
        } catch (e) {}
      });

      const cleanup = () => {
        this.sessions.delete(server);
        this.broadcast({ type: 'PRESENCE', presence: this.getPresence(), ts: Date.now() });
      };
      server.addEventListener('close', cleanup);
      server.addEventListener('error', cleanup);

      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. HTTP Polling fallback (for Smart TV browsers like Samsung Tizen that block wss://)
    if (url.pathname.endsWith('/poll')) {
      const role = url.searchParams.get('role') === 'tv' ? 'tv' : 'controller';
      const cid = (url.searchParams.get('cid') || '').slice(0, 64);
      const since = parseInt(url.searchParams.get('since') || '0', 10) || 0;
      const hadBefore = cid ? this.httpClients.has(cid) : false;
      if (cid) {
        this.httpClients.set(cid, { role, lastSeen: Date.now() });
      }
      const presence = this.getPresence();
      if (cid && !hadBefore) {
        this.broadcast({ type: 'PRESENCE', presence, ts: Date.now() });
      }
      const missed = since > 0
        ? this.events.filter((e) => e.seq > since && e.senderId !== cid).map((e) => e.payload)
        : [];
      return new Response(JSON.stringify({
        ok: true,
        state: this.roomState,
        presence,
        seq: this.eventSeq,
        events: missed,
        ts: Date.now(),
      }), { headers: NO_CACHE_JSON_HEADERS });
    }

    // 3. HTTP Action endpoint (used by clients in HTTP fallback mode)
    if (url.pathname.endsWith('/action') && request.method === 'POST') {
      const role = url.searchParams.get('role') === 'tv' ? 'tv' : 'controller';
      const cid = (url.searchParams.get('cid') || '').slice(0, 64);
      if (cid) {
        this.httpClients.set(cid, { role, lastSeen: Date.now() });
      }
      try {
        const msg = await request.json();
        this.handleAction(msg, null, cid || null);
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON' }), {
          status: 400,
          headers: NO_CACHE_JSON_HEADERS,
        });
      }
      return new Response(JSON.stringify({
        ok: true,
        state: this.roomState,
        presence: this.getPresence(),
        seq: this.eventSeq,
        ts: Date.now(),
      }), { headers: NO_CACHE_JSON_HEADERS });
    }

    return new Response(JSON.stringify({ ok: true, state: this.roomState, presence: this.getPresence() }), {
      headers: NO_CACHE_JSON_HEADERS,
    });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 0. Handle CORS preflight cleanly
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: NO_CACHE_JSON_HEADERS });
    }

    // 0B. Force HTTPS on page navigations (never 301-redirect /api/* so legacy HTTP tabs never hit HTTP 0)
    if (url.protocol === 'http:' && !url.pathname.startsWith('/api/')) {
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 301);
    }

    // 1. Live YouTube Search API (/api/search?q=...) with 4-layer fallback
    if (url.pathname === '/api/search') {
      const q = (url.searchParams.get('q') || '').trim();
      if (!q) {
        return new Response(JSON.stringify({ items: [] }), { headers: NO_CACHE_JSON_HEADERS });
      }
      const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';
      let items = [];
      const debug = [];

      // Layer 0: Official YouTube Data API v3 (if YOUTUBE_API_KEY env var is configured in Cloudflare)
      if (env.YOUTUBE_API_KEY) {
        try {
          const apiRes = await fetch(
            `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=18&q=${encodeURIComponent(q)}&key=${encodeURIComponent(env.YOUTUBE_API_KEY)}`
          );
          if (apiRes.ok) {
            const j = await apiRes.json();
            if (j && Array.isArray(j.items)) {
              items = j.items
                .filter((it) => it && it.id && it.id.videoId)
                .map((it) => ({
                  videoId: it.id.videoId,
                  title: (it.snippet && it.snippet.title) || 'Karaoke YouTube',
                  channel: (it.snippet && it.snippet.channelTitle) || 'YouTube',
                  category: 'YouTube',
                  tone: 'YouTube',
                }));
            }
            debug.push(`api_v3:${apiRes.status}:${items.length}`);
          } else {
            debug.push(`api_v3:${apiRes.status}`);
          }
        } catch (e) {
          debug.push(`api_v3:err`);
        }
      }

      // Layer 1A: YouTube InnerTube ANDROID client (most reliable on datacenter IPs)
      if (items.length === 0) {
        try {
          const ytRes = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': 'com.google.android.youtube/19.45.38 (Linux; U; Android 14) gzip',
              'Accept-Language': 'vi-VN,vi;q=0.9',
              'X-YouTube-Client-Name': '3',
              'X-YouTube-Client-Version': '19.45.38',
            },
            body: JSON.stringify({
              context: {
                client: {
                  clientName: 'ANDROID',
                  clientVersion: '19.45.38',
                  androidSdkVersion: 34,
                  hl: 'vi',
                  gl: 'VN',
                },
              },
              query: q,
            }),
          });
          if (ytRes.ok) {
            const data = await ytRes.json();
            items = extractVideosFromTree(data, 18);
          }
          debug.push(`innertube_android:${ytRes.status}:${items.length}`);
        } catch (e) {
          debug.push(`innertube_android:err`);
        }
      }

      // Layer 1B: YouTube InnerTube WEB client
      if (items.length === 0) {
        try {
          const ytRes = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': ua,
              'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8',
              'X-YouTube-Client-Name': '1',
              'X-YouTube-Client-Version': '2.20260401.01.00',
              Origin: 'https://www.youtube.com',
              Referer: 'https://www.youtube.com/',
            },
            body: JSON.stringify({
              context: {
                client: {
                  clientName: 'WEB',
                  clientVersion: '2.20260401.01.00',
                  hl: 'vi',
                  gl: 'VN',
                },
              },
              query: q,
            }),
          });
          if (ytRes.ok) {
            const data = await ytRes.json();
            items = extractVideosFromTree(data, 18);
          }
          debug.push(`innertube_web:${ytRes.status}:${items.length}`);
        } catch (e) {
          debug.push(`innertube_web:err`);
        }
      }

      // Layer 2: YouTube Search HTML with brace-balanced ytInitialData parser
      if (items.length === 0) {
        try {
          const htmlRes = await fetch(
            `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}&hl=vi&gl=VN`,
            {
              headers: {
                'User-Agent': ua,
                'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
                Cookie: 'CONSENT=YES+cb.20210328-17-p0.en+FX+417',
              },
            }
          );
          if (htmlRes.ok) {
            const html = await htmlRes.text();
            items = extractVideosFromHtml(html, 18);
          }
          debug.push(`yt_html:${htmlRes.status}:${items.length}`);
        } catch (e) {
          debug.push(`yt_html:err`);
        }
      }

      // Layer 3: Public Invidious / Piped race fallback
      if (items.length === 0) {
        const formatDur = (sec) => {
          if (!sec || sec <= 0) return '';
          const m = Math.floor(sec / 60);
          const s = Math.floor(sec % 60);
          return `${m}:${s < 10 ? '0' : ''}${s}`;
        };
        const endpoints = [
          { kind: 'invidious', url: `https://inv.nadeko.net/api/v1/search?q=${encodeURIComponent(q)}&type=video` },
          { kind: 'invidious', url: `https://yewtu.be/api/v1/search?q=${encodeURIComponent(q)}&type=video` },
          { kind: 'piped', url: `https://pipedapi.kavin.rocks/search?q=${encodeURIComponent(q)}&filter=videos` },
        ];
        try {
          items = await Promise.any(
            endpoints.map(async (ep) => {
              const r = await fetch(ep.url, { headers: { 'User-Agent': ua } });
              if (!r.ok) throw new Error(`HTTP ${r.status}`);
              const j = await r.json();
              const rawList = ep.kind === 'piped' ? (j && j.items ? j.items : []) : (Array.isArray(j) ? j : []);
              const mapped = [];
              for (const it of rawList) {
                if (mapped.length >= 18) break;
                const vid = ep.kind === 'piped'
                  ? ((it.url || '').match(/[?&]v=([A-Za-z0-9_-]{11})/) || [])[1]
                  : it.videoId;
                if (!vid) continue;
                const dur = formatDur(ep.kind === 'piped' ? it.duration : it.lengthSeconds);
                const ch = (ep.kind === 'piped' ? it.uploaderName : it.author) || 'YouTube';
                mapped.push({
                  videoId: vid,
                  title: it.title || 'Karaoke YouTube',
                  channel: dur ? `${ch} • ${dur}` : ch,
                  category: 'YouTube',
                  tone: dur || 'YouTube',
                });
              }
              if (mapped.length === 0) throw new Error('empty');
              return mapped;
            })
          );
          debug.push(`public_race:ok:${items.length}`);
        } catch (e) {
          debug.push(`public_race:err`);
        }
      }

      if (items.length > 0) {
        return new Response(JSON.stringify({ items, debug }), {
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
            'Access-Control-Allow-Origin': '*',
          },
        });
      }
      return new Response(JSON.stringify({ items: [], error: 'No results', debug }), {
        status: 502,
        headers: NO_CACHE_JSON_HEADERS,
      });
    }

    // 2. Real-time KTV Room WebSocket + HTTP Fallback (/api/room/:code/ws|poll|action|state)
    const roomMatch = url.pathname.match(/^\/api\/room\/([A-Za-z0-9_-]{3,16})\/(ws|state|poll|action)$/);
    if (roomMatch) {
      if (!env.KTV_ROOMS) {
        return new Response(JSON.stringify({ ok: false, error: 'NO_DO_BINDING' }), {
          status: 503,
          headers: NO_CACHE_JSON_HEADERS,
        });
      }
      const roomCode = roomMatch[1].toUpperCase();
      const id = env.KTV_ROOMS.idFromName(roomCode);
      const stub = env.KTV_ROOMS.get(id);
      return stub.fetch(request);
    }

    // 2B. Short URLs for easy TV remote & phone entry (/tv -> lightweight /tv.html, /1234 -> /?room=1234)
    if (/^\/tv\/?$/i.test(url.pathname)) {
      const tvReqUrl = new URL('/tv.html' + url.search, url.origin);
      const tvAsset = await env.ASSETS.fetch(new Request(tvReqUrl.toString(), request));
      if (tvAsset.status === 200) {
        const tvHeaders = new Headers(tvAsset.headers);
        tvHeaders.set('Referrer-Policy', 'origin');
        tvHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        return new Response(tvAsset.body, {
          status: tvAsset.status,
          statusText: tvAsset.statusText,
          headers: tvHeaders,
        });
      }
      const target = new URL('/', url.origin);
      target.searchParams.set('mode', 'tv');
      const room = url.searchParams.get('room');
      if (room) target.searchParams.set('room', room);
      return Response.redirect(target.toString(), 302);
    }
    const shortRoom = url.pathname.match(/^\/(\d{4})\/?$/);
    if (shortRoom) {
      return Response.redirect(`${url.origin}/?room=${shortRoom[1]}`, 302);
    }

    // 3. Serve static files from ./public with Referrer-Policy: origin (prevents YouTube Error 153)
    const assetRes = await env.ASSETS.fetch(request);
    const headers = new Headers(assetRes.headers);
    headers.set('Referrer-Policy', 'origin');
    const ctype = headers.get('Content-Type') || '';
    if (ctype.includes('text/html') || url.pathname === '/' || url.pathname.endsWith('.html')) {
      headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    }
    return new Response(assetRes.body, {
      status: assetRes.status,
      statusText: assetRes.statusText,
      headers,
    });
  },
};