import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto, { randomBytes } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import {
  mkdtemp,
  rm,
} from "node:fs/promises";
import express from "express";
import {
  registerProviderRoutes,
  parseM3U,
  paginate,
  parseXtreamEpisodes,
  tmdbSized,
  epgText,
  epgPrograms,
} from "../server/providers.js";
import {
  addressClass,
  validateRemoteUrl,
  requestRemote,
  remoteData,
  parseRange,
  rewriteHls,
} from "../server/media.js";
import { encryptJSON, decryptJSON } from "../server/security.js";

const lan = Object.values(os.networkInterfaces())
  .flat()
  .find(
    (x) =>
      x.family === "IPv4" &&
      !x.internal &&
      addressClass(x.address) === "private",
  )?.address;
async function listen(app, host = "127.0.0.1") {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, host, resolve));
  return {
    server,
    url: `http://${host === "0.0.0.0" ? lan : host}:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}
async function fixture(t, options = {}) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "aperture-provider-"));
  const app = express();
  app.use(express.json());
  const connections = options.connections || new Map();
  let counter = connections.size;
  const key = options.key || randomBytes(32);
  app.use((req, res, next) => {
    if (req.headers.authorization !== "fixture")
      return res.status(401).json({ error: "Sign in" });
    req.user = { id: "owner" };
    req.session = { id: req.headers["x-session"] || "session" };
    req.profile = req.headers["x-profile"] || "p1";
    next();
  });
  const ctx = {
    sealMedia: (value) =>
      Buffer.from(
        encryptJSON(value, key, "media-resource:v1"),
        "base64",
      ).toString("base64url"),
    openMedia: (token) =>
      decryptJSON(
        Buffer.from(token, "base64url").toString("base64"),
        key,
        "media-resource:v1",
      ),
    stars: () => options.stars || [],
    getProfileId: (req) => req.profile,
    getConnection: (_req, id) => {
      const c = connections.get(id);
      if (!c) throw Object.assign(new Error("Not found"), { status: 404 });
      return c;
    },
    saveConnection: (_req, c) => {
      const id = c.id || String(++counter);
      const previous = connections.get(id);
      const saved = {
        ...previous,
        ...c,
        id,
        config: { ...previous?.config, ...c.config },
      };
      connections.set(id, saved);
      return { id, type: saved.type, name: saved.name };
    },
    ...options.context,
  };
  // InnerTube is disabled unless a test injects a fake, so no test reaches YouTube.
  registerProviderRoutes(app, ctx, { remoteData: options.remoteData, resolveYouTube: options.resolveYouTube, innertube: options.innertube ?? null, iptvOnDemand: options.iptvOnDemand ?? true });
  app.use((err, _req, res, _next) =>
    res.status(err.status || 500).json({ error: err.message }),
  );
  const server = await listen(app);
  t.after(async () => {
    await server.close();
    await rm(temp, { recursive: true, force: true });
  });
  return {
    ...server,
    temp,
    connections,
    key,
    add: (type, config) => {
      const id = String(++counter);
      connections.set(id, { id, type, name: type, config });
      return id;
    },
    request: (url, options = {}) =>
      fetch(server.url + url, {
        ...options,
        headers: { Authorization: "fixture", ...options.headers },
      }),
  };
}

test("URL policy rejects loopback, cloud metadata, mapped IPv6, credentials and unsupported protocols", async () => {
  for (const url of [
    "http://127.0.0.1",
    "http://2130706433",
    "http://[::1]",
    "http://[::ffff:7f00:1]",
    "http://169.254.169.254/latest",
    "http://100.100.100.200",
    "http://168.63.129.16",
    "http://metadata.google.internal",
    "http://localhost",
    "file:///etc/passwd",
    "http://user:pass@example.com",
  ])
    assert.throws(() => validateRemoteUrl(url), url);
  assert.equal(addressClass("10.4.0.2"), "private");
  assert.equal(addressClass("192.168.1.8"), "private");
  assert.equal(addressClass("8.8.8.8"), "public");
  assert.equal(addressClass("0:0:0:0:0:0:0:1"), "blocked");
  assert.equal(addressClass("::ffff:169.254.169.254"), "blocked");
  await assert.rejects(() => requestRemote("http://169.254.169.254/latest"));
});


test("M3U parses quoted attributes, grouped channels, relative URLs and excludes unsafe schemes", () => {
  const list = parseM3U(
    '#EXTM3U\n#EXTINF:-1 tvg-logo="https://cdn.example/a,b.jpg" group-title="News, World",World News\nchannel.m3u8?secret=abc\n#EXTINF:-1,Unsupported\nfile:///etc/passwd\n#EXTINF:-1,Music\nhttps://radio.example/live\n',
    "https://iptv.example/list.m3u",
  );
  assert.equal(list.length, 2);
  assert.equal(list[0].title, "World News");
  assert.equal(list[0].category, "News, World");
  assert.equal(list[0].url, "https://iptv.example/channel.m3u8?secret=abc");
  assert.match(list[0].id, /^[a-f0-9]{32}$/);
  assert.equal(list[0].logo, "https://cdn.example/a,b.jpg");
});

test("catalog pagination caps 100 and searches before slicing; episodes retain series and season", () => {
  const items = Array.from({ length: 250 }, (_, i) => ({
    title: `Title ${i}`,
    category: i % 2 ? "A" : "B",
  }));
  assert.equal(paginate(items, { limit: 200 }).items.length, 100);
  assert.equal(paginate(items, { limit: 100, page: 3 }).items.length, 50);
  assert.equal(paginate(items, { q: "249" }).items[0].title, "Title 249");
  const episodes = parseXtreamEpisodes(
    {
      series_id: 8,
      episodes: {
        2: [{ id: 51, title: "Episode", container_extension: "mp4" }],
      },
    },
    "c1",
  );
  assert.equal(episodes[0].id, "8:51:mp4");
  assert.equal(episodes[0].category, "Season 2");
});

test("HLS rewrites nested manifests, segments, audio renditions and encrypted-stream key URIs", () => {
  const urls = [];
  const result = rewriteHls(
    '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin?token=secret"\n#EXT-X-MEDIA:TYPE=AUDIO,URI="audio/index.m3u8"\n../variant.m3u8\nsegment.ts\n',
    "https://media.example/parent/master.m3u8",
    (url) => {
      urls.push(url);
      return `/api/media/${urls.length}`;
    },
  );
  assert.equal(urls[0], "https://media.example/parent/key.bin?token=secret");
  assert.equal(urls[2], "https://media.example/variant.m3u8");
  assert.equal(urls.length, 4);
  assert.ok(!result.includes("secret"));
  assert.ok(!result.includes("media.example"));
  assert.match(result, /URI="\/api\/media\/1"/);
});

test("byte ranges handle suffixes and malformed/multiple ranges; SRT timestamps become browser captions", () => {
  assert.deepEqual(parseRange("bytes=2-5", 10), { start: 2, end: 5 });
  assert.deepEqual(parseRange("bytes=-3", 10), { start: 7, end: 9 });
  assert.deepEqual(parseRange("bytes=7-", 10), { start: 7, end: 9 });
  for (const range of [
    "bytes=9-1",
    "bytes=10-",
    "bytes=0-1,4-5",
    "bytes=-0",
    "bytes=-",
  ])
    assert.equal(parseRange(range, 10), false);
});

test(
  "Xtream fixtures exercise categories, search, episodes, EPG and secret-free nested HLS playback",
  { skip: !lan },
  async (t) => {
    const originalRandomBytes = crypto.randomBytes;
    let mediaTokens = 0;
    let forcedCollision = false;
    const randomBytesMock = t.mock.method(crypto, "randomBytes", function (size, ...args) {
      const bytes = originalRandomBytes.call(this, size, ...args);
      if (size === 24 && Buffer.isBuffer(bytes) && ++mediaTokens === 4) {
        // The nested segment's random value begins with the artwork prefix a_.
        bytes[0] = 0x6b;
        bytes[1] |= 0xf0;
        forcedCollision = true;
      }
      return bytes;
    });
    syncBuiltinESMExports();
    t.after(() => {
      randomBytesMock.mock.restore();
      syncBuiltinESMExports();
    });
    const upstream = await listen((req, res) => {
      const u = new URL(req.url, "http://fixture");
      res.setHeader("Content-Type", "application/json");
      if (u.pathname === "/player_api.php") {
        assert.equal(u.searchParams.get("username"), "user");
        assert.equal(u.searchParams.get("password"), "provider-secret");
        const action = u.searchParams.get("action");
        const data = {
          get_vod_streams: [{ stream_id: 41, name: "Orbit", category_id: 2 }],
          get_series: [{ series_id: 8, name: "Seasonal" }],
          get_live_streams: [{ stream_id: 7, name: "News", category_id: 3 }],
          get_vod_categories: [{ category_id: 2, category_name: "Cinema" }],
          get_series_categories: [],
          get_live_categories: [{ category_id: 3, category_name: "World" }],
          get_vod_info: { movie_data: { container_extension: "mp4" } },
          get_series_info: {
            episodes: {
              1: [{ id: 91, title: "Pilot", container_extension: "mp4" }],
            },
          },
          get_short_epg: {
            epg_listings: [
              {
                title: Buffer.from("World Tonight").toString("base64"),
                description: Buffer.from("Headlines").toString("base64"),
                start_timestamp: String(Math.floor(Date.now() / 1000) - 60),
                stop_timestamp: String(Math.floor(Date.now() / 1000) + 3600),
              },
            ],
          },
        }[action] || { user_info: { auth: 1 } };
        return res.end(JSON.stringify(data));
      }
      if (u.pathname.includes("/live/")) {
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        return res.end(
          "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1280000\n/cdn/variant.m3u8?key=provider-secret\n",
        );
      }
      if (u.pathname === "/cdn/variant.m3u8") {
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        return res.end(
          '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin?secret=provider-secret"\n#EXTINF:4,\nsegment.ts\n',
        );
      }
      res.setHeader("Content-Type", "video/mp2t");
      res.end("segment-body");
    }, "0.0.0.0");
    t.after(upstream.close);
    const f = await fixture(t);
    const id = f.add("xtream", {
      url: upstream.url,
      username: "user",
      password: "provider-secret",
    });
    assert.equal(
      (await f.request(`/api/connections/${id}/test`, { method: "POST" }))
        .status,
      200,
    );
    const catalog = await (
      await f.request(`/api/catalog?connectionId=${id}&kind=all&q=Orbit`)
    ).json();
    assert.equal(catalog.items.length, 1);
    assert.equal(catalog.categories[0].name, "Movies · Cinema");
    const episodes = await (
      await f.request(`/api/catalog?connectionId=${id}&parentId=8`)
    ).json();
    assert.equal(episodes.items[0].id, "8:91:mp4");
    const epg = await (
      await f.request(`/api/epg?connectionId=${id}&itemId=7`)
    ).json();
    assert.equal(epg.programs[0].title, "World Tonight");
    const playback = await (
      await f.request(`/api/playback?connectionId=${id}&itemId=7&kind=live`)
    ).json();
    assert.equal(playback.type, "hls");
    assert.ok(!JSON.stringify(playback).includes("provider-secret"));
    // Server audio conversion switches the live channel to the provider's continuous stream.
    const converted = await (
      await f.request(`/api/playback?connectionId=${id}&itemId=7&kind=live&compatibility=audio`)
    ).json();
    assert.equal(converted.type, "video");
    assert.equal(converted.streamKind, "continuous-ts");
    assert.equal(converted.compatibility, "audio");
    assert.equal(converted.isLive, true);
    assert.ok(!JSON.stringify(converted).includes("provider-secret"));
    // Car mode without a configured transcoder plays the channel normally.
    const unconverted = await (
      await f.request(`/api/playback?connectionId=${id}&itemId=7&kind=live&compatibility=video`)
    ).json();
    assert.equal(unconverted.type, "hls");
    assert.equal(unconverted.compatibility, undefined);
    assert.equal(unconverted.carMode, undefined);
    assert.equal((await f.request(`/api/playback?connectionId=${id}&itemId=7&kind=live&compatibility=other`)).status, 400);
    assert.equal((await f.request(`/api/playback?connectionId=${id}&itemId=41&kind=movie&compatibility=audio`)).status, 400);
    const master = await (await f.request(playback.url)).text();
    assert.equal(await (await f.request(playback.url)).text(), master);
    assert.ok(!master.includes("provider-secret"));
    const variantPath = master.split("\n").find((x) => x.startsWith("/api/"));
    const variant = await (await f.request(variantPath)).text();
    assert.equal(await (await f.request(variantPath)).text(), variant);
    assert.ok(!variant.includes("provider-secret"));
    assert.match(variant, /URI="\/api\/media\//);
    const segmentPath = variant.split("\n").find((x) => x.startsWith("/api/"));
    assert.equal(await (await f.request(segmentPath)).text(), "segment-body");
    assert.equal(forcedCollision, true, "the test must exercise the reserved-prefix collision");
  },
);

test(
  "remote requests reject private hosts without explicit configuration and revalidate redirect targets",
  { skip: !lan },
  async (t) => {
    const upstream = await listen((_req, res) => {
      res.writeHead(302, {
        Location: "http://169.254.169.254/latest/meta-data",
      });
      res.end();
    }, "0.0.0.0");
    t.after(upstream.close);
    await assert.rejects(
      () => requestRemote(upstream.url),
      /restricted network/,
    );
    await assert.rejects(
      () => requestRemote(upstream.url, { allowedPrivateHosts: [lan] }),
      /not allowed/,
    );
  },
);

test("a film with Dolby sound plays from its file in a browser that decodes it, and is converted in any other", async (t) => {
  let sound = "eac3";
  const transcoder = await listen((req, res) => res.end(JSON.stringify({ durationSeconds: 7200, bitrateKbps: 9000, video: { codec: "h264", height: 1080, fps: 24, eightBit: true, progressive: true, hdr: null }, audio: { codec: sound } })));
  t.after(transcoder.close);
  const original = http.request;
  t.mock.method(http, "request", (url, options, callback) => String(url).startsWith("http://203.0.113.40/")
    ? original(new URL(transcoder.url + url.pathname), { ...options, agent: false, lookup: undefined }, callback) : original(url, options, callback));
  const f = await fixture(t, {
    context: { transcoderUrl: "http://203.0.113.40/", transcoderToken: "dolby-sound-test-token-0123456789" },
    remoteData: async () => ({ movie_data: { container_extension: "mkv" } }),
  });
  const id = f.add("xtream", { url: "http://203.0.113.10/", username: "user", password: "provider-secret" });
  const play = async (item, more = "") => (await f.request(`/api/playback?connectionId=${id}&itemId=${item}&kind=movie${more}`)).json();
  assert.equal((await play(1)).streamKind, "continuous-ts");
  assert.equal((await play(1, "&sound=dolby")).streamKind, "direct-file");
  assert.equal((await play(1, "&sound=other")).streamKind, "continuous-ts");
  // Car mode still makes a heavy picture smaller, and DTS still needs converting.
  assert.equal((await play(1, "&sound=dolby&compatibility=video&carHeight=720")).streamKind, "continuous-ts");
  sound = "dts";
  assert.equal((await play(2, "&sound=dolby")).streamKind, "continuous-ts");
});

test("the file behind a film or episode is asked for once, and again when it does not open or an episode is new", async (t) => {
  const asked = [], opened = [];
  let extension = "mp4", episodes = [{ id: 91, container_extension: "mkv" }], missing = false;
  const files = await listen((req, res) => {
    const u = new URL(req.url, "http://fixture");
    opened.push(`${u.pathname.split("/")[1]}/${u.pathname.split("/").pop()} ${req.headers.range}`);
    if (missing) return res.writeHead(404).end();
    res.writeHead(206, { "Content-Type": "video/mp4", "Content-Range": "bytes 0-31/32" }).end(Buffer.alloc(32));
  });
  t.after(files.close);
  const original = http.request;
  t.mock.method(http, "request", (url, options, callback) => String(url).startsWith("http://203.0.113.10/")
    ? original(new URL(files.url + url.pathname), { ...options, agent: false, lookup: undefined }, callback) : original(url, options, callback));
  const f = await fixture(t, { remoteData: async (input) => {
    const u = new URL(input), action = u.searchParams.get("action");
    asked.push(action);
    if (action === "get_vod_info") return u.searchParams.get("vod_id") === "404" ? { info: [] } : { movie_data: { container_extension: extension } };
    return { episodes: { 1: episodes } };
  } });
  const id = f.add("xtream", { url: "http://203.0.113.10/", username: "user", password: "provider-secret" });
  const play = async (item, kind) => {
    const response = await f.request(`/api/playback?connectionId=${id}&itemId=${item}&kind=${kind}`);
    return { status: response.status, ...(await response.json()) };
  };
  const calls = async (run) => { asked.length = 0; const result = await run(); return [result, [...asked]]; };
  // The details screen, then Play.
  let [film, first] = await calls(() => play(41, "movie"));
  assert.equal(film.streamKind, "direct-file"); assert.equal(film.opening, true); assert.deepEqual(first, ["get_vod_info"]);
  assert.deepEqual((await calls(() => play(41, "movie")))[1], []);
  assert.deepEqual((await calls(() => play("8:91:mkv", "episode")))[1], ["get_series_info"]);
  assert.deepEqual((await calls(() => play("8:91:mkv", "episode")))[1], []);
  // An episode added since is found; one that does not exist is an error every time.
  episodes = [...episodes, { id: 92, container_extension: "mp4" }];
  let [next, again] = await calls(() => play("8:92:mp4", "episode"));
  assert.equal(next.status, 200); assert.deepEqual(again, ["get_series_info"]);
  for (let i = 0; i < 2; i++) {
    const [gone, tried] = await calls(() => play("8:93:mp4", "episode"));
    assert.equal(gone.status, 404); assert.equal(gone.error, "Episode not found."); assert.deepEqual(tried, ["get_series_info"]);
    const [none, triedFilm] = await calls(() => play(404, "movie"));
    assert.equal(none.status, 404); assert.equal(none.error, "Movie not found."); assert.deepEqual(triedFilm, ["get_vod_info"]);
  }
  // The provider replaced the file by another type: the failed opening makes the next one ask again.
  missing = true; opened.length = 0;
  await play(41, "movie");
  for (let i = 0; i < 100 && !opened.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 50));
  missing = false; extension = "mkv";
  assert.deepEqual((await calls(() => play(41, "movie")))[1], ["get_vod_info"]);
  assert.ok(opened.includes("movie/41.mp4 bytes=0-"));
});

test("YouTube playback without InnerTube falls back to the resolver and keeps stream URLs private", async (t) => {
  const f = await fixture(t, {
    resolveYouTube: async (id) => {
      assert.equal(id, 'abcdefghijk');
      return { video: { url: 'https://test.googlevideo.com/video?token=private', headers: {} }, audio: { url: 'https://test.googlevideo.com/audio?token=private', headers: {} }, isLive: false };
    },
  });
  const id = f.add("youtube", { authMode: "innertube" });
  const video = await (await f.request(`/api/playback?connectionId=${id}&itemId=abcdefghijk`)).json();
  assert.equal(video.type, "video");
  assert.equal(video.streamKind, "dual-input");
  assert.match(video.url, /^\/api\/media\//);
  assert.match(video.audioUrl, /^\/api\/media\//);
  assert.ok(!JSON.stringify(video).includes('private'));
});

test("IPTV offers live channels only unless on-demand titles are switched on", async (t) => {
  const calls = [];
  const f = await fixture(t, {
    iptvOnDemand: false,
    remoteData: async (input) => {
      const action = new URL(input).searchParams.get("action");
      calls.push(action);
      return {
        get_live_streams: [{ stream_id: 1, name: "Channel", category_id: 4 }],
        get_vod_streams: [{ stream_id: 2, name: "Movie", category_id: 4 }],
        get_series: [{ series_id: 8, name: "Show", category_id: 4 }],
        get_live_categories: [{ category_id: 4, category_name: "News" }],
        get_vod_categories: [{ category_id: 4, category_name: "Films" }],
        get_series_categories: [{ category_id: 4, category_name: "Drama" }],
      }[action];
    },
  });
  const id = f.add("xtream", { url: "https://iptv.example", username: "user", password: "secret" });
  const all = await (await f.request(`/api/catalog?connectionId=${id}`)).json();
  assert.deepEqual(all.items.map((item) => item.title), ["Channel"]);
  assert.deepEqual(all.categories.map((x) => x.id), ["live:4"]);
  const categories = await (await f.request(`/api/connections/${id}/categories`)).json();
  assert.deepEqual(categories.categories.map((x) => x.id), ["live:4"]);
  for (const kind of ["movie", "series"])
    assert.deepEqual((await (await f.request(`/api/catalog?connectionId=${id}&kind=${kind}`)).json()).items, []);
  assert.deepEqual((await (await f.request(`/api/catalog?connectionId=${id}&parentId=8`)).json()).items, []);
  const movie = await f.request(`/api/playback?connectionId=${id}&itemId=2&kind=movie`);
  assert.equal(movie.status, 404);
  assert.match((await movie.json()).error, /movies and series are not available/);
  assert.ok(!calls.some((action) => /vod|series/.test(action)), "on-demand lists are never fetched from the provider");
});

test("Xtream category IDs stay distinct across live, movies and series, including category zero", async (t) => {
  const f = await fixture(t, {
    remoteData: async (input) => {
      const action = new URL(input).searchParams.get("action");
      return {
        get_live_streams: [{ stream_id: 1, name: "Channel", category_id: 4 }],
        get_vod_streams: [
          { stream_id: 2, name: "Movie", category_id: 4 },
          { stream_id: 3, name: "Unfiled", category_id: 0 },
        ],
        get_series: [{ series_id: 8, name: "Show", category_id: 4 }],
        get_live_categories: [{ category_id: 4, category_name: "News" }],
        get_vod_categories: [
          { category_id: 4, category_name: "Films" },
          { category_id: 0, category_name: "Other" },
        ],
        get_series_categories: [{ category_id: 4, category_name: "Drama" }],
      }[action];
    },
  });
  const id = f.add("xtream", {
    url: "https://iptv.example",
    username: "user",
    password: "secret",
  });
  const all = await (await f.request(`/api/catalog?connectionId=${id}`)).json();
  assert.equal(all.categories.length, 4);
  assert.deepEqual(
    Object.fromEntries(
      all.items.map((item) => [item.title, item.categoryLabel]),
    ),
    {
      Channel: "News",
      Movie: "Films",
      Unfiled: "Other",
      Show: "Drama",
    },
  );
  assert.deepEqual(
    new Set(all.categories.map((x) => x.id)),
    new Set(["movie:4", "movie:0", "series:4", "live:4"]),
  );
  for (const [category, title] of [
    ["live:4", "Channel"],
    ["movie:4", "Movie"],
    ["series:4", "Show"],
    ["movie:0", "Unfiled"],
  ]) {
    const list = await (
      await f.request(
        `/api/catalog?connectionId=${id}&category=${encodeURIComponent(category)}`,
      )
    ).json();
    assert.deepEqual(
      list.items.map((x) => x.title),
      [title],
    );
  }
  const legacy = await (
    await f.request(`/api/catalog?connectionId=${id}&kind=movie&category=4`)
  ).json();
  assert.deepEqual(
    legacy.items.map((x) => x.title),
    ["Movie"],
  );
});

test("Xtream next episode follows numeric season/episode order independently of search and pagination", async (t) => {
  const f = await fixture(t, {
    remoteData: async () => ({
      info: { series_id: 999, name: "Series" },
      episodes: {
        2: [
          { id: 23, episode_num: 3, title: "Season 2 end" },
          { id: 21, episode_num: 1, title: "Season 2 start" },
        ],
        10: [{ id: 101, episode_num: 1, title: "Season 10" }],
        1: [
          { id: 12, episode_num: 2, title: "Season 1 end" },
          { id: 11, episode_num: 1, title: "Pilot" },
        ],
      },
    }),
  });
  const id = f.add("xtream", {
    url: "https://iptv.example",
    username: "user",
    password: "secret",
  });
  const list = await (
    await f.request(`/api/catalog?connectionId=${id}&parentId=8&limit=1&page=2`)
  ).json();
  assert.equal(list.items[0].id, "8:12:mp4");
  assert.equal(list.hasMore, true);
  assert.deepEqual(
    list.categories.map((x) => x.name),
    ["Season 1", "Season 2", "Season 10"],
  );
  const { next } = await (
    await f.request(`/api/episodes?connectionId=${id}&itemId=8:12:mkv`)
  ).json();
  assert.equal(next.id, "8:21:mp4");
  assert.equal(next.seriesId, "8");
  assert.equal(next.seasonNumber, 2);
  assert.equal(next.episodeNumber, 1);
  const final = await (
    await f.request(`/api/episodes?connectionId=${id}&itemId=8:101:mp4`)
  ).json();
  assert.equal(final.next, null);
  assert.equal((await (await f.request(`/api/episodes?connectionId=${id}&itemId=8:999:mp4`)).json()).next, null, "an episode no longer listed has no next");
});









test('media requests reuse an authorized provider connection while forbidden addresses remain blocked',async t=>{
 if(!lan)return t.skip('No private LAN address');let opened=0;
 const server=http.createServer((req,res)=>res.end('segment'));server.on('connection',()=>opened++);await new Promise(resolve=>server.listen(0,'0.0.0.0',resolve));t.after(()=>{server.closeAllConnections();server.close();});
 const url=`http://${lan}:${server.address().port}/segment`;
 for(let i=0;i<2;i++){const response=await requestRemote(url,{allowedPrivateHosts:[lan]});await new Promise((resolve,reject)=>{response.on('data',()=>{});response.once('end',resolve);response.once('error',reject);});}
 assert.equal(opened,1);await assert.rejects(requestRemote(url),/restricted network/);
});

