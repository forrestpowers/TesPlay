#!/usr/bin/env node
// Reports whether an IPTV (Xtream) provider's live channels carry subtitles or captions:
// closed captions inside the video (CEA-608/708, common in North America), DVB subtitle and
// teletext tracks (common in Europe), and subtitle or caption renditions in the HLS playlist.
// Samples channels from the live categories chosen in TesPlay (all channels when none are
// chosen). Never prints the provider address, username or password.
//
//   docker exec tesplay node --no-warnings scripts/iptv-live-subtitle-report.mjs [channels]
//
// Reads the database read-only; changes nothing.
import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { decryptJSON, loadEncryptionKey } from "../server/security.js";

const samples = Math.max(1, Math.min(40, Number(process.argv[2]) || 12));
const dataDir = resolve(process.env.DATA_DIR || "data");
const key = loadEncryptionKey(dataDir, process.env.ENCRYPTION_KEY);
const db = new DatabaseSync(resolve(dataDir, "aperture.sqlite"), { readOnly: true });
const rows = db.prepare("SELECT id,user_id,name,encrypted_config FROM connections WHERE type='xtream'").all();
if (!rows.length) { console.log("No Xtream IPTV connection found."); process.exit(0); }

const pick = (list, n) => list.length <= n ? list : Array.from({ length: n }, (_, i) => list[Math.floor(i * (list.length - 1) / (n - 1 || 1))]);

function probe(url) {
  return new Promise((done) => {
    // Closed captions are only noticed in decoded frames, so ffprobe reads a few seconds of video.
    execFile(process.env.FFPROBE_PATH || "ffprobe", ["-v", "error", "-rw_timeout", "15000000", "-probesize", "15000000", "-analyzeduration", "8000000",
      "-show_entries", "stream=index,codec_type,codec_name,closed_captions:stream_tags=language", "-of", "json", url],
    { timeout: 45000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      // ffprobe's error text can contain the stream address, so only the outcome is reported.
      if (error) return done({ failed: error.killed ? "timed out" : `ffprobe exit ${error.code}` });
      try { done({ streams: JSON.parse(stdout).streams || [] }); } catch { done({ failed: "unreadable ffprobe output" }); }
    });
  });
}
async function playlistRenditions(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) return `playlist HTTP ${response.status}`;
    const text = (await response.text()).slice(0, 256 * 1024);
    const media = text.split(/\r?\n/).filter((line) => /^#EXT-X-MEDIA:.*TYPE=(SUBTITLES|CLOSED-CAPTIONS)/.test(line));
    if (!media.length) return "none";
    return media.map((line) => `${/TYPE=([A-Z-]+)/.exec(line)[1]}${/LANGUAGE="([^"]+)"/.exec(line)?.[1] ? ` ${/LANGUAGE="([^"]+)"/.exec(line)[1]}` : ""}`).join(", ");
  } catch (error) { return `playlist unavailable (${error.cause?.code || error.name})`; }
}

for (const row of rows) {
  const config = decryptJSON(row.encrypted_config, key, `${row.user_id}:${row.id}`);
  const base = new URL(config.url);
  const root = base.pathname.replace(/\/?(?:player_api\.php)?$/, "/");
  const api = (action, params = {}) => {
    const u = new URL(base); u.pathname = root + "player_api.php";
    u.search = new URLSearchParams({ username: config.username || "", password: config.password || "", action, ...params }).toString();
    return fetch(u, { signal: AbortSignal.timeout(60000) }).then((r) => r.json()).catch(() => null);
  };
  const stream = (id, extension) => {
    const u = new URL(base); u.search = "";
    u.pathname = `${root}live/${encodeURIComponent(config.username)}/${encodeURIComponent(config.password)}/${id}.${extension}`;
    return u.toString();
  };
  console.log(`=== Connection "${row.name}" ===`);
  const chosen = Array.isArray(config.loadedCategories) ? config.loadedCategories.filter((id) => id.startsWith("live:")).map((id) => id.slice(5)) : [];
  const all = [].concat((await api("get_live_streams")) || []);
  const pool = chosen.length ? all.filter((channel) => chosen.includes(String(channel.category_id ?? ""))) : all;
  console.log(`${all.length} live channels; sampling ${Math.min(samples, pool.length)} from ${chosen.length ? `the ${chosen.length} live categories chosen in TesPlay` : "all categories"}.`);
  const tally = { read: 0, captions: 0, subtitles: 0, playlist: 0 };
  for (const channel of pick(pool, samples)) {
    const result = await probe(stream(channel.stream_id, "ts"));
    const renditions = await playlistRenditions(stream(channel.stream_id, "m3u8"));
    console.log(`\n${String(channel.name).slice(0, 60)}`);
    if (result.failed) console.log(`  could not read the stream (${result.failed})`);
    else {
      tally.read++;
      const video = result.streams.filter((s) => s.codec_type === "video");
      const subtitles = result.streams.filter((s) => s.codec_type === "subtitle");
      const captions = video.some((s) => Number(s.closed_captions) === 1);
      if (captions) tally.captions++;
      if (subtitles.length) tally.subtitles++;
      console.log(`  video: ${video.map((s) => s.codec_name).join(", ") || "none"}; closed captions in the video: ${captions ? "yes" : "no"}`);
      console.log(`  subtitle tracks: ${subtitles.map((s) => `${s.codec_name}${s.tags?.language ? ` ${s.tags.language}` : ""}`).join(", ") || "none"}`);
    }
    if (!/^none$|unavailable|HTTP/.test(renditions)) tally.playlist++;
    console.log(`  HLS playlist subtitles/captions: ${renditions}`);
  }
  console.log(`\nSummary: of ${tally.read} channels read, ${tally.captions} have closed captions in the video, ${tally.subtitles} have subtitle tracks (DVB/teletext); ${tally.playlist} list subtitles or captions in their HLS playlist.`);
}
