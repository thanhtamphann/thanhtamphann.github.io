// Cloudflare Pages answers every request for a static file with the whole file (200), even when
// the browser asks for a byte range. Safari on iPhone and Mac will not play a video without
// 206 range answers, and seeking needs them everywhere. So video requests that carry a Range
// header come through here (see _routes.json); everything else is served as the static site.
//
// The whole video is put in Cloudflare's cache of this data centre once; the cache then cuts
// out each requested range by itself and answers 206.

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
    let state = 'HIT';
    if (!res) {
      state = 'MISS';
      const full = await env.ASSETS.fetch(plain);
      if (full.status !== 200) return full;
      const headers = new Headers(full.headers);
      headers.set('Cache-Control', 'public, max-age=86400');
      headers.set('Accept-Ranges', 'bytes');
      await cache.put(key, new Response(full.body, { status: 200, headers }));
      res = await cache.match(ranged());
      if (!res) return slice(await env.ASSETS.fetch(plain), range, ctx);
    }
    res = new Response(res.body, res);
    res.headers.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
    res.headers.set('Accept-Ranges', 'bytes');
    res.headers.set('X-Range-Cache', state);
    return res;
  }
};

// Fallback when the cache is unavailable: stream only the asked bytes out of the whole file.
function slice(full, range, ctx) {
  const total = +full.headers.get('Content-Length');
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (full.status !== 200 || !full.body || !total || !m || (m[1] === '' && m[2] === '')) return full;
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
  const { readable, writable } = new FixedLengthStream(end - start + 1);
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
  headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + total);
  headers.set('Content-Length', String(end - start + 1));
  headers.set('X-Range-Cache', 'SLICE');
  return new Response(readable, { status: 206, headers });
}