test('IPTV Home chooses recent provided posters while browsing retains titles without artwork',async t=>{
  const f=await fixture(t,{remoteData:async input=>{
    const action=new URL(input).searchParams.get('action');
    if(new URL(input).hostname==='empty-art.example'&&action==='get_vod_streams')return [{stream_id:9,name:'No artwork supplied'}];
    if(action==='get_vod_streams')return [
      {stream_id:1,name:'Newest without artwork',added:'1900000000'},
      {stream_id:2,name:'Newest with artwork',added:'1800000000',stream_icon:'https://images.example/two.jpg'},
      {stream_id:3,name:'Older with artwork',added:'1700000000',stream_icon:'https://images.example/three.jpg'},
      {stream_id:4,name:'Invalid artwork',added:'1850000000',stream_icon:'http://127.0.0.1/private'},
    ];
    return [];
  }});
  const id=f.add('xtream',{url:'https://iptv.example',username:'user',password:'secret'});
  const normal=await(await f.request(`/api/catalog?connectionId=${id}&kind=movie&sort=recent`)).json();
  assert.equal(normal.items.length,4);assert.equal(normal.items[0].id,'1');
  const home=await(await f.request(`/api/catalog?connectionId=${id}&kind=movie&sort=recent&artwork=prefer`)).json();
  assert.deepEqual(home.items.map(i=>i.id),['2','3']);assert.ok(home.items.every(i=>i.poster.startsWith('/api/media/a_')));
  // A catalog entirely without artwork still remains usable on Home.
  f.connections.get(id).config.url='https://empty-art.example';
  const noArt=await(await f.request(`/api/catalog?connectionId=${id}&kind=movie&artwork=prefer`)).json();
  assert.equal(noArt.items[0].id,'9');
});
test('IPTV catalog stays cached across elapsed time; only explicit refresh refetches and failures retain it',async t=>{
  let calls=0,fail=false;
  const f=await fixture(t,{remoteData:async input=>{
    const action=new URL(input).searchParams.get('action');
    if(action==='get_vod_streams'){calls++;if(fail)throw Object.assign(new Error('Unavailable'),{status:524});return [{stream_id:calls,name:'Film '+calls}];}
    return [];
  }});
  const id=f.add('xtream',{url:'https://iptv.example',username:'user',password:'secret'}),endpoint=`/api/catalog?connectionId=${id}&kind=movie`;
  assert.equal((await(await f.request(endpoint)).json()).items[0].title,'Film 1');
  const original=Date.now;Date.now=()=>original()+10*60_000;
  try{assert.equal((await(await f.request(endpoint)).json()).items[0].title,'Film 1');assert.equal(calls,1);}finally{Date.now=original;}
  fail=true;assert.equal((await f.request(endpoint+'&refresh=1')).status,524);
  assert.equal((await(await f.request(endpoint)).json()).items[0].title,'Film 1');assert.equal(calls,2);
  fail=false;assert.equal((await(await f.request(endpoint+'&refresh=1')).json()).items[0].title,'Film 3');
  f.connections.get(id).config.password='new-secret';
  assert.equal((await(await f.request(endpoint)).json()).items[0].title,'Film 4');
});

