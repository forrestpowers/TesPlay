import http from "node:http";
import https from "node:https";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { randomBytes, createHash, createHmac } from "node:crypto";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { constants, createBrotliCompress, createGzip } from "node:zlib";
import { createAudioRemuxer } from "./audio-remux.js";
import { FFMPEG_EARLY } from "./film-excerpt.js";
import { frame, readFilmOpening } from "./film-opening.js";
import { unpacked } from "./unpack.js";
import { sendLiveStart } from "./live-start.js";
import { relayConversion } from "./conversion-relay.js";
import { openRecording } from "./recording.js";
import { accountOf, createAccountStreams, screenOf, STREAM_TAKEN } from "./account-streams.js";

// Pool by origin AND the validated DNS address. A later DNS answer cannot
// reuse a socket to an address that the current request did not authorize.
//
// Between two requests Node itself listens to no error of a connection it keeps, and an error
// nobody listens to ends the whole process: a request that is given up just as its answer
// ends would take everybody's streams with it. Every connection therefore has a listener.
const pinned = (Agent) => class extends Agent {
  getName(options) { return `${super.getName(options)}:${options.validatedAddress}`; }
  createConnection(...given) { return super.createConnection(...given)?.on("error", () => {}); }
};
const PinnedHttpAgent = pinned(http.Agent), PinnedHttpsAgent = pinned(https.Agent);
const poolOptions={keepAlive:true,maxSockets:12,maxFreeSockets:4,timeout:45000};
const httpPool=new PinnedHttpAgent(poolOptions),httpsPool=new PinnedHttpsAgent(poolOptions);

export function providerError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}
function redirectedHeaders(headers, from, to) {
  if (new URL(from).origin === new URL(to).origin) return { ...headers };
  return Object.fromEntries(Object.entries(headers || {}).filter(([key]) =>
    ["user-agent", "accept", "accept-encoding", "range"].includes(key.toLowerCase()),
  ));
}
const hostnameOf = (u) => u.hostname.replace(/^\[|\]$/g, "").toLowerCase();

// Treat IPv4-mapped IPv6 exactly like IPv4, including hexadecimal notation.
export function addressClass(address) {
  let a = address.toLowerCase().split("%")[0];
  if (isIP(a) === 6) a = new URL(`http://[${a}]`).hostname.slice(1, -1);
  if (a.startsWith("::ffff:")) {
    const tail = a.slice(7);
    if (tail.includes(".")) a = tail;
    else {
      const parts = tail.split(":");
      if (parts.length === 2) {
        const n = parseInt(parts[0], 16) * 65536 + parseInt(parts[1], 16);
        a = [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
      }
    }
  }
  if (isIP(a) === 4) {
    if (a === "100.100.100.200" || a === "168.63.129.16") return "blocked";
    const [x, y] = a.split(".").map(Number);
    if (x === 0 || x === 127 || (x === 169 && y === 254) || x >= 224)
      return "blocked";
    if (
      x === 10 ||
      (x === 172 && y >= 16 && y <= 31) ||
      (x === 192 && y === 168) ||
      (x === 100 && y >= 64 && y <= 127)
    )
      return "private";
    return "public";
  }
  if (isIP(a) === 6) {
    if (
      a === "::" ||
      a === "::1" ||
      /^(fe[89ab]|ff)/.test(a) ||
      a.startsWith("2001:db8:") ||
      a.startsWith("2002:") ||
      a.startsWith("64:ff9b:") ||
      a.startsWith("::")
    )
      return "blocked";
    if (/^f[cd]/.test(a)) return "private";
    return "public";
  }
  return "blocked";
}

export function validateRemoteUrl(input) {
  let u;
  try {
    u = new URL(input);
  } catch {
    throw providerError("Enter a valid HTTP or HTTPS address.");
  }
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password)
    throw providerError(
      "Only HTTP(S) addresses without embedded login details are supported.",
    );
  const host = hostnameOf(u);
  if (
    !host ||
    host === "metadata.google.internal" ||
    host.endsWith(".metadata.google.internal") ||
    host === "instance-data" ||
    host.endsWith(".localhost") ||
    host === "localhost"
  )
    throw providerError("That network destination is not allowed.");
  if (isIP(host) && addressClass(host) === "blocked")
    throw providerError("That network destination is not allowed.");
  u.hash = "";
  return u;
}

/** Resolve and pin the address used by the socket; every redirect is checked again. */
export async function requestRemote(input, options = {}, depth = 0) {
  options.signal?.throwIfAborted();
  const u = validateRemoteUrl(input);
  const host = hostnameOf(u);
  // An operator-configured connection address (for a service behind a proxy on
  // this same server) replaces DNS; TLS and the Host header keep the URL's name.
  const target = options.connectHost || host;
  let addresses;
  try {
    addresses = isIP(target)
      ? [{ address: target, family: isIP(target) }]
      : await lookup(target, { all: true });
  } catch {
    options.signal?.throwIfAborted();
    throw providerError("The provider address could not be resolved. Check its current address with the provider.", 502);
  }
  if (!addresses.length)
    throw providerError("The provider address could not be resolved.", 502);
  const privateAllowed = !!options.connectHost || (options.allowedPrivateHosts || []).includes(host);
  if (
    addresses.some(
      (a) =>
        addressClass(a.address) === "blocked" ||
        (addressClass(a.address) === "private" && !privateAllowed),
    )
  )
    throw providerError(
      "The provider resolves to a restricted network destination.",
    );
  const selected = addresses[0];
  options.signal?.throwIfAborted();
  const headers = {
    "User-Agent": "TesPlay/0.2",
    "Accept-Encoding": "identity",
    ...options.headers,
  };
  const response = await new Promise((resolve, reject) => {
    const request = (u.protocol === "https:" ? https : http).request(
      u,
      {
        method: options.method || "GET",
        headers,
        agent: u.protocol === "https:" ? httpsPool : httpPool,
        validatedAddress: selected.address,
        lookup: (_host, opts, cb) =>
          opts.all
            ? cb(null, [selected])
            : cb(null, selected.address, selected.family),
        timeout: options.timeout || 25000,
        signal: options.signal,
        // A device at home can only vouch for itself.
        ...(options.ownCertificate && addressClass(selected.address) === "private" ? { rejectUnauthorized: false } : {}),
      },
      resolve,
    );
    request.once("error", (error) =>
      reject(
        Object.assign(providerError(
          "Cannot reach the provider. Check its address and network access.",
          502,
        ), { networkCode: typeof error?.code === "string" ? error.code : undefined }),
      ),
    );
    // Nothing comes while the viewer has paused; that is not the other side's silence.
    request.on("timeout", () => { if (options.paused?.()) request.setTimeout(options.timeout); else request.destroy(); });
    if (options.onSocket) request.once("socket", options.onSocket);
    if (options.body) request.write(options.body);
    request.end();
  });
  if (
    [301, 302, 303, 307, 308].includes(response.statusCode) &&
    response.headers.location
  ) {
    response.resume();
    if (depth >= 5)
      throw providerError("The provider returned too many redirects.", 502);
    const next = validateRemoteUrl(new URL(response.headers.location, u));
    const forwardedHeaders = redirectedHeaders(headers, u, next);
    // Never replay an OAuth POST body to another origin.
    if (options.body && next.origin !== u.origin)
      throw providerError("Unexpected authentication redirect.", 502);
    return requestRemote(
      next,
      {
        ...options,
        headers: forwardedHeaders,
        // A connection address belongs to the configured host only.
        connectHost: next.host === u.host ? options.connectHost : undefined,
        ...(response.statusCode === 303
          ? { method: "GET", body: undefined }
          : {}),
      },
      depth + 1,
    );
  }
  response.finalUrl = u.toString();
  return response;
}

export async function readBytes(stream, max = 16 * 1024 * 1024) {
  const parts = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > max) {
      stream.destroy?.();
      throw providerError("The provider response is too large.", 502);
    }
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}
export const readBody = async (stream, max) => (await readBytes(stream, max)).toString("utf8");

/** `gzip` offers the provider to send the answer compressed; `maxBytes` limits what it unpacks to. */
export async function remoteData(url, { gzip = false, ...options } = {}) {
  const response = await requestRemote(url, gzip ? { ...options, headers: { "Accept-Encoding": "gzip", ...options.headers } } : options);
  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.resume();
    throw providerError(
      `Provider returned HTTP ${response.statusCode}. Check the connection and permissions.`,
      response.statusCode === 401 || response.statusCode === 403 ? 400 : 502,
    );
  }
  let body;
  try { body = await readBody(gzip ? unpacked(response) : response, options.maxBytes); }
  // Compressed, but it does not unpack: ask once more as before.
  catch (error) { if (error?.reason !== "invalid") throw error; return remoteData(url, options); }
  if (options.text) return body;
  try {
    return JSON.parse(body);
  } catch {
    throw providerError("The provider returned an invalid response.", 502);
  }
}

export function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!m || (!m[1] && !m[2]) || size < 1) return false;
  let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  let end = m[1]
    ? m[2]
      ? Math.min(Number(m[2]), size - 1)
      : size - 1
    : size - 1;
  if (
    ![start, end].every(Number.isSafeInteger) ||
    start < 0 ||
    start >= size ||
    end < start
  )
    return false;
  return { start, end };
}

export function rewriteHls(text, base, register) {
  let sequence = Number(text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)?.[1] || 0);
  let segment = false;
  const resolve = (uri, metadata) => register(new URL(uri, base).toString(), metadata);
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (!line.trim()) return line;
      if (!line.startsWith("#")) {
        const metadata = segment && Number.isSafeInteger(sequence) ? { sequence: sequence++ } : undefined;
        segment = false;
        return resolve(line.trim(), metadata);
      }
      if (line.startsWith('#EXTINF:')) segment = true;
      return line.replace(
        /URI="([^"]+)"/g,
        (_, uri) => `URI="${resolve(uri)}"`,
      );
    })
    .join("\n");
}

/** Numbers up to here are left as they are. */
const SMALL_COUNT = 1_000_000;
/**
 * A channel's list with smaller numbers, where the provider counts its segments by the clock (1798211197 and on).
 *
 * The player's time for a channel begins at the number of its first segment times the length of one. By the
 * clock, and with segments of six seconds, that is more than a browser's decoder takes for a time, and the
 * channel never plays. What is taken off stays the same for as long as this list is read, or the player would
 * lose count. Where the number is also what a segment is decrypted with, it stays.
 */
