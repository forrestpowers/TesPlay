#!/usr/bin/env node
// Reports whether an IPTV (Xtream) provider's movies and episodes carry subtitles: the
// subtitle fields in the provider's details, and the subtitle tracks inside a few sample
// files (read with ffprobe). Never prints the provider address, username or password.
//
//   docker exec tesplay node --no-warnings scripts/iptv-subtitle-report.mjs [samples]
//
// Reads the database read-only; changes nothing.
import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { decryptJSON, loadEncryptionKey } from "../server/security.js";

const samples = Math.max(1, Math.min(20, Number(process.argv[2]) || 6));
const dataDir = resolve(process.env.DATA_DIR || "data");
const key = loadEncryptionKey(dataDir, process.env.ENCRYPTION_KEY);
const db = new DatabaseSync(resolve(dataDir, "aperture.sqlite"), { readOnly: true });
const rows = db.prepare("SELECT id,user_id,name,encrypted_config FROM connections WHERE type='xtream'").all();
if (!rows.length) { console.log("No Xtream IPTV connection found."); process.exit(0); }

const pick = (list, n) => list.length <= n ? list : Array.from({ length: n }, (_, i) => list[Math.floor(i * (list.length - 1) / (n - 1 || 1))]);
const SUBTITLE_FIELD = /sub|caption|srt|vtt/i;

function probe(url) {
  return new Promise((done) => {
    execFile(process.env.FFPROBE_PATH || "ffprobe", ["-v", "error", "-rw_timeout", "20000000", "-probesize", "20000000", "-analyzeduration", "20000000",
      "-show_entries", "stream=index,codec_type,codec_name:stream_tags=language,title:stream_disposition=default,forced", "-of", "json", url],
    { timeout: 60000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      // ffprobe's error text can contain the stream address, so only the outcome is reported.
      if (error) return done({ failed: error.killed ? "timed out" : `ffprobe exit ${error.code}` });
      try { done({ streams: JSON.parse(stdout).streams || [] }); } catch { done({ failed: "unreadable ffprobe output" }); }
    });
  });
}
const describe = (s) => `${s.codec_name || "?"}${s.tags?.language ? ` ${s.tags.language}` : ""}${s.tags?.title ? ` "${String(s.tags.title).slice(0, 30)}"` : ""}${s.disposition?.forced ? " forced" : ""}`;

async function report(label, title, url, details) {
  const fields = Object.entries(details || {}).filter(([k, v]) => SUBTITLE_FIELD.test(k) && v != null && v !== "" && !(Array.isArray(v) && !v.length));
  const result = await probe(url);
  console.log(`\n${label}: ${title}`);
  if (fields.length) for (const [k, v] of fields) console.log(`  provider field ${k}: ${Array.isArray(v) ? `${v.length} entries` : typeof v === "object" ? "{…}" : String(v).slice(0, 60)}`);
  if (result.failed) { console.log(`  could not read the file (${result.failed})`); return null; }
  const by = (type) => result.streams.filter((s) => s.codec_type === type);
  console.log(`  video: ${by("video").map(describe).join(", ") || "none"}`);
  console.log(`  audio: ${by("audio").map(describe).join(", ") || "none"}`);
  console.log(`  subtitles: ${by("subtitle").map(describe).join(", ") || "none"}`);
  return by("subtitle");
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
  const file = (kind, id, extension) => {
    const u = new URL(base); u.search = "";
    u.pathname = `${root}${kind}/${encodeURIComponent(config.username)}/${encodeURIComponent(config.password)}/${id}.${extension || "mp4"}`;
    return u.toString();
  };
  console.log(`=== Connection "${row.name}" ===`);
  const tally = { files: 0, withSubtitles: 0, text: 0, image: 0 };
  const count = (tracks) => {
    if (!tracks) return; tally.files++;
    if (tracks.length) tally.withSubtitles++;
    for (const t of tracks) /pgs|dvd|dvb|xsub/i.test(t.codec_name || "") ? tally.image++ : tally.text++;
  };

  const movies = [].concat((await api("get_vod_streams")) || []);
  for (const movie of pick(movies, samples)) {
    const info = await api("get_vod_info", { vod_id: String(movie.stream_id) });
    const extension = info?.movie_data?.container_extension || movie.container_extension;
    count(await report("Movie", `${movie.name} (.${extension})`, file("movie", movie.stream_id, extension), { ...info?.info, ...info?.movie_data }));
  }
  const series = [].concat((await api("get_series")) || []);
  for (const show of pick(series, Math.max(1, Math.ceil(samples / 2)))) {
    const info = await api("get_series_info", { series_id: String(show.series_id) });
    const episode = Object.values(info?.episodes || {}).flat()[0];
    if (!episode) continue;
    count(await report("Episode", `${show.name} S${episode.season ?? "?"}E${episode.episode_num ?? "?"} (.${episode.container_extension})`, file("series", episode.id, episode.container_extension), { ...episode.info, ...episode }));
  }
  console.log(`\nSummary: ${tally.withSubtitles} of ${tally.files} files read have subtitle tracks (${tally.text} text tracks, ${tally.image} picture-based tracks such as PGS).`);
}
