// Cloudflare Pages Function: GET /api/search?q=...
// Calls YouTube InnerTube API directly from Cloudflare Edge (Zero API key, Zero CORS issues)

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

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const q = (url.searchParams.get('q') || '').trim();

  if (!q) {
    return new Response(JSON.stringify({ items: [] }), {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  try {
    const ytRes = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8',
        Origin: 'https://www.youtube.com',
        Referer: 'https://www.youtube.com/',
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.20250101.00.00',
            hl: 'vi',
            gl: 'VN',
          },
        },
        query: q,
      }),
    });

    if (!ytRes.ok) {
      throw new Error(`YouTube HTTP ${ytRes.status}`);
    }

    const data = await ytRes.json();
    const items = extractVideosFromTree(data, 18);

    return new Response(JSON.stringify({ items }), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
      },
    });
  } catch (err) {
    return new Response(JSON.stringify({ items: [], error: String(err) }), {
      status: 502,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }
}