export function countFromLess(text, list) {
  const number = Number(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m.exec(text)?.[1]);
  if (!Number.isSafeInteger(number) || number < SMALL_COUNT || /^#EXT-X-KEY:(?!METHOD=NONE)(?!.*[,:]IV=)/m.test(text)) return text;
  // Less than before: the provider began to count anew.
  if (!(list.countedFrom <= number)) list.countedFrom = number - number % SMALL_COUNT;
  return text.replace(/^(#EXT-X-MEDIA-SEQUENCE:)\d+/m, `$1${number - list.countedFrom}`);
}

// The player joins a live channel this many segments behind its newest one
// (the engine's liveEdgeTargetDurations policy). Keep the two in step.
export const LIVE_START_SEGMENTS = 2;
/**
 * Whether the address of a channel's playlist may be renewed now, after a refusal. Each renewal signs in
 * again, and at some providers the newest viewer of an account ends the one before: two screens would
 * take the channel from each other without end. So the pause between two grows while they do not last.
 */
export function mayRenew(item, now = Date.now()) {
  const last = item.renewal;
  if (last) {
    last.refusedAt ??= now;
    if (now - last.at < last.pause) return false;
  }
  const lasted = !last || last.refusedAt - last.at >= RENEWAL_LASTS_MS;
  item.renewal = { at: now, pause: lasted ? RENEWAL_PAUSE_MS : Math.min(last.pause * 2, LONGEST_RENEWAL_PAUSE_MS) };
  return true;
}
const RENEWAL_PAUSE_MS = 5000, LONGEST_RENEWAL_PAUSE_MS = 60_000, RENEWAL_LASTS_MS = 15_000;
const PLAIN_LIVE_TAG = /^#(?:EXTM3U$|EXT-X-VERSION:|EXT-X-TARGETDURATION:|EXT-X-MEDIA-SEQUENCE:|EXT-X-INDEPENDENT-SEGMENTS$|EXT-X-ALLOW-CACHE:|EXTINF:|EXT-X-PROGRAM-DATE-TIME:)/;

/**
 * A live playlist as a viewer who is only starting should see it: its newest
 * `keep` segments, with the media sequence moved up to match.
 *
 * The player starts `keep` segments behind the newest one. Given the provider's
 * whole window (often six or more segments) it first reads half a megabyte of
 * the OLDEST segment to learn the stream's tracks and timing, and then, because
 * a segment's first picture usually begins a few milliseconds after its first
 * sound, reads the whole segment BEFORE its starting point to find a keyframe.
 * On a mobile connection that is several megabytes, and several seconds, before
 * the first picture. A list that begins where playback begins has neither cost:
 * the first bytes fetched are the first bytes played.
 *
 * Returns null, leaving the playlist as it is, unless it is a plain rolling
 * live list: no end marker, no event/VOD type, and no tag whose meaning depends
 * on earlier lines (keys, init sections, byte ranges, discontinuities, parts).
 */
export function trimLivePlaylist(text, keep = LIVE_START_SEGMENTS) {
  const lines = text.split(/\r?\n/);
  const segments = [];
  let blockStart = -1, sequenceLine = -1, sequence = 0, header = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (header < 0) {
      if (line !== "#EXTM3U") return null;
      header = i;
      continue;
    }
    if (!line.startsWith("#")) {
      if (blockStart < 0) return null;
      segments.push(blockStart);
      blockStart = -1;
      continue;
    }
    if (!line.startsWith("#EXT")) continue;
    if (!PLAIN_LIVE_TAG.test(line)) return null;
    if (line.startsWith("#EXTINF:") || line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) {
      if (blockStart < 0) blockStart = i;
    } else if (segments.length || blockStart >= 0) return null;
    else if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      sequence = Number(line.slice("#EXT-X-MEDIA-SEQUENCE:".length));
      if (sequenceLine >= 0 || !Number.isSafeInteger(sequence) || sequence < 0) return null;
      sequenceLine = i;
    }
  }
  const dropped = segments.length - keep;
  if (keep < 1 || dropped < 1 || blockStart >= 0) return null;
  const head = lines.slice(0, segments[0]);
  const first = `#EXT-X-MEDIA-SEQUENCE:${sequence + dropped}`;
  if (sequenceLine >= 0) head[sequenceLine] = first;
  else head.splice(header + 1, 0, first);
  return [...head, ...lines.slice(segments[dropped])].join("\n");
}

/** The car-mode transcoder, when both its address and a token of at least 24 characters are set. */
export function carModeTranscoder(url, token, connectHost = "") {
  if (!url || typeof token !== "string" || token.length < 24) return null;
  const base = validateRemoteUrl(url);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  return {
    endpoint: new URL("transcode", base).toString(),
    probeEndpoint: new URL("probe", base).toString(),
    stillEndpoint: new URL("still", base).toString(),
    homeEndpoint: new URL("home", base).toString(),
    healthEndpoint: new URL("health", base).toString(),
    host: base.host,
    token,
    // TesPlay and Pangolin on one server: reach Pangolin over the shared Docker
    // network (for example `gerbil`) instead of the server's own public address.
    connectHost: String(connectHost || "").trim() || undefined,
    // The operator configured this address, so a LAN transcoder is allowed.
    allowedPrivateHosts: [base.hostname.replace(/^\[|\]$/g, "")],
  };
}

/**
 * Reads bytes [from, to] of a provider file in order. YouTube sometimes trickles
 * one connection (2 MB that normally takes 0.4 s taking 15 to 35 s) or closes it
 * part way; a fresh request for the rest is usually fast again. So a connection
 * that delivers under `minBytesPerSecond` once `graceMs` of waiting on the
 * provider has passed, or ends early, is replaced by a request from where it got
 * to, up to `maxRestarts` times. Time spent waiting for the viewer (back-pressure)
 * does not count against the provider.
 *
 * Resolves with the first response, for its status and headers, and `chunks`,
 * an async iterable of the bytes, only when that response is a 206 starting at
 * `from`; otherwise `chunks` is null and the caller handles the response.
 */
export async function openSteadyRange(url, { headers = {}, from, to, allowedPrivateHosts, signal, request = requestRemote, graceMs = 700, minBytesPerSecond = 500_000, maxRestarts = 4, now = () => performance.now() } = {}) {
  const attempt = async (at) => {
    const own = new AbortController();
    const response = await request(url, {
      headers: { ...headers, Range: `bytes=${at}-${to}` }, allowedPrivateHosts, timeout: 45000,
      signal: signal ? AbortSignal.any([signal, own.signal]) : own.signal,
    });
    return { response, own };
  };
  const startsAt = (response, at) => response.statusCode === 206 && Number(/^bytes (\d+)-/.exec(String(response.headers["content-range"] || ""))?.[1]) === at;
  const first = await attempt(from);
  if (!startsAt(first.response, from)) return { response: first.response, chunks: null };
  async function* chunks() {
    let { response, own } = first, at = from, restarts = 0;
    for (;;) {
      let received = 0, waited = 0, waitingSince = null, tooSlow = false;
      const watchdog = setInterval(() => {
        const waiting = waited + (waitingSince === null ? 0 : now() - waitingSince);
        if (waiting > graceMs && received * 1000 / waiting < minBytesPerSecond && restarts < maxRestarts && to - at > 64 * 1024) { tooSlow = true; own.abort(); }
      }, 100);
      watchdog.unref?.();
      const reader = response[Symbol.asyncIterator]();
      try {
        for (;;) {
          waitingSince = now();
          const { value, done } = await reader.next();
          waited += now() - waitingSince; waitingSince = null;
          if (done) break;
          received += value.length; at += value.length;
          yield value;
        }
      } catch (error) {
        if (signal?.aborted || (!tooSlow && restarts >= maxRestarts)) throw error;
      } finally {
        clearInterval(watchdog);
        if (at <= to) response.destroy();
      }
      if (at > to) return;
      if (signal?.aborted) return;
      if (restarts >= maxRestarts) throw providerError("The provider ended the stream early.", 502);
      restarts++;
      ({ response, own } = await attempt(at));
      if (!startsAt(response, at)) { response.resume(); throw providerError(`The provider answered HTTP ${response.statusCode} when resuming.`, 502); }
    }
  }
  return { response: first.response, chunks: chunks() };
}

// How long a browser may keep a picture. For eight days it is shown without asking anyone: a
// week of use, and the same trip a week later. For a month after that it is still shown at once
// while the browser checks behind it whether the picture has changed, so a logo that a provider
// replaces under the same address is out of date for eight days and one more look, at most.
const KEEP_PICTURE = "private, max-age=691200, stale-while-revalidate=2592000";
// The picture is still good but its host could not be asked: show it, and ask again next time.
const KEEP_AND_ASK = "private, max-age=0, stale-while-revalidate=2592000";
/** Whether these are the first bytes of a picture, whatever the host says they are. */
export function startsLikePicture(bytes) {
  const text = bytes.toString("latin1", 0, 12);
  return text.startsWith("\xff\xd8\xff") || text.startsWith("\x89PNG") || text.startsWith("GIF8") ||
    /^RIFF[^]{4}WEBP/.test(text) || /^[^]{4}ftyp(?:avi|mif1|msf1)/.test(text);
}
/** YouTube's still of a broadcast in progress: only right for the moment, so no browser keeps it. */
const isLiveStill = (url) => /_live\.\w+(?:\?|$)/.test(url);
/** The tag of a kept picture carries what its host offered for a later check: a tag, a date or nothing. */
function pictureTag(headers) {
  const [kind, value] = headers.etag ? ["e", headers.etag] : headers["last-modified"] ? ["d", headers["last-modified"]] : ["n", ""];
  const text = Buffer.from(String(value)).toString("base64url");
  // Weak on purpose: a browser never keeps half a picture under a weak tag to fetch the rest later.
  return `W/"${text.length <= 300 ? kind + text : "n"}"`;
}
/** For a browser that already has the picture: the question to its host. Null when it has none. */
function heldPicture(req) {
  const [, kind, text] = /^W\/"([edn])([\w-]{0,300})"$/.exec(req.headers["if-none-match"] || "") || [];
  const value = Buffer.from(text || "", "base64url").toString();
  if (!kind || !/^[\x20-\x7e]*$/.test(value)) return null;
  return { e: { "If-None-Match": value }, d: { "If-Modified-Since": value }, n: {} }[kind];
}

/** Which version of a file a player is reading: its ticket, address, length and the provider's validators. */
const representationId = (token, item, total, headers) => 'mr1_' + createHash('sha256').update(`tesplay-proxy-v1\0${token}\0${item.url}\0${total}\0${headers.etag || ''}\0${headers['last-modified'] || ''}`).digest('base64url');

/** A YouTube address that has worked and is refused for longer than this has expired; before that it may have been a whim. */
const REFUSED_FOR_MS = 3000;

/**
 * A provider may give an account's only connection to whoever asks last. Two viewers would take it from each
 * other several times a second. A film that the provider cuts off time after time, each time soon after it
 * began to send, is left alone for a moment that grows; meanwhile the other one can read ahead.
 */
const CUT_SOON_MS = 5000, LONGEST_PAUSE_MS = 2000;
const cutOff = (film, began) => { film.cuts = Date.now() - began < CUT_SOON_MS ? (film.cuts || 0) + 1 : 1; film.cutAt = Date.now(); };
const pauseAfterCuts = (film, signal) => {
  const pause = film?.cuts > 1 ? film.cutAt + Math.min(LONGEST_PAUSE_MS, 250 * 2 ** (film.cuts - 1)) - Date.now() : 0;
  return pause > 0 ? delay(pause, undefined, { signal }) : null;
};

/** Answers that may be different a moment later, as when the provider still counts a connection that has just been closed. */
export const PASSING = [403, 408, 409, 429, 500, 502, 503, 504, 509];
/** How long to wait before asking again after such an answer, each time in a row. */
export const RETRY_MS = [250, 500, 1000];

/** Resolves when `res` takes more, and also when its viewer has left: whoever waits here has something to close. */
const room = (res) => new Promise((resolve) => {
  if (res.destroyed) return resolve();
  const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
  res.on("drain", done).on("close", done);
});

/** Adds a read to those of its film until the provider's answer to it is closed, and returns the ones open before it. */
function readsBefore(film, res, answer) {
  film.reads ??= new Set();
  const before = [...film.reads], read = new Promise((resolve) => {
    // The player may have left already.
    if (res.destroyed) return resolve();
    res.once("close", () => {
      const upstream = answer();
      if (upstream && !upstream.closed) upstream.once("close", resolve); else resolve();
    });
  });
  film.reads.add(read);
  read.then(() => film.reads.delete(read));
  return before;
}

export function createMediaService(ctx) {
  const remuxer = ctx.audioRemuxer || createAudioRemuxer();
  // Car mode: an optional transcoder service (server/transcoder-service.js),
  // usually on a machine with a GPU, converts live channels to 720p30.
  const transcoder = carModeTranscoder(ctx.transcoderUrl ?? process.env.TRANSCODER_URL, ctx.transcoderToken ?? process.env.TRANSCODER_TOKEN, ctx.transcoderConnectHost ?? process.env.TRANSCODER_CONNECT_HOST);
  const resources = new Map();
  // Films, channels and videos on their way to a viewer, and when one last was.
  let relaying = 0, relayedAt = 0;
  // The conversions and recordings on their way to players, with the browser and the account each is for.
  const relays = new Map();
  // The past programmes that are being watched, by screen, and what was learned of each (see recording.js).
  const recordings = new Map(), archives = new Map();
  // Who watches on which account, so that two screens do not take the stream from each other.
  const streams = createAccountStreams({ stop: (item) => item.relay?.end() });
  const viewerOf = (req, connection) => ({ account: accountOf(connection), screen: screenOf(req) });
  /** The channel or film somebody chose that this is a piece of. */
  const streamOf = (item) => { while (item && !item.chosen) item = resources.get(item.parentToken); return item; };
  const streamTaken = (res, error) => res.status(409).type("application/json").json({ error, code: STREAM_TAKEN });
  /** A piece of a chosen stream is on its way to `res`. At one of these events of `source` with the player still there, the provider has ended the stream. */
  const carries = (stream, res, source, ...endings) => {
    streams.served(stream);
    // A channel arrives as it is broadcast, so what still comes shows that the provider goes on with it. Of a film much may be on its way.
    let noted = Date.now();
    if (stream.chosen?.live) source.on("data", () => { if (Date.now() - noted >= 5000) { noted = Date.now(); streams.served(stream); } });
    for (const ending of endings) source.once(ending, () => { if (!res.destroyed) { streams.seen(stream); streams.ended(stream); } });
    res.once("close", () => streams.seen(stream));
  };
  // Accounts (by connection) that refused a second read of a film while the first was open.
  const oneAtATime = new Set();
  const socketOwners = new WeakMap();
  const watchedSockets = new WeakSet();
  // Artwork that failed at least once. A browser puts a picture back on the same page without
  // asking again, even one marked no-store, so under a fixed address the placeholder would stay.
  // While a picture is missing every answer therefore gets a new ending for its address; the
  // ending it arrived under is then the one it keeps.
  const failedArtwork = new Map(), newEnding = () => randomBytes(6).toString("base64url");
  const artworkMissing = (token) => {
    failedArtwork.delete(token);
    if (failedArtwork.size >= 5000) failedArtwork.delete(failedArtwork.keys().next().value);
    failedArtwork.set(token, { missing: true, again: "" });
  };
  const artworkArrived = (req) => {
    const failed = failedArtwork.get(req.params.token);
    if (!failed?.missing) return;
    failed.missing = false;
    failed.again = /^[\w-]{8}$/.test(req.query.again) ? req.query.again : failed.again || newEnding();
  };
  const artworkAddress = (token, url) => {
    const failed = failedArtwork.get(token);
    if (failed?.missing) failed.again = newEnding();
    // An open page shows a live still again without asking: every five minutes it gets a new address.
    const again = isLiveStill(url) && !failed?.missing ? Math.floor(Date.now() / 300000).toString(36) : failed?.again;
    return `/api/media/${token}${again ? `?again=${again}` : ""}`;
  };
  // The app knows this stand-in by its size, 482 by 723 (CardArtwork in src/components.tsx).
  const unavailableArtwork = (res) => res.status(200)
    .set("Cache-Control", "private, no-store")
    .set("X-TesPlay-Artwork", "unavailable")
    .type("image/svg+xml")
    .send('<svg xmlns="http://www.w3.org/2000/svg" width="482" height="723" viewBox="0 0 480 720"><rect width="480" height="720" fill="#17202b"/><g transform="translate(192 312)" fill="none" stroke="#64758a" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="12" width="88" height="72" rx="10"/><path d="M36 12v72m24-72v72M4 36h32m24 0h32M4 60h32m24 0h32"/></g></svg>');
  function register(req, connection, resource) {
    const now = Date.now();
    if (resources.size >= 20000)
      for (const [k, v] of resources) {
        if (v.expires < now || resources.size >= 18000) resources.delete(k);
        else break;
      }
    const profileId = ctx.getProfileId(req);
    const record = {
      ...resource,
      access: resource.access || req.mediaAccess,
      userId: req.user.id,
      profileId,
      connectionId: connection?.id,
      expires: now + 12 * 3600000,
    };
    if (record.chosen) {
      Object.assign(record, viewerOf(req, connection));
      streams.chosen(record, { ...record.chosen, converted: record.remux === "vod" });
    }
    // Artwork is referenced by saved library items. An authenticated, encrypted
    // descriptor survives a server restart without writing credentials in those items.
    if (resource.kind === "artwork" && ctx.sealMedia)
      return artworkAddress(`a_${ctx.sealMedia({ ...record, expires: null })}`, resource.url);
    // Keep playback tickets separate from the reserved a_ artwork descriptors.
    const id = `m_${randomBytes(24).toString("base64url")}`;
    resources.set(id, record);
    if (record.prefetchBytes && record.chunkBytes && record.url) record.head = prefetchHead(record);
    if (record.film) (record.film.opening ?? openFilm({ ...record, ...record.film }, req.res))?.attach(record);
    if (record.viewer) {
      if (viewing.size >= 1000) viewing.delete(viewing.keys().next().value);
      viewing.set(record.viewer, record);
      convertAhead(record, req.res, req.session?.id);
    }
    return `/api/media/${id}`;
  }
  const socketKeeper = (item) => (socket) => {
    // A pooled transport can serve many resources. Transfer ownership
    // instead of adding a close listener and retaining every past segment.
    const previous = socketOwners.get(socket);
    if (previous !== item) previous?.sockets?.delete(socket);
    item.sockets ??= new Set();
    item.sockets.add(socket);
    socketOwners.set(socket, item);
    if (!watchedSockets.has(socket)) {
      watchedSockets.add(socket);
      socket.once("close", () => socketOwners.get(socket)?.sockets?.delete(socket));
    }
  };
  const idleSockets = () => new Set([httpPool, httpsPool].flatMap(pool => Object.values(pool.freeSockets).flat()));
  // Close only this stream's idle transports. A pooled socket currently
  // being used by another viewer must remain connected.
  const closeIdle = (item, idle) => {
    for (const socket of item.sockets || [])
      if (idle.has(socket) && socketOwners.get(socket) === item) socket.destroy();
  };
  function authorizedResource(req) {
    let item;
    try {
      item =
        req.params.token.startsWith("a_") &&
        ctx.openMedia &&
        req.params.token.length < 12000
          ? ctx.openMedia(req.params.token.slice(2))
          : resources.get(req.params.token);
    } catch {
      /* Invalid encrypted descriptors behave like unknown links. */
    }
    if (
      !item ||
      (item.expires && item.expires < Date.now()) ||
      item.userId !== req.user.id ||
      item.profileId !== ctx.getProfileId(req)
    )
      throw providerError(
        "This media link expired. Open the title again.",
        404,
      );
    if(req.session?.scope === 'remote' && item.kind !== 'artwork')
      throw providerError('This browser is authorized as a remote only.',403);
    const connection = item.connectionId
      ? ctx.getConnection(req, item.connectionId)
      : null;
    if(connection && item.access && ctx.assertAccess) ctx.assertAccess(req,connection,item.access);
    return {item, connection};
  }
  /** One of a video's subtitles, read once for as long as its viewer has the video open. */
  const subtitleText = (item, index) => {
    const track = item.subtitles[/^\d{1,3}$/.test(index) ? Number(index) : -1];
    if (!track) throw providerError("These subtitles are not available.", 404);
    return track.text ??= track.read().catch((error) => { track.text = null; throw error; });
  };
  async function handler(req, res, next) {
    const controller = new AbortController();
    let item, held;
    // No picture: the placeholder. A browser that has the picture from before goes on showing it,
    // unless its host says it no longer exists.
    const noArtwork = (status) => {
      if (held && status !== 404 && status !== 410) return res.status(304).set({ ETag: req.headers["if-none-match"], "Cache-Control": KEEP_AND_ASK }).end();
      artworkMissing(req.params.token);
      return unavailableArtwork(res);
    };
    // A viewer can leave while DNS, connection setup or response headers are
    // still pending. Cancel the provider request from the start, including HLS.
    res.once("close", () => {
      if (!res.writableFinished) controller.abort();
    });
    try {
      const authorized = authorizedResource(req);
      item = authorized.item;
      const connection = authorized.connection;
      item.controllers ??= new Set();
      // A player whose connection broke goes on with a new request. The old transfer may not have
      // noticed yet, and many accounts allow one at a time.
      if (item.hlsChild && req.headers["x-tesplay-resume"]) for (const stale of item.controllers) stale.abort();
      // A film can be read in two places at once: there the request names the one it goes on with (see src/steady-fetch.ts).
      const read = /^[\w-]{8,64}$/.exec(req.headers["x-tesplay-read"] || "")?.[0];
      if (read) {
        (item.transfers ??= new Map()).get(read)?.destroy();
        item.transfers.set(read, res);
        res.once("close", () => { if (item.transfers.get(read) === res) item.transfers.delete(read); });
      }
      item.controllers.add(controller);
      res.once("close", () => item.controllers.delete(controller));
      if (item.kind !== "artwork") { relaying++; res.once("close", () => { relaying--; relayedAt = Date.now(); }); }
      item.expires = Date.now() + 12 * 3600000;
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      // Adapter inspection and decoder startup read the same playlist back to
      // back. Some live providers require the first segment to be requested
      // before accepting another playlist read. Share that initial snapshot;
      // the short lifetime remains below the normal live refresh interval.
      if (item.manifest && item.manifest.expires > Date.now())
        return res.type("application/vnd.apple.mpegurl").send(item.manifest.text);
      const currentHeaders = item.headers;
      if (item.subtitles) return res.json({ text: await subtitleText(item, req.query.track) });
      if (item.spool) return spoolProxy(req, res, item, controller);
      if (item.live) return liveProxy(req, res, item, controller);
      // Somebody else has the account's stream by now: asking for this one again would end theirs.
      const stream = streamOf(item), stays = stream && streams.stays(stream);
      if (stays) return streamTaken(res, stays);
      // Told so, the player reads such that little has to wait here (see src/kept-files.ts).
      if (item.film && oneAtATime.has(item.connectionId)) res.setHeader("X-TesPlay-One-At-A-Time", "1");
      if (req.query.opening !== undefined) return await sendOpening(req, res, item);
      if (item.opening && resumeFromOpening(req, res, item)) return;
      if (item.chunkBytes && item.kind !== "hls")
        return chunkedProxy(req, res, item, currentHeaders, controller);
      if (item.kind === "artwork" && req.method === "GET") held = heldPicture(req);
      const headers = {
        ...currentHeaders,
        ...held,
        // Rewritten manifests have different byte positions from the provider's
        // document. Read the complete bounded playlist even during a probe.
        ...(req.headers.range && item.kind !== "hls" ? { Range: req.headers.range } : {}),
      };
      const retainSocket = socketKeeper(item);
      // A past programme was opened when it was asked for (see playRecording). Of a film's conversion the player asks for
      // the rest when its connection broke: the conversion has waited for it.
      const rest = item.recording || item.remux === "vod" ? /^\d{1,15}$/.exec(req.headers["x-tesplay-from"] || (item.recording ? "0" : ""))?.[0] : undefined;
      if (rest !== undefined) {
        res.status(200).setHeader("Content-Type", "video/mp2t");
        if (req.method === "HEAD") return res.end();
        res.setHeader("X-TesPlay-From", rest);
        if (item.relay?.attach(Number(rest), res)) return void controller.signal.addEventListener("abort", () => res.destroy(), { once: true });
        for (const name of ["X-TesPlay-From", "Content-Type"]) res.removeHeader(name);
        res.status(410);
        // A player that has been reading opens the title anew by itself.
        return req.headers["x-tesplay-from"] ? res.end() : res.json({ error: "This recording is not open any more. Play it again." });
      }
      // Car mode: the transcoder opens the provider stream itself and returns a
      // lighter MPEG-TS stream (720p30 H.264, stereo AAC) that is relayed here.
      if (item.remux === "video" || item.remux === "vod") {
        const vod = item.remux === "vod";
        if (!transcoder) throw providerError(vod ? "This title needs the transcoder, which is not configured on the server." : "Car mode needs a transcoder configured on the server.", 503);
        res.status(200).setHeader("Content-Type", "video/mp2t");
        if (req.method === "HEAD") return res.end();
        // A film's conversion outlives this connection for a while (see conversion-relay.js).
        const conversion = vod ? new AbortController() : controller, leave = () => conversion.abort();
        if (vod) {
          item.relay?.end();
          item.controllers.add(conversion);
          conversion.signal.addEventListener("abort", () => item.controllers.delete(conversion), { once: true });
          controller.signal.addEventListener("abort", leave, { once: true });
        }
        const paused = vod ? () => !!item.relay?.full : undefined;
        const unavailable = (status, reason) => {
          if (vod) conversion.abort();
          // Logged without the channel address, which carries provider credentials.
          console.warn(`${vod ? "Conversion" : item.camera ? "A camera" : "Car mode"} failed (${transcoder.host}): ${reason}`);
          // The stream's video/mp2t type is already set; label the explanation as JSON.
          return res.status(status).type("application/json").json({ error: `${vod ? "This title cannot be converted" : item.camera ? "This camera cannot be shown" : "Car mode is unavailable"}: ${reason}` });
        };
        let converted, body;
        try {
          // Asked for when the title was opened (see convertAhead), or else now.
          ({ converted, body } = await (item.conversion?.take(conversion.signal, paused) ?? { body: null }));
          // Not asked for yet, or the transcoder was restarted since.
          if (!body || body.destroyed) { streams.opened(item); converted = body = await convert(item, conversion.signal, paused); }
        } catch (error) {
          if (controller.signal.aborted) throw error;
          return unavailable(502, unreachable(error));
        }
        const refusal = await refusalOf(converted);
        if (refusal) {
          // Perhaps the provider's file is not the one that was read earlier. Or the provider counted that reading as a
          // connection for longer than the transcoder keeps trying; the next attempt then does without one.
          if (converted.statusCode === 502) item.failed?.({ again: true });
          return unavailable(converted.statusCode === 503 ? 503 : 502, refusal);
        }
        if (vod) {
          // The provider's file is not the one that was read earlier: next time it is read again.
          if (converted.headers["x-tesplay-replaced"]) item.failed?.();
          controller.signal.removeEventListener("abort", leave);
          const relay = item.relay = relayConversion(body, {
            wait: ctx.conversionWaitMs,
            // The provider's connection is free again.
            read: () => { item.controllers.delete(conversion); streams.seen(item); },
            closed: () => { converted.destroy(); conversion.abort(); relays.delete(relay); if (item.relay === relay) item.relay = null; },
          });
          let noted = 0;
          body.on("data", () => { if (Date.now() - noted >= 1000) { noted = Date.now(); streams.served(item); } });
          body.once("error", () => { if (!conversion.signal.aborted) { streams.seen(item); streams.ended(item); } });
          relays.set(relay, { session: req.session?.id, connectionId: item.connectionId });
          conversion.signal.addEventListener("abort", relay.end, { once: true });
          if (!relay.attach(0, res)) { relay.end(); res.destroy(); }
          return;
        }
        carries(item, res, body, "end", "error");
        res.once("close", () => { converted.destroy(); body.destroy(); });
        body.once("error", () => res.destroy());
        body.pipe(res);
        return;
      }
      // Live channels whose only audio track the browser cannot decode: the
      // provider's continuous stream is opened here with the usual validation,
      // then piped through FFmpeg, which copies the video and re-encodes only
      // the audio to AAC. The client receives one continuous MPEG-TS stream.
      if (item.remux === "audio") {
        if (stream) streams.opened(stream);
        const upstream = await requestRemote(item.url, {
          headers, allowedPrivateHosts: item.allowedPrivateHosts,
          timeout: 45000, signal: controller.signal, onSocket: retainSocket,
        });
        if (upstream.statusCode >= 400) {
          upstream.resume();
          return res.status(502).json({ error: `Media provider returned HTTP ${upstream.statusCode}.` });
        }
        const contentType = String(upstream.headers["content-type"] || "application/octet-stream");
        if (!/^(?:video\/|audio\/|application\/octet-stream(?:;|$))/i.test(contentType)) {
          upstream.destroy();
          throw providerError("The provider returned an unsupported media response.", 502);
        }
        res.status(200).setHeader("Content-Type", "video/mp2t");
        if (req.method === "HEAD") { upstream.destroy(); return res.end(); }
        let job;
        try { job = remuxer.start({ input: upstream, signal: controller.signal }); }
        catch (error) { upstream.destroy(); throw error; }
        if (stream) carries(stream, res, upstream, "end", "error");
        let sent = 0;
        job.output.on("data", (chunk) => { sent += chunk.length; });
        // The response ends from the exit handler, so an empty conversion can still report its error.
        job.output.pipe(res, { end: false });
        // A conversion that never produces output is stuck on the provider.
        const watchdog = setTimeout(() => { if (!sent) job.stop(); }, 20000);
        res.once("close", () => { clearTimeout(watchdog); job.stop(); });
        job.exit.then(({ error, code, stderr }) => {
          clearTimeout(watchdog);
          if (res.writableFinished || controller.signal.aborted) return;
          if (sent) return res.end();
          const missing = error?.code === "ENOENT";
          // FFmpeg only sees pipes, so its output names no provider URL or credential.
          if (!missing) console.warn(`Audio conversion ended (exit ${code ?? error?.code ?? "?"}): ${stderr.trim().slice(0, 500)}`);
          if (res.headersSent) return res.destroy();
          res.status(missing ? 503 : 502).type("application/json").json({ error: missing ? "Audio conversion requires FFmpeg on the server." : "This channel's audio could not be converted." });
        });
        return;
      }
      let upstream;
      const ask = () => requestRemote(item.url, {
        headers,
        allowedPrivateHosts: item.allowedPrivateHosts,
        timeout: 45000,
        signal: controller.signal,
        onSocket: retainSocket,
      });
      // The player reads a film in two places at once where picture and sound lie
      // apart, and many accounts allow one connection at a time. Once a provider has
      // refused a second one, each read waits until those before it are closed.
      const before = item.film ? readsBefore(item.film, res, () => upstream) : [];
      if (oneAtATime.has(item.connectionId)) await Promise.all(before);
      await pauseAfterCuts(item.film, controller.signal);
      // A channel's playlist is read again and again; everything else opens a stream each time.
      const playlist = item === stream && item.kind === "hls";
      if (item === stream && !playlist) streams.opened(stream);
      const asked = Date.now();
      upstream = await ask();
      if (before.length && upstream.statusCode >= 400 && ![404, 410, 416].includes(upstream.statusCode)) {
        upstream.resume();
        oneAtATime.add(item.connectionId);
        res.setHeader("X-TesPlay-One-At-A-Time", "1");
        await Promise.all(before);
        upstream = await ask();
      }
      // Some providers refuse a list now and then that they give a moment later. One whose token is void stays refused.
      if (playlist && item.children && [401, 403, 404, 410].includes(upstream.statusCode)) {
        upstream.resume();
        await delay(250, undefined, { signal: controller.signal });
        upstream = await ask();
      }
      // Xtream can briefly reject a segment while registering a fresh HLS
      // viewer. Retry only authenticated playlist children, within a bounded
      // startup budget; never retry a denied catalog or unrelated media URL.
      let unlisted = false;
      for (let attempt = 0; item.hlsChild && connection?.type === 'xtream' &&
           [403, 408, 429, 502, 503, 504].includes(upstream.statusCode) && attempt < 2 && !(stream && streams.taken(stream)); attempt++) {
        upstream.resume();
        const parent = resources.get(item.parentToken);
        if (attempt === 0 && upstream.statusCode === 403 && parent?.entryUrl) {
          const refused = item.url, look = async (listUrl, listHeaders) => {
            const list = await requestRemote(listUrl, {
              headers: listHeaders, allowedPrivateHosts: parent.allowedPrivateHosts,
              timeout: 45000, signal: controller.signal, onSocket: retainSocket,
            });
            if (list.statusCode < 200 || list.statusCode >= 300) { list.resume(); return false; }
            const text = await readBody(list, 2 * 1024 * 1024);
            if (!text.trimStart().startsWith('#EXTM3U')) return false;
            if (stream) streams.served(stream);
            let replacement;
            rewriteHls(text, list.finalUrl, (url, metadata) => {
              if (metadata && metadata.sequence === item.hlsSequence)
                replacement = validateRemoteUrl(url);
              return url;
            });
            parent.url = list.finalUrl;
            parent.headers = redirectedHeaders(listHeaders, listUrl, list.finalUrl);
            parent.manifest = undefined;
            // Providers can encrypt filenames with the viewer's token. Use
            // HLS sequence identity to retain the exact timeline on renewal.
            if (replacement) {
              item.url = replacement.toString();
              item.headers = replacement.origin === new URL(list.finalUrl).origin ? parent.headers : {};
            }
            unlisted = !replacement && item.hlsSequence !== undefined;
            return true;
          };
          // Refused are the segments of a viewer whose token is void, and at some providers those that have left the
          // list, as after a gap in the player's connection. The list tells which: signing in anew for an old segment
          // helps nobody, and ends the stream it belongs to where an account allows one.
          const listed = await look(parent.url, parent.headers);
          if (!listed && stream && streams.ended(stream, asked)) break;
          if ((!listed || !unlisted && item.url === refused) && mayRenew(parent)) {
            if (stream) streams.opened(stream);
            await look(parent.entryUrl, parent.entryHeaders);
          }
          if (unlisted) break;
        }
        await delay(250 * 2 ** attempt, undefined, { signal: controller.signal });
        upstream = await requestRemote(item.url, {
          headers: { ...item.headers, ...(req.headers.range ? { Range: req.headers.range } : {}) }, allowedPrivateHosts: item.allowedPrivateHosts,
          timeout: 45000, signal: controller.signal, onSocket: retainSocket,
        });
      }
      // Refused what it was given before: another screen or app may have the account's stream by now. (Not found is
      // said of a playlist then, too; of a segment or a film it means just that.)
      if (stream && !unlisted && upstream.statusCode >= 400 && upstream.statusCode < 500 && ![408, 416, 425, 429, ...(playlist ? [] : [404, 410])].includes(upstream.statusCode)) {
        const taken = streams.ended(stream, asked);
        if (taken) { upstream.resume(); return streamTaken(res, taken); }
      }
      // The playlist's own address carries a token, which the provider can retire while the
      // channel plays, and names a server that can go away. The account's address gives a new one.
      const renewed = upstream.statusCode >= 400 && !!item.entryUrl && mayRenew(item);
      if (renewed) {
        if (stream) streams.opened(stream);
        upstream.resume();
        upstream = await requestRemote(item.entryUrl, {
          headers: item.entryHeaders, allowedPrivateHosts: item.allowedPrivateHosts,
          timeout: 45000, signal: controller.signal, onSocket: retainSocket,
        });
      }
      const contentType = String(
        upstream.headers["content-type"] || "application/octet-stream",
      );
      if (upstream.statusCode >= 400) {
        upstream.resume();
        if (item.kind === "artwork") return noArtwork(upstream.statusCode);
        return res.status(upstream.statusCode === 416 ? 416 : 502).json({
          error: `Media provider returned HTTP ${upstream.statusCode}.`,
        });
      }
      if (held && upstream.statusCode === 304) {
        upstream.resume();
        return res.status(304).set({ ETag: req.headers["if-none-match"], "Cache-Control": KEEP_PICTURE }).end();
      }
      const hls =
        /mpegurl/i.test(contentType) ||
        /\.m3u8(?:\?|$)/i.test(upstream.finalUrl) ||
        item.kind === "hls";
      if (hls) {
        let manifest = await readBody(upstream, 2 * 1024 * 1024);
        let manifestOrigin = renewed ? item.entryUrl : item.url, sourceHeaders = renewed ? item.entryHeaders : currentHeaders;
        // A provider can retire its redirect token while the channel is warming
        // up. Renew through the original authenticated entry once, rather than
        // handing the decoder an HTML error or restarting every normal refresh.
        const taken = playlist && !manifest.trimStart().startsWith("#EXTM3U") && !renewed ? streams.ended(stream) : null;
        if (taken) return streamTaken(res, taken);
        if (!manifest.trimStart().startsWith("#EXTM3U") && item.entryUrl && !renewed && mayRenew(item)) {
          if (stream) streams.opened(stream);
          manifestOrigin = item.entryUrl;
          sourceHeaders = item.entryHeaders;
          upstream = await requestRemote(manifestOrigin, {
            headers: sourceHeaders, allowedPrivateHosts: item.allowedPrivateHosts,
            timeout: 45000, signal: controller.signal,
            onSocket: retainSocket,
          });
          if (upstream.statusCode < 200 || upstream.statusCode >= 300) {
            upstream.resume();
            throw providerError("The live playlist could not be renewed.", 502);
          }
          manifest = await readBody(upstream, 2 * 1024 * 1024);
        }
        if (!manifest.trimStart().startsWith("#EXTM3U"))
          throw providerError(
            "The provider did not return an HLS playlist.",
            502,
          );
        if (stream) streams.served(stream);
        // Until this viewer has asked for a segment the stream is still starting:
        // hand out the list from where playback begins (see trimLivePlaylist).
        // Later refreshes carry the provider's whole window again. Playlists
        // reached through a list of qualities or audio tracks stay whole: they
        // can be opened in the middle of playback and must line up with each other.
        if (!item.segmentsStarted && !item.hlsChild) manifest = trimLivePlaylist(manifest) ?? manifest;
        // Xtream start URLs can create a new HLS session on every GET. Follow
        // the validated redirect once, then refresh that same rolling playlist.
        // Preserve the redirect's credential boundary on subsequent requests.
        const manifestHeaders = redirectedHeaders(sourceHeaders, manifestOrigin, upstream.finalUrl);
        if (connection?.type === 'xtream' && upstream.finalUrl !== item.url) {
          item.entryUrl ??= item.url;
          item.entryHeaders ??= currentHeaders;
          item.headers = manifestHeaders;
          item.url = upstream.finalUrl;
        }
        // A playlist may be fetched several times while probing and seeking.
        // Keep its child URLs stable so byte ranges and engine resource ownership
        // refer to the same media, without accumulating a new set on every read.
        item.children ??= new Map();
        const rewritten = rewriteHls(manifest, upstream.finalUrl, (url, metadata) => {
          const previous = item.children.get(url);
          if (previous && resources.has(previous.slice('/api/media/'.length))) return previous;
          const child = register(req, connection, {
            url,
            hlsChild: true,
            parentToken: req.params.token,
            hlsSequence: manifest.includes('#EXT-X-BYTERANGE:') ? undefined : metadata?.sequence,
            allowedPrivateHosts: item.allowedPrivateHosts,
            headers: new URL(url).origin === new URL(upstream.finalUrl).origin ? manifestHeaders : {},
          });
          item.children.set(url, child);
          // Bound rolling live playlists independently of VOD manifest size.
          if (item.children.size > 20000) item.children.delete(item.children.keys().next().value);
          return child;
        });
        const text = countFromLess(rewritten, item);
        item.manifest = { text, expires: Date.now() + 1000 };
        return res.type("application/vnd.apple.mpegurl").send(text);
      }
      // Only media/artwork/text subtitles can be served through the authenticated proxy.
      if (
        !/^(?:video\/|audio\/|image\/(?:png|jpeg|jpg|webp|gif|avif)(?:;|$)|application\/(?:octet-stream|x-subrip|mp4)(?:;|$)|text\/(?:vtt|plain)(?:;|$))/i.test(
          contentType,
        )
      ) {
        upstream.destroy();
        throw providerError(
          "The provider returned an unsupported media response.",
          502,
        );
      }
      // A segment (or key) of a playlist was asked for: that playlist's viewer is past start-up.
      if (item.hlsChild) {
        const parent = resources.get(item.parentToken);
        if (parent && !parent.segmentsStarted) {
          parent.segmentsStarted = true;
          parent.manifest = undefined;
        }
      }
      const totalMatch = /^bytes \d+-\d+\/(\d+)$/.exec(String(upstream.headers['content-range'] || ''));
      const total = totalMatch?.[1] || (upstream.statusCode === 200 ? upstream.headers['content-length'] : undefined);
      // Providers may issue a fresh signed redirect for every range request.
      // Bind track selection to the owned source and file validators, rather
      // than its temporary transport URL, so probing and playback agree.
      if (total && /^\d+$/.test(String(total))) res.setHeader('X-Csp-Representation-Id', representationId(req.params.token, item, total, upstream.headers));
      res.status(upstream.statusCode).setHeader("Content-Type", contentType);
      for (const name of ["content-length", "content-range", "accept-ranges"])
        if (upstream.headers[name]) res.setHeader(name, upstream.headers[name]);
      if (req.method === "HEAD") {
        upstream.destroy();
        return res.end();
      }
      const began = Date.now();
      if (stream) carries(stream, res, upstream, ...(item !== stream ? [] : item.film ? ["error"] : ["end", "error"]));
      res.once("close", () => upstream.destroy());
      upstream.once("error", () => {
        // Its viewer is still there, so it was the provider that broke off.
        if (item.film && !res.destroyed && !controller.signal.aborted) cutOff(item.film, began);
        res.destroy();
      });
      // Runs before the first bytes, and the headers with them, are passed on.
      if (item.kind === "artwork") upstream.once("data", (chunk) => {
        if (!startsLikePicture(chunk)) return artworkMissing(req.params.token);
        artworkArrived(req);
        // Without a length a picture that was cut off looks complete: ask for it every time.
        const whole = upstream.statusCode === 200 && (upstream.headers["content-length"] || upstream.headers["transfer-encoding"]);
        if (whole && !isLiveStill(item.url))
          res.set({ "Cache-Control": KEEP_PICTURE, ETag: pictureTag(upstream.headers) });
      });
      upstream.pipe(res);
    } catch (error) {
      if (item?.kind === "artwork" && error.status === 502 && !controller.signal.aborted && !res.headersSent)
        return noArtwork();
      next(error);
    }
  }
  /** Relay one track of a YouTube live broadcast as a growing fragmented MP4 with no known length. */
  async function liveProxy(req, res, item, controller) {
    res.status(200).set({ "Content-Type": item.contentType || "video/mp4", "Cache-Control": "private, no-store" });
    if (req.method === "HEAD") return res.end();
    let started = false;
    try {
      for await (const chunk of item.live.session.read(item.live.track, controller.signal)) {
        started = true;
        if (!res.write(chunk)) await room(res);
        if (res.destroyed) return;
      }
      res.end();
    } catch (error) {
      if (controller.signal.aborted || res.destroyed) return;
      if (!started && !res.headersSent) return res.status(502).json({ error: "YouTube did not deliver the live stream." });
      res.destroy(error);
    }
  }
  /** Serve a track that is still being written on the server (a YouTube SABR spool) by byte range. */
  async function spoolProxy(req, res, item, controller) {
    const spool = item.spool;
    item.touch?.();
    let layout;
    try {
      layout = await Promise.race([spool.ready(controller.signal), delay(30000, undefined, { signal: controller.signal }).then(() => null)]);
    } catch {
      if (controller.signal.aborted) return;
      return res.status(502).json({ error: "YouTube stopped the adaptive stream before it started." });
    }
    if (!layout) return res.status(504).json({ error: "YouTube's adaptive stream did not start in time." });
    const total = layout.total;
    const requested = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ""));
    const start = requested ? Number(requested[1]) : 0;
    const end = requested && requested[2] !== "" ? Math.min(Number(requested[2]), total - 1) : total - 1;
    if (start >= total || start > end) return res.status(416).set("Content-Range", `bytes */${total}`).end();
    res.setHeader('X-Csp-Representation-Id', 'mr1_' + createHash('sha256').update(`tesplay-sabr-v1\0${req.params.token}\0${spool.file}\0${total}`).digest('base64url'));
    res.status(requested ? 206 : 200).set({ "Content-Type": item.contentType || "video/mp4", "Accept-Ranges": "bytes", "Cache-Control": "private, no-store", "Content-Length": String(end - start + 1), ...(requested ? { "Content-Range": `bytes ${start}-${end}/${total}` } : {}) });
    if (req.method === "HEAD") return res.end();
    try {
      for await (const chunk of spool.read(controller.signal, start, end)) {
        if (!res.write(chunk)) await room(res);
        if (res.destroyed) return;
      }
      res.end();
    } catch (error) {
      if (controller.signal.aborted || res.destroyed) return;
      res.destroy(error);
    }
  }
  // How long an opened film waits for its player: to ask for the index, and then to play on from it.
  const OPENING_WAIT_MS = ctx.openingWaitMs ?? 20000;
  /** How long the transcoder may take to say that it is there. */
  const HEALTH_MS = 8000;
  const versionKey = randomBytes(32);
  /**
   * Starts reading a film's index at the provider (see film-opening.js) while the answer that
   * carries its address travels to the player, which asks for it next. A film played from the
   * beginning also keeps that provider connection, which stands just before the first pictures.
   *
   * With `facts`, what is in the film is read on the way: `header` resolves as soon as that is
   * known and `index` when all of it has been read, both to null when the file does not say.
   * `close()` resolves when the provider's connection is closed. `failed` is called when the file cannot be opened.
   */
  function openFilm({ url, headers, allowedPrivateHosts, fromStart, failed, facts = false }, answer) {
    if (answer?.destroyed) return null;
    const controller = new AbortController(), pieces = new PassThrough();
    // Until it has an address, nobody owns the reading but the request that began it.
    let timer, owner = {}, attached = false, connection = null, tellHeader;
    const opening = {
      pieces, rest: null, header: facts ? new Promise((resolve) => { tellHeader = resolve; }) : null,
      wait() { clearTimeout(timer); timer = setTimeout(opening.close, OPENING_WAIT_MS); timer.unref?.(); },
      hold() { clearTimeout(timer); },
      close() {
        clearTimeout(timer); controller.abort(); owner.controllers?.delete(controller); if (owner.opening === opening) owner.opening = null;
        return opening.index.then(() => connection && !connection.closed ? new Promise((resolve) => connection.once("close", resolve)) : undefined)
          .then(() => { if (!attached) closeIdle(owner, idleSockets()); });
      },
      attach(item) {
        for (const socket of owner.sockets ?? []) socketKeeper(item)(socket);
        owner = item; attached = true;
        if (controller.signal.aborted) return;
        item.opening = opening;
        (item.controllers ??= new Set()).add(controller);
      },
    };
    controller.signal.addEventListener("abort", () => opening.close(), { once: true });
    // The viewer left before the player knew the address.
    answer?.once("close", () => { if (!answer.writableFinished) controller.abort(); });
    const open = async (from) => {
      let upstream = null;
      for (const pause of [...RETRY_MS, null]) {
        try {
          upstream = connection = await requestRemote(url, {
            headers: { ...headers, Range: `bytes=${from}-` }, allowedPrivateHosts,
            timeout: 45000, signal: controller.signal, onSocket: (socket) => socketKeeper(owner)(socket),
          });
          upstream.on("error", () => {});
        } catch (error) { if (pause === null || controller.signal.aborted) throw error; upstream = null; }
        if (pause === null || upstream && !PASSING.includes(upstream.statusCode)) break;
        upstream?.destroy();
        await delay(pause, undefined, { signal: controller.signal });
      }
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(upstream.headers["content-range"] || ""));
      const type = String(upstream.headers["content-type"] || "application/octet-stream"), total = Number(range?.[3]);
      if (upstream.statusCode !== 206 || Number(range?.[1]) !== from || Number(range[2]) !== total - 1 || !MEDIA_TYPE.test(type)) {
        upstream.destroy();
        throw providerError("The provider did not send this film by range.", 502);
      }
      const { etag, "last-modified": modified } = upstream.headers;
      // The same file keeps its version when it is opened again under another ticket.
      const version = createHmac("sha256", versionKey).update([url, total, etag, modified].join("\0")).digest("base64url");
      return { total, type, upstream, version, identity: version, headers: { etag, "last-modified": modified }, body: upstream.iterator({ destroyOnReturn: false }), close: () => upstream.destroy() };
    };
    let opened = false;
    opening.about = new Promise((resolve) => {
      opening.index = readFilmOpening(async (from) => {
        const connection = await open(from);
        opened = true;
        resolve(connection);
        return connection;
      }, (position, bytes) => { for (const part of frame(position, bytes)) pieces.write(part); }, { header: tellHeader }).then(async ({ starts, cues, rest }) => {
        if (starts) for (const part of frame(-1, Buffer.from(JSON.stringify(starts)))) pieces.write(part);
        if (rest && fromStart && !controller.signal.aborted) {
          await rest.iterator.return();
          opening.rest = { ...rest.connection, at: rest.at };
        } else rest?.connection.close();
        return { starts, cues };
      }).catch(() => { if (!opened && !controller.signal.aborted) failed?.(); return null; }).finally(() => { resolve(null); tellHeader?.(null); pieces.end(); });
    });
    opening.wait();
    return opening;
  }
  /**
   * Sends the player the index as openFilm reads it: a description, then the pieces. Only the
   * description when the player has kept this version, and no content when there is no index.
   */
  async function sendOpening(req, res, item) {
    const opening = item.opening, pieces = opening?.pieces;
    if (pieces) opening.pieces = null;
    const found = pieces ? await opening.about : null;
    if (!found || item.opening !== opening) return res.status(204).end();
    const about = { total: found.total, type: found.type, id: representationId(req.params.token, item, found.total, found.headers), version: found.version };
    opening.hold();
    // The player still has this very file's index, from its details or an earlier viewing.
    if (req.query.opening === about.version) { opening.close(); return res.json(about); }
    const description = Buffer.from(JSON.stringify(about)), length = Buffer.alloc(4);
    length.writeUInt32BE(description.length);
    // An index is mostly tables of slowly rising numbers: about a quarter of it is left.
    const accepted = String(req.headers["accept-encoding"] || "");
    const encoding = /\bbr\b/.test(accepted) ? "br" : /\bgzip\b/.test(accepted) ? "gzip" : null;
    const packed = encoding === "br" ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }) : encoding ? createGzip({ level: 5 }) : new PassThrough();
    packed.write(length); packed.write(description);
    res.vary("Accept-Encoding");
    if (encoding) res.setHeader("Content-Encoding", encoding);
    res.type("application/x-tesplay-opening");
    await pipeline(pieces, packed, res).catch(opening.close);
    if (item.opening !== opening) return;
    if (opening.rest) opening.wait(); else opening.close();
  }
  /** Plays on from the connection openFilm left open, when that is exactly where the player reads next. */
  function resumeFromOpening(req, res, item) {
    const { rest, close } = item.opening;
    if (!rest || rest.upstream.destroyed || req.method === "HEAD" || req.headers.range !== `bytes=${rest.at}-`) {
      // The player reads elsewhere, and many providers allow one connection at a time.
      close();
      return false;
    }
    item.opening.hold();
    // From here it is a read like any other: one elsewhere in the film does not end it.
    item.opening = null;
    res.once("close", close);
    readsBefore(item.film, res, () => rest.upstream);
    if (item.chosen) carries(item, res, rest.upstream, "error");
    rest.upstream.once("error", () => res.destroy());
    res.status(206).set({ "Content-Type": rest.type, "Accept-Ranges": "bytes", "Content-Range": `bytes ${rest.at}-${rest.total - 1}/${rest.total}`, "Content-Length": String(rest.total - rest.at), "X-Csp-Representation-Id": representationId(req.params.token, item, rest.total, rest.headers) });
    rest.upstream.pipe(res);
    return true;
  }
  const MEDIA_TYPE = /^(?:video\/|audio\/|application\/(?:octet-stream|mp4)(?:;|$))/i;
  /**
   * Fetch the first bytes of a chunked resource as soon as it is registered. The player asks for
   * them a round trip later (the playback answer travels to the browser, the engine starts up);
   * by then they are in memory and the pooled connection to the media host is already open.
   */
  /**
   * The opening bytes of a YouTube track, fetched while the playback answer travels
   * to the player. They are handed out as they arrive (see chunkedProxy), so the
   * player's first read does not wait for the whole prefetch.
   */
  function prefetchHead(item) {
    const bytes = Math.max(64 * 1024, Number(item.prefetchBytes));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    timer.unref?.();
    const head = { buffer: null, size: 0, limit: 0, total: 0, done: false, contentType: "", etag: "", lastModified: "" };
    let wake = null;
    const notify = () => { const pending = wake; wake = null; pending?.(); };
    head.progress = () => new Promise((resolve) => { const previous = wake; wake = () => { previous?.(); resolve(); }; });
    const ready = (async () => {
      const { response, chunks } = await openSteadyRange(item.url, {
        headers: item.headers, from: 0, to: bytes - 1, allowedPrivateHosts: item.allowedPrivateHosts, signal: controller.signal,
      });
      const match = /^bytes 0-(\d+)\/(\d+)$/.exec(String(response.headers["content-range"] || ""));
      const contentType = String(response.headers["content-type"] || "");
      if (!chunks || !match || !MEDIA_TYPE.test(contentType)) {
        response.resume();
        if (response.statusCode === 403) item.onRefused?.();
        return null;
      }
      Object.assign(head, { total: Number(match[2]), limit: Number(match[1]) + 1, contentType, etag: response.headers.etag || "", lastModified: response.headers["last-modified"] || "" });
      head.buffer = Buffer.allocUnsafe(head.limit);
      (async () => {
        try {
          for await (const chunk of chunks) {
            const taken = Math.min(chunk.length, head.limit - head.size);
            chunk.copy(head.buffer, head.size, 0, taken);
            head.size += taken;
            notify();
          }
        } catch { /* Readers fetch whatever the head did not get. */ }
        head.done = true; clearTimeout(timer); notify();
      })();
      return head;
    })().catch(() => { head.done = true; clearTimeout(timer); notify(); return null; });
    // Only the opening reads need it; do not hold media in memory for the life of the link.
    setTimeout(() => { if (item.head === ready) item.head = null; }, 120000).unref?.();
    return ready;
  }
  /**
   * Serve one client range as a sequence of bounded upstream range requests.
   * YouTube's videoplayback hosts refuse open-ended or multi-megabyte ranges,
   * while the engine's UrlSource asks for "bytes=N-"; the proxy bridges the two.
   */
  async function chunkedProxy(req, res, item, headers, controller) {
    const chunkBytes = Math.max(64 * 1024, Number(item.chunkBytes));
    const requested = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || "bytes=0-"));
    if (!requested) return res.status(416).set("Content-Range", `bytes */${item.size || "*"}`).end();
    const start = Number(requested[1]);
    const requestedEnd = requested[2] === "" ? undefined : Number(requested[2]);
    let total = item.size;
    let position = start;
    let written = false;
    const begin = (contentType, etag, lastModified) => {
      const end = Math.min(requestedEnd ?? total - 1, total - 1);
      res.setHeader('X-Csp-Representation-Id', representationId(req.params.token, item, total, { etag, 'last-modified': lastModified }));
      res.status(206).set({ "Content-Type": contentType, "Accept-Ranges": "bytes", "Content-Range": `bytes ${start}-${end}/${total}`, "Content-Length": String(end - start + 1) });
      if (req.method === "HEAD") { res.end(); return false; }
      written = true;
      return true;
    };
    const head = item.head ? await item.head : null;
    if (head && start < head.limit) {
      total = head.total;
      item.size = total;
      if (start >= total) return res.status(416).set("Content-Range", `bytes */${total}`).end();
      if (!begin(head.contentType, head.etag, head.lastModified)) return;
      const stop = Math.min(requestedEnd ?? total - 1, total - 1);
      // Send the opening bytes as they arrive; whatever the head does not cover is fetched below.
      while (position <= stop && position < head.limit && !controller.signal.aborted) {
        if (head.size > position) {
          const last = Math.min(stop, head.size - 1);
          if (!res.write(head.buffer.subarray(position, last + 1))) await room(res);
          if (res.destroyed) return;
          position = last + 1;
          continue;
        }
        if (head.done) break;
        await head.progress();
      }
      if (position > stop) return res.end();
    }
    const fetchChunk = (from, to) => openSteadyRange(item.url, {
      headers, from, to, allowedPrivateHosts: item.allowedPrivateHosts, signal: controller.signal,
    });
    while (!controller.signal.aborted) {
      if (total !== undefined && start >= total) return res.status(416).set("Content-Range", `bytes */${total}`).end();
      const last = Math.min(position + chunkBytes - 1, ...[requestedEnd, total === undefined ? undefined : total - 1].filter(n => n !== undefined));
      let upstream, chunks;
      try {
        ({ response: upstream, chunks } = await fetchChunk(position, last));
      } catch (error) {
        if (controller.signal.aborted) { if (!res.headersSent) res.destroy(); return; }
        throw error;
      }
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(upstream.headers["content-range"] || ""));
      if (upstream.statusCode !== 206 || !match || !chunks) {
        upstream.resume();
        const refused = upstream.statusCode === 403 && item.onRefused;
        if (refused) { item.onRefused(); item.refusedAt ??= Date.now(); }
        if (written) { res.destroy(); return; }
        if (upstream.statusCode === 416) return res.status(416).set("Content-Range", `bytes */${total || "*"}`).end();
        // An address that worked and is now refused again and again has expired. Told so, the player opens the
        // video with a new one instead of asking for this one until it gives up.
        const expired = refused && item.size !== undefined && Date.now() - item.refusedAt > REFUSED_FOR_MS;
        return res.status(expired ? 410 : 502).json({ error: `Media provider returned HTTP ${upstream.statusCode}.` });
      }
      item.refusedAt = undefined;
      total = Number(match[3]);
      item.size = total;
      const chunkEnd = Number(match[2]);
      if (!written) {
        const contentType = String(upstream.headers["content-type"] || "application/octet-stream");
        if (!MEDIA_TYPE.test(contentType)) {
          upstream.destroy();
          throw providerError("The provider returned an unsupported media response.", 502);
        }
        if (!begin(contentType, upstream.headers.etag, upstream.headers['last-modified'])) { upstream.destroy(); return; }
      }
      const onAbort = () => upstream.destroy();
      controller.signal.addEventListener("abort", onAbort, { once: true });
      try {
        for await (const chunk of chunks) {
          if (!res.write(chunk)) await room(res);
          if (res.destroyed) return;
        }
      } catch (error) {
        // The engine cancels range reads routinely once it has what it needs.
        if (controller.signal.aborted || res.destroyed) return;
        res.destroy(error);
        return;
      } finally {
        controller.signal.removeEventListener("abort", onAbort);
      }
      position = chunkEnd + 1;
      if (position > Math.min(requestedEnd ?? total - 1, total - 1)) return res.end();
    }
  }
  /** Ends a stream: its provider connections are closed at once and its tickets no longer work. */
  function release(req, token) {
    const item = resources.get(token);
    if (!item) return;
    if (item.userId !== req.user.id || item.profileId !== ctx.getProfileId(req))
      throw providerError("This stream belongs to another viewer.", 403);
    const idle = idleSockets();
    const pending = [token], visited = new Set();
    while (pending.length) {
      const id = pending.pop();
      if (visited.has(id)) continue;
      visited.add(id);
      const resource = resources.get(id);
      if (!resource || resource.userId !== req.user.id || resource.profileId !== item.profileId) continue;
      for (const child of resource.children?.values() || []) pending.push(child.slice('/api/media/'.length));
      for (const active of resource.controllers || []) active.abort();
      resource.relay?.end();
      closeIdle(resource, idle);
      streams.closed(resource);
      resources.delete(id);
    }
  }
  function releaseHandler(req, res, next) {
    try {
      release(req, req.params.token);
      res.json({ released: true });
    } catch (error) { next(error); }
  }
  /**
   * Asks the transcoder for a conversion. Its answer carries the converted stream.
   * A passed-through picture is asked for by the time of its keyframe, and FFmpeg looks for one a
   * little before the time it is given, so without the addition it began at the keyframe before.
   */
  const askForConversion = (item, signal, paused) => requestRemote(transcoder.endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${transcoder.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      url: item.url,
      ...(item.camera ? { camera: true } : {}),
      ...(item.transcodeHeight ? { height: item.transcodeHeight } : {}),
      ...(item.recording ? { recording: true, skip: item.skip, viewer: item.viewer } : {}),
      ...(item.remux === "vod" ? { mode: "vod", start: item.transcodeStart > 0 && item.transcodeCopyVideo ? +(item.transcodeStart + FFMPEG_EARLY + 0.003).toFixed(3) : item.transcodeStart || 0,
        ...(item.transcodeFps ? { fps: item.transcodeFps } : {}),
        ...(item.transcodeCopyVideo ? { copyVideo: true } : {}), ...(item.transcodeHdr ? { hdr: item.transcodeHdr } : {}),
        ...(item.transcodeInput ? { input: item.transcodeInput } : {}), ...(item.viewer ? { viewer: item.viewer } : {}) } : {}),
    }),
    allowedPrivateHosts: transcoder.allowedPrivateHosts, connectHost: transcoder.connectHost,
    timeout: 60000, signal, paused, onSocket: socketKeeper(item),
  });
  /** Why the transcoder was not reached. */
  function unreachable(error) {
    // Pangolin answers a resource that still requires its login with a redirect to the sign-in page.
    if (/authentication redirect/i.test(error?.message || ""))
      return `${transcoder.host} redirected TesPlay to a sign-in page. Turn off the Pangolin login (authentication) for that resource.`;
    const detail = error?.networkCode || String(error?.message || "").replace(/\.$/, "");
    transcoderSeen = null;
    return `TesPlay cannot reach the transcoder at ${transcoder.host}${transcoder.connectHost ? ` through ${transcoder.connectHost}` : ""}${detail ? ` (${detail})` : ""}. Check TRANSCODER_URL, the Pangolin resource and that the transcoder is running. If Pangolin runs on this same server, set TRANSCODER_CONNECT_HOST.`;
  }
  /** Why the transcoder does not convert, or null when its answer is a converted stream. */
  async function refusalOf(converted) {
    const status = converted.statusCode;
    if (status >= 400) {
      let reason = "";
      try { reason = String(JSON.parse(await readBody(converted, 4096)).error || ""); } catch { converted.destroy(); }
      if (status === 401 && !reason.includes("token")) reason = "";
      return reason || (status === 401 || status === 403
        ? `the transcoder at ${transcoder.host} refused TesPlay (HTTP ${status}). Turn off the Pangolin login for that resource.`
        : `the transcoder at ${transcoder.host} returned HTTP ${status}.`);
    }
    // A login page instead of video: the Pangolin resource still asks for sign-in.
    if (/^video\/mp2t\b/i.test(String(converted.headers["content-type"] || ""))) return null;
    converted.destroy();
    return `${transcoder.host} answered with a web page instead of video. Turn off the Pangolin login for that resource and check that it points at the transcoder.`;
  }
  const FAILS_AT_ONCE_MS = 5000;
  /**
   * A transcoder that knows no excerpts opens a film only once. Where one connection at a time is allowed, the
   * one that was just closed here may still count then: when it fails at once, it is asked again a little later.
   */
  async function convert(item, signal, paused) {
    const patient = item.remux !== "vod" || (await transcoderState()).excerpts;
    for (const pause of patient ? [null] : [500, 1000, null]) {
      const asked = Date.now(), converted = await askForConversion(item, signal, paused);
      if (pause === null || converted.statusCode !== 502 || Date.now() - asked > FAILS_AT_ONCE_MS) return converted;
      converted.resume();
      await delay(pause, undefined, { signal });
    }
  }
  /** How much of a conversion waits here for its player. */
  const AHEAD_BYTES = 2 * 1024 * 1024;
  // The conversion each viewer watches, by title: going to another place in it starts a new one.
  const viewing = new Map();
  // The conversions that no player has asked for yet, by what ends them, with the browser and the account each is for.
  const ahead = new Map();
  /**
   * Asks for a conversion while the answer that carries its address travels to the player, and
   * keeps what comes until the player asks for it. One nobody asks for is ended.
   */
  function convertAhead(item, answer, session) {
    if (answer?.destroyed) return;
    const controller = new AbortController(), body = new PassThrough({ highWaterMark: AHEAD_BYTES }), end = () => controller.abort();
    const timer = setTimeout(end, OPENING_WAIT_MS);
    timer.unref?.();
    (item.controllers ??= new Set()).add(controller);
    ahead.set(end, { session, connectionId: item.connectionId });
    answer?.once("close", () => { if (!answer.writableFinished) end(); });
    controller.signal.addEventListener("abort", () => { clearTimeout(timer); ahead.delete(end); item.controllers.delete(controller); item.conversion = null; }, { once: true });
    let paused = () => true;
    const response = convert(item, controller.signal, () => paused()).then((converted) => {
      if (converted.statusCode < 400) {
        converted.once("error", (error) => body.destroy(error));
        converted.pipe(body);
      }
      return { converted, body };
    });
    response.catch(() => {});
    body.on("error", () => {});
    item.conversion = {
      take(signal, held) {
        clearTimeout(timer); ahead.delete(end); paused = held;
        item.conversion = null;
        signal.addEventListener("abort", end, { once: true });
        return response;
      },
    };
  }
  /**
   * Something is opened in this browser: a conversion that waits for its player there is not wanted any
   * more, and gives its connection back before the provider is asked for anything else.
   */
  function endWaiting(req, connection) {
    const here = ({ session, connectionId }) => session === req.session?.id && connectionId === connection.id;
    // One whose player is about to leave has no other to wait for.
    for (const [relay, whose] of relays) if (here(whose)) { if (relay.attached) whose.waits = 0; else relay.end(); }
    for (const [end, whose] of ahead) if (here(whose)) end();
  }
  /** Ends the conversion this viewer watches of this title, as another one follows. */
  function endConversion(viewer) {
    const item = viewing.get(viewer), running = [...item?.controllers ?? []];
    viewing.delete(viewer);
    for (const controller of running) controller.abort();
    item?.relay?.end();
  }
  /** A recording waits so long for its next player: a jump closes one and opens another. */
  const NEXT_PLAYER_MS = 5000;
  /**
   * Plays the past programme `name`, of the time from `start` to `end`, from its second `from`: out of the recording that
   * this screen has open, when it still has that place, or else out of the provider's archive, which `address` gives for so
   * many minutes from a time on. With a `height` the picture is converted to that (car mode). Resolves when it has begun,
   * with the address for the player and the second it begins at.
   */
  async function playRecording(req, connection, { name, start, end, from, height = null, address, allowedPrivateHosts, chosen }) {
    const { account, screen } = viewerOf(req, connection), where = [account, screen, ctx.getProfileId(req)].join("\n"), title = `${account}\n${name}`;
    const open = recordings.get(where), same = open?.title === title;
    // Whoever has left again meanwhile gets nothing opened, and what another player reads goes on.
    const gone = () => { if (req.res?.destroyed || (recordings.get(where) ?? open) !== open) throw providerError("This recording was closed.", 410); };
    let place = null;
    gone();
    if (same && open.height === height) {
      // The player that is open is done with: it would only stop what is read up to the new place.
      const moving = open.moving = {};
      try { place = await open.recording.reach(from); } finally { if (open.moving === moving) open.moving = null; }
      gone();
    }
    // The seconds of the player that is open are not the programme's when something was missing before.
    if (!place && same) from = Math.min(open.recording.placeOf(from), end - start - 5);
    // The provider's connection is given back before it is asked for another.
    if (!place) { open?.recording.end(); endWaiting(req, connection); }
    const url = register(req, connection, { kind: "video", recording: true, chosen }), token = url.slice("/api/media/".length), ticket = resources.get(token);
    /** What this screen has open, the ticket its player reads it with, and how long it waits for another when that is closed. */
    const own = place ? open : { title, height, recording: null, ticket: null, session: req.session?.id, connectionId: connection.id, waits: NEXT_PLAYER_MS, timer: null };
    clearTimeout(own.timer); own.timer = null; own.ticket = ticket;
    const base = place?.byte ?? 0;
    ticket.relay = {
      attach: (byte, res) => own.ticket === ticket && !own.moving && own.recording.relay.attach(base + byte, res),
      end() { if (own.ticket === ticket) own.timer ??= setTimeout(own.recording.end, own.waits); },
    };
    if (place) return { url, seconds: place.seconds };
    const known = archives.get(title) ?? {};
    archives.delete(title); archives.set(title, known);
    if (archives.size > 200) archives.delete(archives.keys().next().value);
    async function ask({ second, minutes, byte, wanted, signal, paused }) {
      // Somebody else has the account's stream by now: asking again would end theirs.
      const stays = streams.stays(own.ticket), url = address(start + second, minutes);
      if (stays) throw Object.assign(providerError(stays, 409), { code: STREAM_TAKEN });
      if (!height) return requestRemote(url, { headers: byte ? { Range: `bytes=${byte}-` } : {}, allowedPrivateHosts, timeout: 45000, signal, paused, onSocket: socketKeeper(own.ticket) });
      let converted;
      try { converted = await askForConversion({ url, transcodeHeight: height, recording: true, skip: Math.max(0, Math.floor(wanted - second)), viewer: createHash("sha256").update(where).digest("base64url") }, signal, paused); }
      catch (error) { signal.throwIfAborted(); throw providerError(`Car mode is unavailable: ${unreachable(error)}`, 502); }
      // The archive holds nothing more from there on.
      if (converted.statusCode === 204) { converted.resume(); throw Object.assign(providerError("There is nothing to convert.", 502), { refused: 404 }); }
      const refusal = await refusalOf(converted);
      if (refusal) throw Object.assign(providerError(`Car mode is unavailable: ${refusal}`, converted.statusCode === 503 ? 503 : 502), { refused: Number(/^Media provider returned HTTP (\d+)/.exec(refusal)?.[1]) });
      return converted;
    }
    const recording = own.recording = openRecording({
      ask, start, end, from, known, converted: !!height, wait: ctx.conversionWaitMs,
      opened: () => streams.opened(own.ticket), served: () => streams.served(own.ticket),
      broken: () => { streams.seen(own.ticket); return streams.ended(own.ticket); },
      closed: () => { clearTimeout(own.timer); relays.delete(recording.relay); if (recordings.get(where) === own) recordings.delete(where); },
    });
    recordings.set(where, own);
    relays.set(recording.relay, own);
    req.res?.once("close", () => { if (!req.res.writableFinished) recording.end(); });
    try { return { url, seconds: (await recording.ready).seconds }; }
    catch (error) { release(req, token); recording.end(); throw error; }
  }
  /**
   * Whether the transcoder is there, asked at most every half minute: `up` is false when nothing
   * answers, null when what answers is not the transcoder, such as a sign-in page. `excerpts` says that
   * it can convert a film from the header TesPlay read (see film-excerpt.js).
   */
  let transcoderSeen = null;
  function transcoderState() {
    if (!transcoder) return Promise.resolve({ up: false });
    if (transcoderSeen && Date.now() < transcoderSeen.until) return transcoderSeen.state;
    const seen = transcoderSeen = { until: Infinity, state: null };
    seen.state = requestRemote(transcoder.healthEndpoint, {
      allowedPrivateHosts: transcoder.allowedPrivateHosts, connectHost: transcoder.connectHost,
      timeout: HEALTH_MS, signal: AbortSignal.timeout(HEALTH_MS),
    }).then(async (response) => {
      const text = await readBody(response, 64 * 1024);
      if ([502, 503, 504].includes(response.statusCode)) return { up: false };
      try { const said = JSON.parse(text); return { up: response.statusCode === 200 && said.ok === true || null, excerpts: said.excerpts === true, cameras: said.cameras === true }; } catch { return { up: null }; }
    }).catch(() => ({ up: false })).then((state) => { seen.until = Date.now() + (state.up ? 30_000 : 10_000); return state; });
    return seen.state;
  }
  /** A still picture of a camera at home (see cameras.js), which only the transcoder can reach. */
  async function cameraStill(body, signal) {
    if (!transcoder) throw providerError("Cameras need the transcoder, which is not configured on the server.", 503);
    const response = await requestRemote(transcoder.stillEndpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${transcoder.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      allowedPrivateHosts: transcoder.allowedPrivateHosts, connectHost: transcoder.connectHost, timeout: 40000, signal,
    });
    if (response.statusCode === 200 && /^image\/jpeg\b/i.test(String(response.headers["content-type"] || ""))) return readBytes(response, 4 * 1024 * 1024);
    let reason = "";
    try { reason = String(JSON.parse(await readBody(response, 4096)).error || ""); } catch { response.destroy(); }
    throw providerError(reason || "The transcoder gave no picture.", 502);
  }
  /** Asks Home Assistant, which only the transcoder can reach (see home-assistant.js). */
  async function homeAssistant(body, signal) {
    if (!transcoder) throw providerError("Home Assistant needs the transcoder, which is not configured on the server.", 503);
    let response;
    try {
      response = await requestRemote(transcoder.homeEndpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${transcoder.token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        allowedPrivateHosts: transcoder.allowedPrivateHosts, connectHost: transcoder.connectHost, timeout: 20000, signal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw providerError(body.action ? "The transcoder at home did not answer. Look at the camera before you try again." : "The transcoder at home does not answer.", 502);
    }
    let said = null;
    try { said = JSON.parse(await readBody(response, 4 * 1024 * 1024)); } catch { response.destroy(); }
    if (response.statusCode === 200 && said) return said;
    // One from before this only says that it does not know the address.
    if (response.statusCode === 404 && said?.error === "Not found") throw providerError("The transcoder is from before TesPlay knew Home Assistant. Rebuild it from the newest version.", 503);
    throw providerError(String(said?.error || "The transcoder gave no answer from Home Assistant."), response.statusCode === 400 ? 400 : 502);
  }
  /** Asks the transcoder what an IPTV movie or episode contains (codecs, duration). */
  async function probeTitle(url) {
    if (!transcoder) return null;
    const response = await requestRemote(transcoder.probeEndpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${transcoder.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
      allowedPrivateHosts: transcoder.allowedPrivateHosts, connectHost: transcoder.connectHost,
      timeout: 40000,
    });
    const text = await readBody(response, 64 * 1024);
    if (response.statusCode !== 200) throw providerError("The transcoder could not read this title.", 502);
    return JSON.parse(text);
  }
  /**
   * Where a passed-through picture begins for a position: the keyframe at or before
   * it. Null when the transcoder cannot say; playback then starts as asked. From a
   * provider that sends no ranges that is the film's beginning, however far away:
   * the conversion cannot start anywhere else either.
   */
  async function keyframeBefore(url, seconds) {
    if (!transcoder) return null;
    try {
      const response = await requestRemote(transcoder.probeEndpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${transcoder.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ url, keyframeBefore: seconds }),
        allowedPrivateHosts: transcoder.allowedPrivateHosts, connectHost: transcoder.connectHost,
        timeout: 15000,
      });
      const text = await readBody(response, 64 * 1024);
      const landed = response.statusCode === 200 ? JSON.parse(text).keyframeSeconds : null;
      return typeof landed === "number" && landed >= 0 && landed <= seconds + 0.5 ? landed : null;
    } catch { return null; }
  }
  /** Why this screen must not go on by itself on this account, or null when it may. */
  const takenFrom = (req, connection) => connection.type === "xtream" ? streams.taken(viewerOf(req, connection)) : null;
  /** The details of a film are asked for: that opens it, too. */
  const looksInto = (req, connection) => streams.looked(viewerOf(req, connection));
  /** With somebody watching on another screen it matters how many streams the account allows: `ask` the provider, now and then. */
  const learnLimit = (req, connection, ask) => {
    const viewer = viewerOf(req, connection);
    if (streams.unsure(viewer)) ask().then((count) => streams.allows(viewer, count), () => { /* It shows, too. */ });
  };
  /** Whether someone is watching: something is being relayed, or was a moment ago (a channel comes in pieces). */
  const watching = (withinMs = 60_000) => relaying > 0 || Date.now() - relayedAt < withinMs;
  const liveStart = (req, res, playback, asStream) => sendLiveStart(req, res, playback, handler, LIVE_START_SEGMENTS, asStream);
  /** Ends what goes on without a player: recordings and conversions that wait for theirs, and would ask the provider again. */
  const close = () => { for (const relay of [...relays.keys()]) relay.end(); for (const end of [...ahead.keys()]) end(); };
  return { register, handler, release, releaseHandler, close, liveStart, playRecording, openFilm, endConversion, endWaiting, transcoderState, cameraStill, homeAssistant, probeTitle, keyframeBefore, watching, looksInto, takenFrom, learnLimit, carModeAvailable: !!transcoder };
}
