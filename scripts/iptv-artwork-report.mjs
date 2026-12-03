#!/usr/bin/env node
// Reports where an IPTV (Xtream) provider's posters come from and which metadata it exposes,
// such as TMDB or IMDb ids, without printing the provider address, username or password.
//
//   docker exec tesplay node --no-warnings scripts/iptv-artwork-report.mjs
//
// Picture addresses are shown by host only. Reads the database read-only; changes nothing.
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { decryptJSON, loadEncryptionKey } from "../server/security.js";

const dataDir = resolve(process.env.DATA_DIR || "data");
const key = loadEncryptionKey(dataDir, process.env.ENCRYPTION_KEY);
const db = new DatabaseSync(resolve(dataDir, "aperture.sqlite"), { readOnly: true });
const rows = db.prepare("SELECT id,user_id,name,type,encrypted_config FROM connections WHERE type IN ('xtream')").all();
if (!rows.length) { console.log("No Xtream IPTV connection found."); process.exit(0); }

const empty = (v) => v == null || v === "" || v === "0" || v === 0 || (Array.isArray(v) && !v.length) || (typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length);
const hostOf = (v) => { try { return new URL(String(v)).host || "(no host)"; } catch { return null; } };
const shown = (v) => {
  if (Array.isArray(v)) return v.length ? `[${v.slice(0, 2).map(shown).join(", ")}${v.length > 2 ? ", …" : ""}]` : "[]";
  if (v && typeof v === "object") return "{…}";
  const s = String(v), host = /^https?:\/\//i.test(s) ? hostOf(s) : null;
  return host ? `<picture on ${host}>` : JSON.stringify(s.length > 60 ? s.slice(0, 57) + "…" : s);
};
const ID_FIELD = /tmdb|imdb|tvdb|trakt/i;
const PICTURE_FIELD = /icon|cover|image|backdrop|poster|logo|thumb/i;

function fieldReport(label, items) {
  console.log(`\n${label}: ${items.length} items`);
  if (!items.length) return;
  const keys = new Map();
  for (const item of items) for (const [k, v] of Object.entries(item || {})) {
    const entry = keys.get(k) || { filled: 0, example: undefined };
    if (!empty(v)) { entry.filled++; entry.example ??= v; }
    keys.set(k, entry);
  }
  for (const [k, { filled, example }] of [...keys].sort((a, b) => b[1].filled - a[1].filled)) {
    const mark = ID_FIELD.test(k) ? "  <-- id" : PICTURE_FIELD.test(k) ? "  <-- picture" : "";
    console.log(`  ${k.padEnd(24)} ${String(Math.round(filled / items.length * 100)).padStart(3)}% filled  e.g. ${example === undefined ? "-" : shown(example)}${mark}`);
  }
}

async function probe(url) {
  const started = Date.now();
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: "follow" });
    const body = Buffer.from(await response.arrayBuffer());
    return `${response.status} ${response.headers.get("content-type") || "?"} ${Math.round(body.length / 1024)} KB in ${Date.now() - started} ms`;
  } catch (error) { return `failed after ${Date.now() - started} ms: ${error.cause?.code || error.name}`; }
}

async function pictureReport(label, urls) {
  const byHost = new Map();
  let missing = 0;
  for (const url of urls) {
    const host = url ? hostOf(url) : null;
    if (!host) { missing++; continue; }
    const list = byHost.get(host) || []; list.push(url); byHost.set(host, list);
  }
  console.log(`\n${label} picture hosts (${urls.length} titles, ${missing} with no picture address):`);
  for (const [host, list] of [...byHost].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`  ${host}: ${list.length} titles`);
    const sample = [list[0], list[Math.floor(list.length / 2)], list.at(-1)].filter((v, i, all) => all.indexOf(v) === i);
    for (const url of sample) console.log(`      test fetch: ${await probe(url)}`);
  }
}

for (const row of rows) {
  const config = decryptJSON(row.encrypted_config, key, `${row.user_id}:${row.id}`);
  const api = (action, params = {}) => {
    const u = new URL(config.url);
    u.pathname = u.pathname.replace(/\/?(?:player_api\.php)?$/, "/player_api.php");
    u.search = new URLSearchParams({ username: config.username || "", password: config.password || "", action, ...params }).toString();
    return fetch(u, { signal: AbortSignal.timeout(60000) }).then(r => r.json()).catch(error => { console.log(`  ${action} failed: ${error.cause?.code || error.message}`); return null; });
  };
  console.log(`\n=== Connection "${row.name}" ===`);
  const movies = [].concat((await api("get_vod_streams")) || []);
  fieldReport("Movie list (get_vod_streams)", movies);
  await pictureReport("Movie", movies.map(m => m.stream_icon || m.cover || ""));
  const movieInfo = [];
  for (const m of [movies[0], movies[Math.floor(movies.length / 2)], movies.at(-1)].filter(Boolean)) {
    const info = await api("get_vod_info", { vod_id: String(m.stream_id) });
    if (info?.info) movieInfo.push(info.info);
  }
  fieldReport("Movie details (get_vod_info .info, 3 samples)", movieInfo);

  const series = [].concat((await api("get_series")) || []);
  fieldReport("Series list (get_series)", series);
  await pictureReport("Series", series.map(s => s.cover || s.stream_icon || ""));
  const seriesInfo = [];
  for (const s of [series[0], series[Math.floor(series.length / 2)]].filter(Boolean)) {
    const info = await api("get_series_info", { series_id: String(s.series_id) });
    if (info?.info) seriesInfo.push(info.info);
  }
  fieldReport("Series details (get_series_info .info, 2 samples)", seriesInfo);
}
