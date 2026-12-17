// Cloudflare Pages answers every request for a static file with the whole file (200), even when
// the browser asks for a byte range. Safari on iPhone and Mac will not play a video without
// 206 range answers, and seeking needs them everywhere. So video requests that carry a Range
// header come through here (see _routes.json); everything else is served as the static site.
//
// The first request for a video in a data centre is answered straight from the static file
// (only the asked bytes), while the whole file is put in that data centre's cache in the
// background; later requests are cut out of the cache, which answers 206 by itself.

// Byte size of every .mp4, keyed by path. Inside a worker the static files carry no
// Content-Length, so deploy.sh writes the sizes here when it builds the site; without them
// the first request waits until the whole file is in the cache.
const SIZES = {};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const range = request.headers.get('Range');
    if (request.method !== 'GET' || !range || !url.pathname.endsWith('.mp4')) return env.ASSETS.fetch(request);

    const plain = new Request(url.origin + url.pathname);
    // The ETag changes when a deployment changes the file, so a new file never hits an old cache entry.
    const head = await env.ASSETS.fetch(new Request(plain.url, { method: 'HEAD' }));
    if (head.status !== 200) return env.ASSETS.fetch(request);
    const key = new Request(plain.url + '?v=' + encodeURIComponent((head.headers.get('ETag') || '').replace(/\W/g, '')));
    const ranged = () => new Request(key.url, { headers: { Range: range } });

    const cache = caches.default;
    let res = await cache.match(ranged());
    // While the background fill is still writing, the cache can answer with an error: ignore it.
    if (res && res.status !== 206 && res.status !== 200) res = null;
    if (!res) {
      const total = SIZES[url.pathname];
      if (total) {
        const full = await env.ASSETS.fetch(plain);
        if (full.status !== 200) return full;
        ctx.waitUntil(fill(env, plain, key, cache));
        return slice(full, range, total, ctx);
      }
      await fill(env, plain, key, cache);
      res = await cache.match(ranged());
      if (!res) return env.ASSETS.fetch(request);
    }
    res = new Response(res.body, res);
    res.headers.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
    res.headers.set('Accept-Ranges', 'bytes');
    res.headers.set('X-Range-Cache', 'HIT');
    return res;
  }
};

async function fill(env, plain, key, cache) {
  const full = await env.ASSETS.fetch(plain);
  if (full.status !== 200) return;
  const headers = new Headers(full.headers);
  headers.set('Cache-Control', 'public, max-age=86400');
  headers.set('Accept-Ranges', 'bytes');
  await cache.put(key, new Response(full.body, { status: 200, headers }));
}

// Stream only the asked bytes out of the whole file (first visit in a data centre).
function slice(full, range, total, ctx) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!full.body || !m || (m[1] === '' && m[2] === '')) return full;
  const start = m[1] === '' ? Math.max(0, total - +m[2]) : +m[1];
  const end = m[1] === '' || m[2] === '' ? total - 1 : Math.min(+m[2], total - 1);
  const headers = new Headers(full.headers);
  headers.set('Accept-Ranges', 'bytes');
  if (start > end) {
    full.body.cancel();
    headers.delete('Content-Length');
    headers.set('Content-Range', 'bytes */' + total);
    return new Response(null, { status: 416, headers });
  }
  headers.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
  headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + total);
  headers.set('Content-Length', String(end - start + 1));
  headers.set('X-Range-Cache', 'MISS');
  const { readable, writable } = new FixedLengthStream(end - start + 1);
  // The usual first request asks for everything from byte 0: pipe the file through untouched.
  if (start === 0 && end === total - 1) {
    ctx.waitUntil(full.body.pipeTo(writable).catch(() => {}));
    return new Response(readable, { status: 206, headers });
  }
  ctx.waitUntil((async () => {
    const reader = full.body.getReader(), writer = writable.getWriter();
    let pos = 0;
    try {
      while (pos <= end) {
        const { done, value } = await reader.read();
        if (done) break;
        const a = Math.max(start - pos, 0), b = Math.min(value.length, end + 1 - pos);
        pos += value.length;
        if (b > a) await writer.write(value.subarray(a, b));
      }
      await writer.close();
    } catch (e) {
      await writer.abort(e).catch(() => {});
    }
    reader.cancel().catch(() => {});
  })());
  return new Response(readable, { status: 206, headers });
}