test('a pending manual IPTV refresh does not delay readers of the saved catalog',async t=>{
  let release,started,refreshing=false;
  const ready=new Promise(r=>{started=r;}),f=await fixture(t,{remoteData:async input=>{
    if(new URL(input).searchParams.get('action')!=='get_vod_streams')return [];
    if(refreshing){started();await new Promise(r=>{release=r;});return [{stream_id:2,name:'New film'}];}
    return [{stream_id:1,name:'Saved film'}];
  }});
  const id=f.add('xtream',{url:'https://iptv.example'}),endpoint=`/api/catalog?connectionId=${id}&kind=movie`;
  await f.request(endpoint);refreshing=true;
  const update=f.request(endpoint+'&refresh=1');await ready;
  try{
    const read=await f.request(endpoint,{signal:AbortSignal.timeout(1000)});
    assert.equal((await read.json()).items[0].title,'Saved film');
  }finally{release();await update;}
  assert.equal((await(await f.request(endpoint)).json()).items[0].title,'New film');
});


test("YouTube playback resolves through InnerTube first and keeps yt-dlp as the fallback", async (t) => {
  const calls = [];
  const innertube = {
    mode: (c) => c.config.authMode === 'innertube',
    test: async () => true,
    resolve: async (_req, c, id) => {
      calls.push(['innertube', c?.id, id]);
      if (id === 'abcdefghijk') return { via: 'innertube-tv', isLive: false, video: { url: 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&sig=private', headers: {} }, audio: { url: 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=140&sig=private', headers: {} } };
      if (id === 'liveliveliv') return { isLive: true };
      return null;
    },
  };
  const f = await fixture(t, {
    innertube,
    resolveYouTube: async (id) => {
      calls.push(['yt-dlp', id]);
      return { video: { url: 'https://test.googlevideo.com/live.m3u8', headers: {}, hls: true }, audio: null, isLive: id === 'liveliveliv' };
    },
  });
  const id = f.add('youtube', { authMode: 'innertube', tvRefreshToken: 'rt' });
  const direct = await (await f.request(`/api/playback?connectionId=${id}&itemId=abcdefghijk`)).json();
  assert.equal(direct.streamKind, 'dual-input');
  assert.equal(direct.via, 'innertube-tv');
  assert.match(direct.url, /^\/api\/media\//);
  assert.match(direct.audioUrl, /^\/api\/media\//);
  assert.ok(!JSON.stringify(direct).includes('private'));
  const live = await (await f.request(`/api/playback?connectionId=${id}&itemId=liveliveliv`)).json();
  assert.equal(live.type, 'hls');
  assert.equal(live.isLive, true);
  assert.equal(live.streamKind, 'direct-file');
  const fallback = await (await f.request(`/api/playback?connectionId=${id}&itemId=zzzzzzzzzzz`)).json();
  assert.equal(fallback.type, 'hls');
  assert.deepEqual(calls, [['innertube', id, 'abcdefghijk'], ['innertube', id, 'liveliveliv'], ['yt-dlp', 'liveliveliv'], ['innertube', id, 'zzzzzzzzzzz'], ['yt-dlp', 'zzzzzzzzzzz']]);
  assert.equal((await f.request(`/api/connections/${id}/test`, { method: 'POST' })).status, 200);
});

test("a YouTube size chosen in the player reaches InnerTube and yt-dlp, and the answer lists the sizes on offer", async (t) => {
  const asked = [], codecs = [];
  const qualities = [{ height: 1080, fps: 60 }, { height: 720, fps: 30 }];
  const innertube = {
    mode: (c) => c.config.authMode === 'innertube',
    resolve: async (_req, _c, id, _signal, options) => {
      asked.push(['innertube', id, options?.height]); codecs.push(options?.codecs);
      if (id === 'zzzzzzzzzzz') return null;
      return { via: 'innertube-tv', isLive: false, picture: { height: options?.height || 720, fps: options?.height === 1080 ? 60 : 30 }, qualities,
        video: { url: 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=299', headers: {} }, audio: { url: 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=140', headers: {} } };
    },
  };
  const f = await fixture(t, { innertube, resolveYouTube: async (id, _signal, options) => {
    asked.push(['yt-dlp', id, options?.height]);
    return { video: { url: 'https://test.googlevideo.com/v.mp4', headers: {} }, audio: null, isLive: false };
  } });
  const id = f.add('youtube', { authMode: 'innertube', tvRefreshToken: 'rt' });
  const chosen = await (await f.request(`/api/playback?connectionId=${id}&itemId=abcdefghijk&height=1080&codecs=av1,vp9,hevc`)).json();
  assert.deepEqual(chosen.youtubeQualities, qualities);
  assert.equal(chosen.youtubeHeight, 1080);
  assert.deepEqual(chosen.youtubePicture, { height: 1080, fps: 60 });
  const automatic = await (await f.request(`/api/playback?connectionId=${id}&itemId=abcdefghijk&height=2160`)).json();
  assert.equal(automatic.youtubeHeight, undefined, 'a size YouTube has no H.264 track for is automatic');
  assert.deepEqual(automatic.youtubePicture, { height: 720, fps: 30 });
  const fallback = await (await f.request(`/api/youtube/resolve/zzzzzzzzzzz?height=480`)).json();
  assert.equal(fallback.youtubeHeight, 480);
  assert.ok(fallback.youtubeQualities.every((size) => size.upTo), 'yt-dlp cannot list sizes, so the choices are ceilings');
  assert.deepEqual(asked, [['innertube', 'abcdefghijk', 1080], ['innertube', 'abcdefghijk', undefined], ['innertube', 'zzzzzzzzzzz', 480], ['yt-dlp', 'zzzzzzzzzzz', 480]]);
  assert.deepEqual(codecs, [['av1', 'vp9'], [], []], 'and so do the formats this screen plays');
});

test('TMDB pictures are asked for at the size they are shown; other addresses are left alone',()=>{
  assert.equal(tmdbSized('https://image.tmdb.org/t/p/original/abc.jpg','w342'),'https://image.tmdb.org/t/p/w342/abc.jpg');
  assert.equal(tmdbSized('https://image.tmdb.org/t/p/w600_and_h900_bestv2/abc.jpg','w342'),'https://image.tmdb.org/t/p/w342/abc.jpg');
  assert.equal(tmdbSized('http://image.tmdb.org/t/p/w500/abc.jpg?x=1','w300'),'http://image.tmdb.org/t/p/w300/abc.jpg?x=1');
  for(const other of ['https://images.example/t/p/original/abc.jpg','https://image.tmdb.org/other/abc.jpg','not a url','',undefined])
    assert.equal(tmdbSized(other,'w342'),other);
});
test('IPTV series carry a TMDB backdrop for their details page, and episodes use still-sized pictures',async t=>{
  const f=await fixture(t,{remoteData:async input=>{
    const action=new URL(input).searchParams.get('action');
    if(action==='get_series')return [
      {series_id:1,name:'With backdrop',cover:'https://image.tmdb.org/t/p/original/c.jpg',backdrop_path:['https://image.tmdb.org/t/p/original/b.jpg']},
      {series_id:2,name:'Without backdrop',cover:'https://image.tmdb.org/t/p/original/d.jpg',backdrop_path:[]},
    ];
    return [];
  }});
  const id=f.add('xtream',{url:'https://iptv.example',username:'user',password:'secret'});
  const body=await(await f.request(`/api/catalog?connectionId=${id}&kind=series`)).json();
  const byId=Object.fromEntries(body.items.map(i=>[i.id,i]));
  assert.match(byId['1'].backdrop,/^\/api\/media\/a_/);assert.equal(byId['2'].backdrop,undefined);
  const [episode]=parseXtreamEpisodes({series_id:1,info:{name:'Show',cover:'https://image.tmdb.org/t/p/original/c.jpg'},episodes:{1:[{id:5,episode_num:1,info:{movie_image:'https://image.tmdb.org/t/p/original/e.jpg'}}]}},'c');
  assert.equal(episode.poster,'https://image.tmdb.org/t/p/w300/e.jpg');
});

test('program guide text is decoded only when it is base64 of readable text',()=>{
  assert.equal(epgText(Buffer.from('World Tonight').toString('base64')),'World Tonight');
  for(const plain of ['News','Test','ABCD','Match of the Day']) assert.equal(epgText(plain),plain);
  assert.equal(epgText(undefined),'');
  const programs=epgPrograms({epg_listings:[
    {title:Buffer.from('Later').toString('base64'),start_timestamp:'1700003600',stop_timestamp:'1700007200'},
    {title:'Earlier',start_timestamp:'1700000000',stop_timestamp:'1700003600'},
    {title:'Broken',start_timestamp:'1700009000',stop_timestamp:'1700008000'},
    {title:'No times'},
  ]});
  assert.deepEqual(programs.map(p=>p.title),['Earlier','Later']);
  assert.equal(programs[0].start,new Date(1700000000000).toISOString());
});
test('guide times given as text are read by the clock of the provider, unless they name a zone',()=>{
  // New York, on the day its clocks go back at 06:00 UTC.
  const back=Date.parse('2026-11-01T06:00:00Z')/1000,clock=seconds=>(seconds<back?-4:-5)*3600;
  const times=(start,end,more={})=>epgPrograms({epg_listings:[{title:'One',start,end,...more}]},clock).map(p=>[p.start,p.end])[0];
  assert.deepEqual(times('2026-10-31 20:00:00','2026-10-31 21:30:00'),['2026-11-01T00:00:00.000Z','2026-11-01T01:30:00.000Z']);
  assert.deepEqual(times('2026-11-01 00:30','2026-11-01T03:00:00',{start_timestamp:0,stop_timestamp:'0'}),['2026-11-01T04:30:00.000Z','2026-11-01T08:00:00.000Z']);
  assert.deepEqual(times('2026-11-01T00:30:00Z','2026-11-01 03:00:00 +0100'),['2026-11-01T00:30:00.000Z','2026-11-01T02:00:00.000Z']);
  assert.deepEqual(times('nonsense','2026-11-01 03:00:00',{start_timestamp:String(back)}),['2026-11-01T06:00:00.000Z','2026-11-01T08:00:00.000Z']);
  assert.equal(times('nonsense','2026-11-01 03:00:00'),undefined);assert.equal(times('',''),undefined);
});
test('the guide view gets many channels in one request, cached, with failures kept to their channel',async t=>{
  const asked=[];let active=0,most=0;
  const f=await fixture(t,{remoteData:async input=>{
    const u=new URL(input),action=u.searchParams.get('action');
    if(action!=='get_short_epg')return [];
    const id=u.searchParams.get('stream_id');asked.push(id);
    active++;most=Math.max(most,active);await new Promise(r=>setTimeout(r,5));active--;
    if(id==='13')throw Object.assign(new Error('Unavailable'),{status:502});
    const now=Math.floor(Date.now()/1000);
    return {epg_listings:[{title:Buffer.from(`Show on ${id}`).toString('base64'),start_timestamp:String(now-600),stop_timestamp:String(now+1800)}]};
  }});
  const id=f.add('xtream',{url:'https://iptv.example',username:'user',password:'secret'});
  const channels=Array.from({length:20},(_,i)=>String(i+1));
  const body=await(await f.request(`/api/epg/guide?connectionId=${id}&ids=${channels.join(',')}`)).json();
  assert.equal(body.guides['1'][0].title,'Show on 1');
  assert.deepEqual(body.failed,['13']);assert.equal(body.guides['13'],undefined);
  assert.ok(most<=6,`at most 6 provider requests at once, saw ${most}`);
  const again=await(await f.request(`/api/epg/guide?connectionId=${id}&ids=1,2,13`)).json();
  assert.equal(again.guides['2'][0].title,'Show on 2');
  // Cached schedules are not asked for again; the failed one is retried.
  assert.equal(asked.filter(x=>x==='1').length,1);assert.equal(asked.filter(x=>x==='13').length,2);
  assert.equal((await f.request(`/api/epg/guide?connectionId=${id}&ids=1,x`)).status,400);
  assert.equal((await f.request(`/api/epg/guide?connectionId=${id}&ids=${Array.from({length:41},(_,i)=>i+1).join(',')}`)).status,400);
});
test('the guide of one channel begins with what is on, and does not fetch the channel list for it',async t=>{
  const asked=[];
  const f=await fixture(t,{remoteData:async input=>{
    const action=new URL(input).searchParams.get('action');asked.push(action);
    if(action!=='get_short_epg')return [];
    const now=Math.floor(Date.now()/1000);
    return {epg_listings:Array.from({length:12},(_,i)=>({title:`Hour ${i-3}`,start_timestamp:String(now+(i-3)*3600-60),stop_timestamp:String(now+(i-2)*3600-60)}))};
  }});
  const id=f.add('xtream',{url:'https://iptv.example',username:'user',password:'secret'});
  const {programs}=await(await f.request(`/api/epg?connectionId=${id}&itemId=7`)).json();
  assert.deepEqual([programs[0].title,programs.length],['Hour 0',9]);assert.deepEqual(asked,['get_short_epg']);
});
test('the guide view leaves out channels outside the categories shared with an account',async t=>{
  const f=await fixture(t,{remoteData:async input=>{
    const u=new URL(input),action=u.searchParams.get('action');
    if(action==='get_live_streams')return [{stream_id:1,name:'Shared',category_id:'5'},{stream_id:2,name:'Private',category_id:'6'}];
    if(action==='get_short_epg'){const now=Math.floor(Date.now()/1000);return {epg_listings:[{title:'X',start_timestamp:String(now),stop_timestamp:String(now+60)}]};}
    return [];
  }});
  const id=f.add('xtream',{url:'https://iptv.example',username:'user',password:'secret',loadedCategories:['live:5']});
  const body=await(await f.request(`/api/epg/guide?connectionId=${id}&ids=1,2`)).json();
  assert.ok(body.guides['1']);assert.deepEqual(body.failed,['2']);
});
