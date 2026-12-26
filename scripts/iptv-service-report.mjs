#!/usr/bin/env node
// Measures how an IPTV (Xtream) provider behaves, seen from this server: its lists, its live
// channels as HLS and as a continuous stream, what its channels keep for catch-up, its films'
// formats and its programme guide. The numbers show which TesPlay settings suit it. Never prints
// the provider address, username or password, and never opens more than one stream at a time.
//
//   docker exec tesplay node --no-warnings scripts/iptv-service-report.mjs [channels] [films]
//
// Reads the database read-only; changes nothing. Takes three to five minutes. Stop watching IPTV
// while it runs: many accounts allow a single connection.
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import http from "node:http";
import https from "node:https";
import { archiveDays, archivePath, providerClock } from "../server/catchup.js";
import { decryptJSON, loadEncryptionKey } from "../server/security.js";

const CHANNELS = Math.max(1, Math.min(20, Number(process.argv[2]) || 6)), FILMS = Math.max(1, Math.min(60, Number(process.argv[3]) || 16));
const dataDir = resolve(process.env.DATA_DIR || "data");
const key = loadEncryptionKey(dataDir, process.env.ENCRYPTION_KEY);
const db = new DatabaseSync(resolve(dataDir, "aperture.sqlite"), { readOnly: true });
const rows = db.prepare("SELECT id,user_id,name,encrypted_config FROM connections WHERE type='xtream'").all();
if (!rows.length) { console.log("No Xtream IPTV connection found."); process.exit(0); }

const pick = (list, n) => list.length <= n ? list : Array.from({ length: n }, (_, i) => list[Math.floor((i + 0.5) * list.length / n)]);
const ms = (value) => value == null ? "-" : `${Math.round(value)} ms`, mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;
const median = (list) => { const s = list.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
const percent = (part, all) => all ? `${Math.round(part * 100 / all)}%` : "-";
const tally = (list) => [...list.reduce((map, x) => map.set(x, (map.get(x) || 0) + 1), new Map())].sort((a, b) => b[1] - a[1]).map(([name, n]) => `${name} x${n}`).join(", ") || "-";
const pause = (time) => new Promise((done) => setTimeout(done, time));

/** One request, following redirects by hand: how many there were, when the answer and each byte came. */
async function get(url, { headers = {}, maxBytes = Infinity, maxMs = 60000 } = {}) {
  const started = performance.now(), out = { hops: 0, otherHost: false, status: 0, headers: {}, first: null, size: 0, done: null, chunks: [], marks: [] };
  let at = new URL(url);
  for (;;) {
    const from = at;
    const response = await new Promise((done, fail) => {
      const request = (at.protocol === "https:" ? https : http).get(at, { headers: { "User-Agent": "TesPlay/0.2", ...headers }, timeout: 20000 }, done);
      request.once("timeout", () => request.destroy(Object.assign(new Error("timeout"), { code: "TIMEOUT" })));
      request.once("error", fail);
    });
    if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location && out.hops < 6) {
      response.resume(); out.hops++; at = new URL(response.headers.location, at); if (at.host !== from.host) out.otherHost = true; continue;
    }
    out.status = response.statusCode; out.headers = response.headers; out.url = at.href; out.first = performance.now() - started;
    const timer = setTimeout(() => response.destroy(), maxMs);
    try {
      for await (const chunk of response) {
        out.size += chunk.length; out.chunks.push(chunk); out.marks.push([performance.now() - started, out.size]);
        if (out.size >= maxBytes) { response.destroy(); break; }
      }
    } catch { /* Stopped on purpose, or cut off: what arrived counts. */ }
    clearTimeout(timer); response.destroy();
    out.done = performance.now() - started;
    return out;
  }
}
const attempt = (url, options) => get(url, options).catch((error) => ({ failed: error.code || error.name, status: 0, chunks: [], marks: [], headers: {}, hops: 0 }));
const until = (answer, bytes) => answer.marks.find(([, size]) => size >= bytes)?.[0] ?? null;

