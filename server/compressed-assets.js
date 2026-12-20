// The app's built scripts and styles are served compressed: the player code alone is about
// 690 KB as built and about 230 KB with gzip, which matters on a car's mobile connection.
// Built asset names carry a content hash, so each file is compressed once and kept in memory,
// and browsers may keep it for a year.
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, gzip, constants } from 'node:zlib';

const brotli = promisify(brotliCompress), gz = promisify(gzip);
const TYPES = {
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.ttf': 'font/ttf', '.otf': 'font/otf',
};
const MIN_BYTES = 1024, MAX_BYTES = 8 * 1024 * 1024, MAX_ENTRIES = 400;
// The first request for a file is answered with a quick compression (a few milliseconds). The
// smallest possible version (about 7% smaller, but up to half a second of work for a large file)
// is made once in the background and replaces it.
const QUICK_QUALITY = 5, BEST_QUALITY = 11;

async function compress(file, quality) {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile() || info.size < MIN_BYTES || info.size > MAX_BYTES) return null;
  const raw = await readFile(file);
  const [br, gzipped] = await Promise.all([
    brotli(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
    gz(raw, { level: 9 }),
  ]);
  return { br, gzip: gzipped, quality };
}

/**
 * Express middleware for a hashed asset directory (mounted at its URL prefix); later roots are fallbacks.
 * Files it does not compress (fonts, images, files under 1 KB) are left to the next handler.
 * `middleware.warm()` compresses everything in the first root ahead of the first visitor;
 * `middleware.idle()` resolves when no background compression is running.
 */
export function compressedAssets(roots, { cacheControl = 'public, max-age=31536000, immutable', bestQuality = BEST_QUALITY } = {}) {
  const directories = roots.filter(Boolean).map(root => resolve(root));
  const cache = new Map(); // absolute path -> Promise<{ br, gzip, quality } | null>
  let background = Promise.resolve();
  const improve = file => {
    // One file at a time: the best compression is slow and must not crowd out requests.
    background = background.then(async () => {
      if (!cache.has(file)) return;
      const best = await compress(file, bestQuality).catch(() => null);
      if (best && cache.has(file)) cache.set(file, Promise.resolve(best));
    });
  };
  const load = file => {
    let entry = cache.get(file);
    if (!entry) {
      entry = compress(file, Math.min(QUICK_QUALITY, bestQuality));
      // A file that is missing now may be written by the next deployment; only remember hits.
      entry.then(value => {
        if (!value) cache.delete(file);
        else if (value.quality < bestQuality && cache.get(file) === entry) improve(file);
      }, () => cache.delete(file));
      if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
      cache.set(file, entry);
    }
    return entry;
  };
  const middleware = async (req, res, next) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      const type = TYPES[extname(req.path).toLowerCase()];
      const accepted = String(req.headers['accept-encoding'] || '');
      const encoding = /\bbr\b/.test(accepted) ? 'br' : /\bgzip\b/.test(accepted) ? 'gzip' : null;
      if (!type || !encoding) return next();
      let relative;
      try { relative = decodeURIComponent(req.path); } catch { return next(); }
      for (const directory of directories) {
        const file = resolve(directory, `.${relative}`);
        if (!file.startsWith(directory + sep)) return next();
        const entry = await load(file).catch(() => null);
        if (!entry) continue;
        const body = entry[encoding];
        res.set({ 'Content-Type': type, 'Content-Encoding': encoding, 'Content-Length': String(body.length), 'Cache-Control': cacheControl, Vary: 'Accept-Encoding' });
        return req.method === 'HEAD' ? res.end() : res.end(body);
      }
      next();
    } catch (error) { next(error); }
  };
  middleware.warm = async () => {
    const [current] = directories;
    if (!current) return;
    const names = await readdir(current).catch(() => []);
    await Promise.all(names.filter(name => TYPES[extname(name).toLowerCase()]).map(name => load(resolve(current, name)).catch(() => null)));
    await background;
  };
  middleware.idle = () => background;
  return middleware;
}
