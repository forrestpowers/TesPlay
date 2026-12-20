// JSON answers of the API, sent compressed.
//
// A page of films is about 64 KB of JSON, the saved library about 78 KB, a guide page about
// 95 KB: text that compresses to a third or less, which matters on a car's mobile connection.
// Only `res.json` answers are touched; video relay, pictures and event streams pass through.
import { brotliCompress, gzip, constants } from "node:zlib";

/** Answers shorter than this are sent as they are: they fit in one packet either way. */
const MIN_BYTES = 1024;

/**
 * Express middleware. Compression runs off the request thread, so a long answer does not hold
 * up other requests or video relay; if it fails, or does not make the answer smaller, the
 * answer is sent uncompressed.
 */
export function compressJson({ minBytes = MIN_BYTES } = {}) {
  return (req, res, next) => {
    const accepted = String(req.headers["accept-encoding"] || "");
    const encoding = /\bbr\b/.test(accepted) ? "br" : /\bgzip\b/.test(accepted) ? "gzip" : null;
    if (!encoding) return next();
    const json = res.json.bind(res);
    res.json = (value) => {
      let text;
      try { text = JSON.stringify(value); } catch { return json(value); }
      if (text === undefined || text.length < minBytes || res.headersSent || res.getHeader("Content-Encoding"))
        return json(value);
      const raw = Buffer.from(text);
      const send = (error, body) => {
        // The viewer left, or an error answer was sent while this one was being compressed.
        if (res.headersSent || res.writableEnded || res.destroyed) return;
        if (!res.getHeader("Content-Type")) res.set("Content-Type", "application/json; charset=utf-8");
        res.vary("Accept-Encoding");
        if (error || body.length >= raw.length) return void res.send(raw);
        res.set("Content-Encoding", encoding).send(body);
      };
      if (encoding === "br")
        brotliCompress(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 4, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }, send);
      else gzip(raw, { level: 6 }, send);
      return res;
    };
    next();
  };
}