/** What the first megabytes of a file or stream contain, read by ffprobe from memory. */
function probe(bytes) {
  return new Promise((done) => {
    const child = spawn(process.env.FFPROBE_PATH || "ffprobe", ["-v", "quiet", "-show_entries", "stream=codec_type,codec_name,height,avg_frame_rate,r_frame_rate,color_transfer,channels", "-of", "json", "pipe:0"], { stdio: ["pipe", "pipe", "ignore"] });
    let text = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    child.stdout.on("data", (chunk) => { text += chunk; });
    child.once("error", () => { clearTimeout(timer); done(null); });
    child.once("close", () => { clearTimeout(timer); try { done(JSON.parse(text).streams || []); } catch { done(null); } });
    child.stdin.on("error", () => {});
    child.stdin.end(bytes);
  });
}
const rate = (value) => { const [n, d] = String(value || "").split("/").map(Number); return d ? Math.round(n / d) : 0; };
function describe(streams) {
  const video = streams?.find((s) => s.codec_type === "video" && !["mjpeg", "png"].includes(s.codec_name)), sound = streams?.filter((s) => s.codec_type === "audio") || [];
  const fps = video ? rate(video.avg_frame_rate) || rate(video.r_frame_rate) : 0;
  return { video, sound, text: video ? `${video.codec_name} ${video.height}p${fps ? fps : ""}${["smpte2084", "arib-std-b67"].includes(video.color_transfer) ? " HDR" : ""} + ${sound.map((s) => `${s.codec_name}${s.channels ? ` ${s.channels}ch` : ""}`).join(", ") || "no sound"}` : "not readable" };
}
/** The time that is written in the first picture of a stream, in seconds; null when there is none. */
function firstTime(bytes) {
  let at = 0;
  while (at + 376 < bytes.length && !(bytes[at] === 0x47 && bytes[at + 188] === 0x47 && bytes[at + 376] === 0x47)) at++;
  for (; at + 188 <= bytes.length; at += 188) {
    const control = bytes[at + 3] >> 4 & 3, b = at + 4 + (control & 2 ? 1 + bytes[at + 4] : 0), t = b + 9;
    if (!(bytes[at + 1] & 0x40) || !(control & 1) || t + 5 > at + 188 || bytes.readUIntBE(b, 3) !== 1 || (bytes[b + 3] & 0xf0) !== 0xe0 || !(bytes[b + 7] & 0x80)) continue;
    return ((bytes[t] & 0x0e) * 2 ** 29 + (bytes[t + 1] << 22 | (bytes[t + 2] & 0xfe) << 14 | bytes[t + 3] << 7 | bytes[t + 4] >> 1)) / 90000;
  }
  return null;
}
/** The clock in a stream starts again after so many seconds. */
const CLOCK_ROUND = 2 ** 33 / 90000;
/** By how many seconds what an archive sends was shown before the time that was asked for, going by the clock in the channel's own stream; null when that has another clock. */
function timesOff(archive, asked, live, seen) {
  if (archive === null || live === null) return null;
  const off = ((live - archive - (seen - asked)) % CLOCK_ROUND + CLOCK_ROUND * 1.5) % CLOCK_ROUND - CLOCK_ROUND / 2;
  // An archive's minutes do not begin exactly with the clock's. What is off by hours is a time zone.
  return Math.abs(off) <= 180 ? 0 : Math.abs(off) < 15 * 3600 && Math.abs(off - Math.round(off / 1800) * 1800) <= 180 ? Math.round(off / 1800) * 1800 : null;
}
const hoursOff = (off) => `${Math.abs(off) / 3600} ${Math.abs(off) === 3600 ? "hour" : "hours"} ${off > 0 ? "earlier" : "later"}`;
const BROWSER_SOUND = ["aac", "mp3", "mp2", "opus", "flac", "vorbis"], DOLBY = ["ac3", "eac3"];

for (const row of rows) {
  const config = decryptJSON(row.encrypted_config, key, `${row.user_id}:${row.id}`);
  const base = new URL(config.url), root = base.pathname.replace(/\/?(?:player_api\.php)?$/, "/");
  const apiUrl = (action, params = {}) => { const u = new URL(base); u.pathname = root + "player_api.php"; u.search = new URLSearchParams({ username: config.username || "", password: config.password || "", ...(action ? { action } : {}), ...params }).toString(); return u.href; };
  const stream = (kind, id, extension) => { const u = new URL(base); u.search = ""; u.pathname = `${root}${kind}/${encodeURIComponent(config.username)}/${encodeURIComponent(config.password)}/${id}.${extension}`; return u.href; };
  const list = async (action, params, options) => {
    const answer = await attempt(apiUrl(action, params), { headers: { "Accept-Encoding": "gzip" }, maxMs: 180000, ...options });
    const packed = answer.headers["content-encoding"] === "gzip", bytes = Buffer.concat(answer.chunks);
    let value = null, size = bytes.length;
    try { const plain = packed ? gunzipSync(bytes) : bytes; size = plain.length; value = JSON.parse(plain.toString("utf8")); } catch { /* Reported as unreadable. */ }
    return { answer, value, packed, size };
  };
  const advice = [];
  console.log(`\n=== Connection "${row.name}" ===`);

  const { value: about, answer: login } = await list("");
  const user = about?.user_info || {}, server = about?.server_info || {};
  if (!about?.user_info) { console.log(`The provider did not answer (${login.failed || `HTTP ${login.status}`}).`); continue; }
  console.log(`\nAccount: ${user.status || "?"}, ${user.max_connections || "?"} connection(s) allowed, ${user.active_cons ?? "?"} in use now, formats ${[].concat(user.allowed_output_formats || []).join("/") || "?"}, ${base.protocol.slice(0, -1)}, time zone ${server.timezone || "?"}`);
  console.log(`Answers after ${ms(login.first)}${login.hops ? `, ${login.hops} redirect(s)` : ""}. Live format set in TesPlay: ${config.output === "ts" ? "MPEG-TS" : "HLS"}.`);
  if (Number(user.active_cons) > 0) advice.push("Something was using the account during this test; the stream timings may be off.");

  console.log("\nLists");
  const lists = {};
  for (const [kind, action] of [["live", "get_live_streams"], ["films", "get_vod_streams"], ["series", "get_series"]]) {
    const { value, answer, packed, size } = await list(action);
    const items = lists[kind] = Array.isArray(value) ? value : [];
    console.log(`  ${kind.padEnd(7)} ${String(items.length).padStart(7)} entries, ${mb(size)}${packed ? `, ${mb(answer.size)} compressed` : ", sent uncompressed"}, first byte ${ms(answer.first)}, complete ${((answer.done || 0) / 1000).toFixed(1)} s${items.length ? "" : ` (${answer.failed || `HTTP ${answer.status}`})`}`);
    if (kind !== "live" && items.length) {
      const known = items.filter((x) => Number(x.tmdb_id) > 0), marked = items.filter((x) => /\b(?:4K|UHD|HDR|4KDV)\b/i.test(x.name || ""));
      const newest = [...items].sort((a, b) => Number(b.added || b.last_modified || 0) - Number(a.added || a.last_modified || 0)).slice(0, 12);
      console.log(`          ${known.length - new Set(known.map((x) => x.tmdb_id)).size} are a second copy of the same title, ${percent(marked.length, items.length)} are marked 4K/HDR, the 12 newest are ${new Set(newest.map((x) => x.tmdb_id || x.name)).size} different titles`);
    }
  }

  const live = lists.live, chosen = Array.isArray(config.loadedCategories) ? new Set(config.loadedCategories) : null;
  const guide = live.filter((x) => x.epg_channel_id), own = live.filter((x) => !chosen || chosen.has(`live:${x.category_id}`));
  if (live.length) {
    console.log(`\nLive TV: ${live.length} channels, ${own.length} in the categories chosen in TesPlay; ${percent(guide.length, live.length)} have a guide id (${new Set(guide.map((x) => x.epg_channel_id)).size} different), ${live.filter((x) => Number(x.tv_archive) > 0).length} keep an archive`);
    const seen = [], epg = [];
    for (const x of pick(own.length ? own : live, CHANNELS)) {
      const result = { hls: null, ts: null };
      // As HLS: the playlist, then the first segment a player would ask for.
      const playlist = await attempt(stream("live", x.stream_id, "m3u8"), { maxMs: 15000 });
      let text = Buffer.concat(playlist.chunks).toString("utf8"), about = `HTTP ${playlist.failed || playlist.status}`;
      if (text.startsWith("#EXTM3U")) {
        let at = playlist.url;
        const lines = () => text.split(/\r?\n/), child = lines().findIndex((line) => line.startsWith("#EXT-X-STREAM-INF"));
        const variants = lines().filter((line) => line.startsWith("#EXT-X-STREAM-INF")).length;
        if (child >= 0) { at = new URL(lines().slice(child + 1).find((line) => line && !line.startsWith("#")), at).href; text = Buffer.concat((await attempt(at, { maxMs: 15000 })).chunks).toString("utf8"); }
        const lengths = [...text.matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1])), segments = lines().filter((line) => line && !line.startsWith("#"));
        if (segments.length) {
          const segment = await attempt(new URL(segments[Math.max(0, segments.length - 2)], at).href, { maxMs: 20000 });
          const speed = segment.done > segment.first ? segment.size * 8 / (segment.done - segment.first) / 1000 : null, seconds = lengths[Math.max(0, lengths.length - 2)] || 0;
          const again = await attempt(stream("live", x.stream_id, "m3u8"), { maxMs: 15000 });
          Object.assign(result, { hls: playlist.done + segment.first, format: describe(await probe(Buffer.concat(segment.chunks))), segment: median(lengths), window: lengths.length, hops: playlist.hops, speed, bitrate: seconds ? segment.size * 8 / seconds / 1e6 : null, session: again.url !== playlist.url });
          about = `playlist ${ms(playlist.done)}${playlist.hops ? ` (${playlist.hops} redirect${playlist.hops > 1 ? "s" : ""}${playlist.otherHost ? " to another server" : ""})` : ""}, segment after ${ms(segment.first)}${segment.status === 200 ? "" : ` HTTP ${segment.status}`}, ${median(lengths)} s x ${lengths.length}${variants ? `, ${variants} qualities` : ""}, ${result.bitrate ? `${result.bitrate.toFixed(1)} Mbit/s` : "?"}, arrives at ${speed ? `${Math.round(speed)} Mbit/s` : "?"}`;
        }
      }
      await pause(1500);
      // As one continuous stream: how fast it starts, and how much comes at once from the provider's buffer.
      const continuous = await attempt(stream("live", x.stream_id, "ts"), { maxMs: 4000, maxBytes: 24 * 1048576 });
      if (continuous.size > 100000) {
        result.ts = until(continuous, 65536);
        const early = continuous.marks.filter(([time]) => time <= continuous.first + 1000).at(-1)?.[1] || 0;
        result.burst = result.bitrate ? early * 8 / 1e6 / result.bitrate : null;
        result.format ??= describe(await probe(Buffer.concat(continuous.chunks)));
      }
      console.log(`  ${String(x.name || "").slice(0, 40)}: ${result.format?.text || "?"}\n      HLS: ${about}\n      TS:  ${result.ts ? `first 64 KB after ${ms(result.ts)}${result.burst ? `, ${result.burst.toFixed(1)} s of picture in the first second` : ""}` : `HTTP ${continuous.failed || continuous.status}`}`);
      seen.push(result);
      await pause(1500);
    }
    const hls = median(seen.map((r) => r.hls)), ts = median(seen.map((r) => r.ts)), burst = median(seen.map((r) => r.burst)), readable = seen.filter((r) => r.format?.video);
    console.log(`  Median start at the provider: HLS ${ms(hls)}, TS ${ms(ts)}. ${seen.some((r) => r.session) ? "Every playlist read opens a new session." : "Playlist reads keep their session."}`);
    if (hls && ts) advice.push(ts + 300 < hls && burst >= 2 ? `Live channels start sooner as MPEG-TS here (${ms(ts)} against ${ms(hls)}, with ${burst.toFixed(1)} s of picture at once). TesPlay asks for HLS; send this report along and it can be switched.` : "HLS is the right live format for this provider.");
    const dolby = readable.filter((r) => r.format.sound.length && r.format.sound.every((s) => DOLBY.includes(s.codec_name))).length, hevc = readable.filter((r) => r.format.video.codec_name !== "h264").length;
    if (dolby) advice.push(`${dolby} of ${readable.length} channels have Dolby sound only.`);
    if (hevc) advice.push(`${hevc} of ${readable.length} channels are not H.264 and need car mode.`);
    // The guide: does it answer, how fast, and is there anything for channels without a guide id?
    for (const [name, group] of [["with a guide id", pick(guide, 6)], ["without one", pick(live.filter((x) => !x.epg_channel_id), 4)]]) {
      for (const x of group) { const { value, answer } = await list("get_short_epg", { stream_id: x.stream_id, limit: "12" }); epg.push([name, value?.epg_listings?.length || 0, answer.done]); }
      const mine = epg.filter(([kind]) => kind === name);
      if (mine.length) console.log(`  Guide for channels ${name}: ${mine.filter(([, count]) => count).length} of ${mine.length} have programs, ${ms(median(mine.map(([, , time]) => time)))} each`);
    }
  }

  // Catch-up: what channels keep of what they have shown. Does the provider hand it out, from when on, and by which clock?
  const kept = live.filter((x) => archiveDays(x)), mine = kept.filter((x) => own.includes(x));
  if (kept.length) {
    const clock = providerClock(server), now = Date.now() / 1000, ahead = clock(now) / 3600, days = tally(kept.map((x) => { const n = archiveDays(x); return `${n} ${n === 1 ? "day" : "days"}`; }));
    console.log(`\nCatch-up: ${kept.length} channels keep what they have shown (${days}), ${mine.length} of them in the categories chosen in TesPlay`);
    console.log(`  The provider's clock is ${ahead === 0 ? "UTC" : `UTC${ahead > 0 ? "+" : ""}${ahead}`}, by what it says about itself`);
    const home = new URL(base); home.search = ""; home.pathname = root;
    const seen = [];
    for (const x of pick(mine.length ? mine : kept, Math.min(4, CHANNELS))) {
      const minute = (seconds) => Math.floor(seconds / 60) * 60, half = minute(Date.now() / 1000 - 1800), result = { played: false };
      let asked = half;
      const { value, answer: table, size } = await list("get_simple_data_table", { stream_id: x.stream_id });
      const past = (value?.epg_listings || []).filter((p) => Number(p.stop_timestamp) > 0 && Number(p.stop_timestamp) < Date.now() / 1000), since = Math.min(...past.map((p) => Number(p.start_timestamp)));
      const about = past.length ? `${past.length} past programs, back to ${((Date.now() / 1000 - since) / 86400).toFixed(1)} days ago (${ms(table.done)}, ${mb(size)})` : `no past programs (${table.failed || `HTTP ${table.status}`}, ${ms(table.done)}); TesPlay offers times instead`;
      // Ten minutes from half an hour ago, the way TesPlay asks, and if that is refused by the older address.
      const older = () => { const u = new URL(home), [date, time] = new Date((half + clock(half)) * 1000).toISOString().split("T"); u.pathname += "streaming/timeshift.php"; u.search = new URLSearchParams({ username: config.username, password: config.password, stream: x.stream_id, start: `${date}:${time.slice(0, 5).replace(":", "-")}`, duration: "10" }).toString(); return u.href; };
      const from = (seconds, minutes) => home.href + archivePath(config, x.stream_id, seconds, minutes, clock), limits = { maxBytes: 6 * 1048576, maxMs: 9000 };
      let answer = await attempt(from(half, 10), limits), byOlder = false;
      const good = ({ status, size: bytes }) => (status === 200 || status === 206) && bytes > 100000;
      const refused = good(answer) ? "" : `HTTP ${answer.failed || answer.status}${answer.status === 200 ? `, only ${answer.size || 0} bytes (${answer.headers["content-type"] || "no type"})` : ""}`;
      if (refused) { await pause(1500); const second = await attempt(older(), limits); if (good(second)) { answer = second; byOlder = true; } }
      // By a clock that is ahead of what the provider says, half an hour ago is still to come.
      if (refused && !byOlder) { await pause(1500); const second = await attempt(from(half - 10800, 10), limits); if (good(second)) { answer = second; asked = half - 10800; } }
      const when = asked === half ? "Half an hour ago" : "Three and a half hours ago";
      console.log(`  ${String(x.name || "").slice(0, 40)} (${archiveDays(x)} days)\n      Guide: ${about}`);
      if (!good(answer)) console.log(`      Half an hour ago: ${refused}. Nothing by the older address either, nor three hours earlier.`);
      else {
        const bytes = Buffer.concat(answer.chunks), length = Number(answer.headers["content-length"]) || 0, format = describe(await probe(bytes)), speed = answer.done > answer.first ? answer.size * 8 / (answer.done - answer.first) / 1000 : 0;
        // Whether a part can be asked for, whether the oldest is there, and whether what comes is of the time that was asked for.
        await pause(1500);
        const middle = length > 4 * 1048576 ? Math.floor(length / 2) : 1048576, part = await attempt(byOlder ? older() : from(asked, 10), { headers: { Range: `bytes=${middle}-` }, maxBytes: 262144, maxMs: 6000 }), parts = part.status === 206 && String(part.headers["content-range"] || "").startsWith(`bytes ${middle}-`);
        await pause(1500);
        const oldest = byOlder ? null : await attempt(from(minute(Date.now() / 1000 - archiveDays(x) * 86400 + 3600), 10), { maxBytes: 262144, maxMs: 6000 });
        await pause(1500);
        const channel = await attempt(stream("live", x.stream_id, "ts"), { maxBytes: 2 * 1048576, maxMs: 5000 }), off = timesOff(firstTime(bytes), asked, firstTime(Buffer.concat(channel.chunks)), Date.now() / 1000);
        Object.assign(result, { played: !refused, byOlder, first: answer.first, parts, oldest: oldest && good({ ...oldest, size: Math.max(oldest.size, oldest.size && 100001) }), off, format });
        console.log(`      ${when}${refused ? ` (${byOlder ? "only by the older address; the usual one" : "for half an hour ago"}: ${refused})` : ""}: ${format.text}, first byte ${ms(answer.first)}${answer.hops ? `, ${answer.hops} redirect(s)` : ""}, ${length ? `${mb(length)} in all` : "length not stated"}, arrives at ${Math.round(speed)} Mbit/s, ${answer.headers["content-type"] || "no type"}`);
        console.log(`      Parts of it: ${parts ? "yes" : `no (HTTP ${part.failed || part.status})`}. Oldest day: ${oldest ? result.oldest ? "there" : `HTTP ${oldest.failed || oldest.status}, ${oldest.size || 0} bytes` : "not tried"}. Time: ${off === null ? "cannot be told" : off === 0 ? "right" : `it sends what was shown ${hoursOff(off)}`}`);
      }
      seen.push(result);
      await pause(1500);
    }
    const good = seen.filter((r) => r.played), wrong = seen.filter((r) => r.off);
    if (good.length === seen.length) advice.push(`Catch-up works on the ${seen.length === 1 ? "channel" : `${seen.length} channels`} tried; a program starts after ${ms(median(good.map((r) => r.first)))} at the provider${good.some((r) => !r.parts) ? ", and jumps are slower where it sends no parts" : ""}.`);
    else advice.push(`Catch-up: ${good.length} of ${seen.length} channels tried answer the way TesPlay asks${seen.some((r) => r.byOlder) ? `, ${seen.filter((r) => r.byOlder).length} only by an older address` : ""}. Send this report along.`);
    if (wrong.length) advice.push(`Catch-up: the provider sends what was shown ${hoursOff(wrong[0].off)} than the time asked for by its own clock. Send this report along.`);
  }

  const titles = lists.films;
  if (titles.length) {
    console.log(`\nFilms (${Math.min(FILMS, titles.length)} read, newest half and older half)`);
    const sorted = [...titles].sort((a, b) => Number(b.added || 0) - Number(a.added || 0)), sample = [...pick(sorted.slice(0, 2000), Math.ceil(FILMS / 2)), ...pick(sorted.slice(2000), Math.floor(FILMS / 2))], kinds = [], starts = [];
    for (const x of sample) {
      const file = await attempt(stream("movie", x.stream_id, x.container_extension || "mp4"), { headers: { Range: "bytes=0-" }, maxBytes: 3 * 1048576, maxMs: 15000 });
      const format = describe(file.size ? await probe(Buffer.concat(file.chunks)) : null), sound = format.sound.map((s) => s.codec_name);
      const kind = !format.video ? "not readable from its beginning" : format.video.codec_name !== "h264" ? "needs the mini PC (picture)" : !sound.length || BROWSER_SOUND.includes(sound[0]) ? "plays as it is" : DOLBY.includes(sound[0]) ? "plays as it is with TesPlay's Dolby decoder" : "needs the mini PC (sound)";
      kinds.push(kind); starts.push(file.first);
      console.log(`  ${String(x.name || "").slice(0, 44)} (.${x.container_extension}): ${format.text}${file.status === 206 ? "" : `, HTTP ${file.failed || file.status} instead of a range`}`);
      await pause(400);
    }
    console.log(`  ${tally(kinds)}. First byte after ${ms(median(starts))}.`);
  }
  console.log(`\nWhat this means\n${advice.map((line) => `  - ${line}`).join("\n") || "  - Nothing to change."}`);
}
