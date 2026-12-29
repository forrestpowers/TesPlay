import { plainText, mediaDate } from "./text.js";
import { createYouTubeResolver, validateYouTubeId } from "./youtube.js";
import { createSponsorBlock } from "./sponsorblock.js";
import { readSubtitles } from "./youtube-subtitles.js";
import { createInnertubeService, registerInnertubeRoutes, youtubeCodecs, youtubeHeight, YOUTUBE_HEIGHTS } from "./youtube-innertube.js";
import { createSabrBridge } from "./youtube-sabr.js";
import { createProviderCache, pacer, plausible } from "./provider-cache.js";
import { createCatalogRefresh } from "./catalog-refresh.js";
import { createProgramGuide } from "./program-guide.js";
import { archivePath, joinGuides, keptSince, parseCatchupId, providerClock } from "./catchup.js";
import { RECORDED_LATE } from "./recording.js";
import { marksHeavy } from "./catalog-text.js";
import { queryIndexes, tmdbSized, TMDB_CARD, TMDB_STILL, TMDB_BACKDROP } from "./catalog-index.js";
import { categoryLoaded } from './iptv-selection.js';
import { validateConnection } from './connection-routes.js';
import { lightEnough } from "./transcoder.js";
import { createTitleFiles } from "./title-files.js";
import { STREAM_TAKEN } from "./account-streams.js";
import { rateLimit } from "express-rate-limit";
import { createHash } from "node:crypto";
import path from "node:path";
import {
  createMediaService,
  remoteData,
  requestRemote,
  validateRemoteUrl,
  providerError,
} from "./media.js";

const array = (value) =>
  value == null ? [] : Array.isArray(value) ? value : [value];
const numeric = (input) => {
  if (!/^\d{1,20}$/.test(String(input)))
    throw providerError("Invalid media identifier.");
  return String(input);
};
const cleanText = plainText;
/**
 * Kinds of files the player has no reader for, by their usual names, whatever the picture in them: they are
 * always converted. Nor could TesPlay read their header, so only the transcoder looks into them. It says
 * what a file really is, in FFmpeg's names; providers call many a file something else.
 */
const UNREADABLE = /^(?:avi|divx|mpe?g|vob|wmv|asf|flv|rm|rmvb)$/i, READABLE = /\b(?:matroska|mp4|mpegts)\b/;
const unreadable = (probe, extension) => probe?.container ? !READABLE.test(probe.container) : UNREADABLE.test(extension);
const privateHosts = (url) => [
  validateRemoteUrl(url).hostname.replace(/^\[|\]$/g, ""),
];
const pageData = (query) => ({
  page: Math.min(10000, Math.max(1, Number.parseInt(query.page, 10) || 1)),
  limit: Math.min(100, Math.max(1, Number.parseInt(query.limit, 10) || 60)),
  q: String(query.q || "")
    .trim()
    .slice(0, 200),
  category: String(query.category || ""),
});
/**
 * Whether a probed IPTV movie or episode needs converting for the browser:
 * video other than H.264 (most IPTV films are H.265), or audio WebCodecs and
 * TesPlay's own decoders cannot play (DTS, TrueHD and the like). AC-3 and
 * E-AC-3 play in a browser that says it decodes them itself (`dolby`).
 */
export function titleNeedsConversion(probe, { dolby = false } = {}) {
  if (!probe?.video) return false;
  if (probe.video.codec !== "h264") return true;
  return !!probe.audio && !["aac", "mp3", "mp2", "opus", "flac", "vorbis", ...(dolby ? ["ac3", "eac3"] : [])].includes(probe.audio.codec);
}

/**
 * How a probed IPTV movie or episode plays: null to play it directly, or the
 * conversion. Car mode (720 or 480) brings any title to that size; otherwise
 * only titles the browser cannot decode are converted, at up to 1080p. Films
 * keep their own frame rate; 50/60 fps sources are halved.
 *
 * A picture that needs no work is never re-encoded: an H.264 title whose sound
 * alone is in the way, or one already light enough for the car mode size, has
 * its picture passed through (`copyVideo`), or plays directly (`direct`) when
 * its sound is fine too. HDR titles have their colours converted (`hdr`).
 *
 * `anew`: the browser cannot begin with the title's own picture at this place, or cannot read the
 * file at all, so nothing but converting it will do.
 */
export function planTitleConversion(probe, carHeight = null, { dolby = false, anew = false } = {}) {
  const video = probe?.video;
  if (!video) return null;
  const needed = titleNeedsConversion(probe, { dolby });
  const converting = { ...(video.fps > 31 ? { fps: 30 } : {}), ...(video.hdr ? { hdr: video.hdr } : {}) };
  if (!carHeight) {
    if (!needed && !anew) return null;
    return video.codec === "h264" && video.eightBit && !anew ? { height: 1080, copyVideo: true } : { height: 1080, ...converting };
  }
  if (!anew && lightEnough(probe, carHeight))
    return needed ? { height: carHeight, copyVideo: true, carModeHeight: carHeight } : { direct: true, carModeHeight: carHeight };
  return { height: carHeight, ...converting, carModeHeight: carHeight };
}

export function paginate(items, query = {}) {
  const { page, limit, q, category } = pageData(query);
  const filtered = items.filter(
    (item) =>
      (!q || item.title.toLowerCase().includes(q.toLowerCase())) &&
      (!category || item.category === category),
  );
  if(query.sort === "recent") filtered.sort((a,b)=>(Date.parse(b.publishedAt || b.addedAt || "")||0)-(Date.parse(a.publishedAt || a.addedAt || "")||0));
  return {
    items: filtered.slice((page - 1) * limit, page * limit),
    hasMore: filtered.length > page * limit,
  };
}

export function parseM3U(text, baseUrl) {
  const entries = [];
  let info = null;
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("#EXTINF:")) {
      const attributes = Object.fromEntries(
        [...line.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]),
      );
      const comma = line.match(/,(?=(?:[^"\n]*"[^"\n]*")*[^"\n]*$)/);
      info = {
        title: cleanText(
          comma
            ? line.slice(comma.index + 1)
            : attributes["tvg-name"] || "Untitled channel",
        ),
        logo: attributes["tvg-logo"],
        category: attributes["group-title"] || "",
        epgId: attributes["tvg-id"] || "",
      };
    } else if (line && !line.startsWith("#")) {
      try {
        const url = validateRemoteUrl(new URL(line, baseUrl)).toString();
        entries.push({
          ...info,
          title: info?.title || `Channel ${entries.length + 1}`,
          id: createHash("sha256").update(url).digest("hex").slice(0, 32),
          url,
        });
      } catch {
        /* Skip unsupported schemes instead of turning them into proxy requests. */
      }
      info = null;
    }
  }
  return entries;
}

const episodeOrder = (a, b) =>
  (a.seasonNumber ?? 0) - (b.seasonNumber ?? 0) ||
  (a.episodeNumber ?? 0) - (b.episodeNumber ?? 0) ||
  a.id.localeCompare(b.id, undefined, { numeric: true });
const episodeNumber = (value, fallback) => {
  const n = Number(value);
  return value !== undefined &&
    value !== null &&
    value !== "" &&
    Number.isSafeInteger(n) &&
    n >= 0
    ? n
    : fallback;
};

/**
 * Program guide text: base64 on most Xtream panels, plain on some. Decoded only when the
 * result is readable text, so a plain title that happens to look like base64 is kept.
 */
export function epgText(value) {
  const text = String(value ?? "").trim();
  if (text.length >= 4 && text.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    const decoded = Buffer.from(text, "base64").toString("utf8");
    if (decoded.trim() && !decoded.includes("\uFFFD") && !/[\u0000-\u0008\u000E-\u001F\u007F]/.test(decoded)) return cleanText(decoded);
  }
  return cleanText(text);
}
/** Whether a guide gives all its times as stamps; its texts show the provider's own clock. */
export const epgStamped = (data) => array(data?.epg_listings).every((x) => Number(x?.start_timestamp) > 0 && Number(x?.stop_timestamp) > 0);
/**
 * An Xtream `get_short_epg` or `get_simple_data_table` answer as programs in time order, with ISO start and end.
 * `clock` says how far the provider's clock is ahead of UTC at a time (see catchup.js), for texts that name no zone.
 */
export function epgPrograms(data, clock = () => 0) {
  const read = (value) => {
    const text = String(value ?? "").trim(), shown = /(?:Z|UTC|GMT|[+-]\d\d:?\d\d)$/i.test(text) ? NaN : Date.parse(`${text}Z`) / 1000;
    // Twice, because the clock may be put forward or back between the time as it is shown and the one it stands for.
    return Number.isFinite(shown) ? (shown - clock(shown - clock(shown))) * 1000 : Date.parse(text);
  };
  const time = (stamp, text) => {
    const value = Number(stamp) > 0 ? Number(stamp) * 1000 : read(text);
    return Number.isFinite(value) && value > 0 ? value : null;
  };
  return array(data?.epg_listings)
    .map((x) => ({ x, start: time(x?.start_timestamp, x?.start), end: time(x?.stop_timestamp, x?.end ?? x?.stop) }))
    .filter(({ start, end }) => start !== null && end !== null && end > start)
    .sort((a, b) => a.start - b.start)
    .map(({ x, start, end }) => ({
      title: epgText(x.title) || "Untitled",
      description: epgText(x.description),
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
    }));
}

export { tmdbSized, TMDB_CARD, TMDB_STILL, TMDB_BACKDROP };
// A provider's whole film list can run to tens of megabytes; it is read on a second thread.
const LISTING_MAX_BYTES = 256 * 1024 * 1024;

export function parseXtreamEpisodes(data, connectionId) {
  const seriesId = numeric(data.series_id || data.info?.series_id || "0");
  const items = Object.entries(data.episodes || {}).flatMap(
    ([season, episodes]) =>
      array(episodes).flatMap((episode, index) => {
        if (!episode || !/^\d{1,20}$/.test(String(episode.id))) return [];
        const seasonNumber = episodeNumber(
          episode.season,
          episodeNumber(season, 0),
        );
        const number = episodeNumber(episode.episode_num, index + 1);
        const extension = /^[a-z0-9]{1,8}$/i.test(
          episode.container_extension || "",
        )
          ? episode.container_extension
          : "mp4";
        return [
          {
            id: `${seriesId}:${numeric(episode.id)}:${extension}`,
            connectionId,
            seriesId,
            seasonNumber,
            episodeNumber: number,
            title: cleanText(episode.title || `Episode ${number}`),
            type: "episode",
            source: "IPTV",
            subtitle: cleanText(data.info?.name),
            description: cleanText(episode.info?.plot),
            duration: Number(episode.info?.duration_secs) || undefined,
            category: `Season ${seasonNumber}`,
            poster: episode.info?.movie_image ? tmdbSized(episode.info.movie_image, TMDB_STILL) : tmdbSized(data.info?.cover, TMDB_CARD),
          },
        ];
      }),
  );
  return [...new Map(items.map((item) => [item.id, item])).values()].sort(
    episodeOrder,
  );
}

export function registerProviderRoutes(app, ctx, dependencies = {}) {
  const fetchData = dependencies.remoteData || remoteData;
  const media = ctx.media || createMediaService(ctx);
  const resolveYouTube = dependencies.resolveYouTube || createYouTubeResolver();
  const { cacheKey, contentKey, catalogCached, cachedAt, catalogIndex, listTimes, renewList, renewIndex, tidy, forget } = createProviderCache(ctx);
  // Settings that change or remove a connection drop what is held in memory for it.
  ctx.forgetCatalog = (id) => {
    forget(id);
    guide.forget(id);
    clocks.delete(id);
    ctx.deleteGuides?.(id);
    innertube?.forgetPages?.(id);
  };
  const request = dependencies.requestRemote || requestRemote;
  const route = (fn) => (req, res, next) =>
    Promise.resolve(fn(req, res)).catch(next);
  const connection = (req, id, type) => {
    const c = ctx.getConnection(req, String(id || ""));
    if (type && c.type !== type)
      throw providerError("Incorrect connection type.");
    return c;
  };
  const permitted = (req,c,value) => categoryLoaded(c,value) && (ctx.canAccess ? ctx.canAccess(req,c,value) : true);
  const ensure = (req,c,value) => { if (!categoryLoaded(c,value)) throw providerError('This category is not loaded. Enable it in IPTV settings.',403); if(ctx.assertAccess) ctx.assertAccess(req,c,value); };
  const saveConfig = (req, c, config) => {
    // A token refresh must not overwrite settings edited during the request.
    const current = ctx.getConnection(req, c.id);
    return ctx.saveConnection(req, {
      id: c.id,
      type: c.type,
      name: current.name,
      config: { ...current.config, ...config },
    }, { allowShared: true });
  };
  // InnerTube (signed-in TV client) browsing and stream resolution; pass innertube: null to disable.
  const innertube = dependencies.innertube === undefined
    ? createInnertubeService({ getConnection: (req, id) => ctx.getConnection(req, id), saveConfig,
      sabr: createSabrBridge({ cacheDir: path.resolve(ctx.dataDir || process.env.DATA_DIR || "data", "youtube-cache") }) })
    : dependencies.innertube;
  const art = (req, c, url, headers = {}) => {
    if (!url) return undefined;
    try {
      const u = validateRemoteUrl(url);
      return media.register(req, c, {
        kind: "artwork",
        url: u.toString(),
        headers:
          c.config.url && new URL(c.config.url).origin === u.origin
            ? headers
            : {},
        allowedPrivateHosts: c.config.url ? privateHosts(c.config.url) : [],
      });
    } catch {
      return undefined;
    }
  };
  const itemBase = (c, data) => ({
    connectionId: c.id,
    source: c.type === "youtube" ? "YouTube" : c.name,
    providerType: c.type,
    ...data,
  });
  function xtreamUrl(c, action, params = {}) {
    const u = validateRemoteUrl(c.config.url);
    u.pathname = u.pathname.replace(
      /\/?(?:player_api\.php)?$/,
      "/player_api.php",
    );
    u.search = new URLSearchParams({
      username: c.config.username || "",
      password: c.config.password || "",
      ...(action ? { action } : {}),
      ...params,
    }).toString();
    return u;
  }
  async function xtream(c, action, params = {}, signal) {
    const result = await fetchData(xtreamUrl(c, action, params), {
      allowedPrivateHosts: privateHosts(c.config.url), gzip: true, ...(signal ? { signal } : {}),
    });
    if (result?.user_info && String(result.user_info.auth) !== "1")
      throw providerError("The IPTV provider rejected these credentials.");
    return result;
  }
  /** The provider's address that its streams' addresses begin with. */
  function streamBase(c) {
    const u = validateRemoteUrl(c.config.url);
    u.pathname = u.pathname.replace(/\/?(?:player_api\.php)?$/, "/");
    u.search = "";
    return u.toString();
  }
  /** How many streams at a time the account allows, 0 without a limit, and how many are open. NaN where the provider does not say. */
  async function streamsOf(c, signal) {
    const { max_connections: most, active_cons: open } = (await xtream(c, undefined, {}, signal)).user_info ?? {};
    const [allowed, used] = [most, open].map((count) => /^\d+$/.test(count ?? "") ? Number(count) : NaN);
    return { allowed, used };
  }
  /** Asks for a channel as one stream, and leaves it again: the status of the answer, or null where that could be one stream too many. */
  const asStream = (c, url) => async (signal) => {
    const { allowed, used } = await streamsOf(c, signal);
    if (!(allowed === 0 || allowed > 1 && !(used >= allowed))) return null;
    const answer = await request(url, { allowedPrivateHosts: privateHosts(c.config.url), signal });
    answer.destroy();
    return answer.statusCode;
  };
  /**
   * A film, series or channel list as the provider sends it, compressed when it can. It is read
   * on a second thread while it arrives, because a long list would otherwise hold up every
   * other request.
   */
  async function xtreamListing(c, action, params = {}, signal, gzip = true) {
    if (dependencies.remoteData) return { value: await xtream(c, action, params, signal) };
    const response = await request(xtreamUrl(c, action, params), {
      allowedPrivateHosts: privateHosts(c.config.url), signal, headers: gzip ? { "Accept-Encoding": "gzip" } : {},
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      response.resume();
      throw providerError(
        `Provider returned HTTP ${response.statusCode}. Check the connection and permissions.`,
        response.statusCode === 401 || response.statusCode === 403 ? 400 : 502,
      );
    }
    return { stream: response, maxBytes: LISTING_MAX_BYTES, ...(gzip && response.headers?.["content-encoding"] ? { plain: () => xtreamListing(c, action, params, signal, false) } : {}) };
  }
  async function readPlaylist(c, signal) {
    return parseM3U(
      c.config.content || (await fetchData(c.config.url, {
        text: true, gzip: true, ...(signal ? { signal } : {}),
        allowedPrivateHosts: privateHosts(c.config.url),
        maxBytes: 32 * 1024 * 1024,
      })),
      c.config.url || 'https://playlist.invalid/',
    );
  }
  async function playlist(c, force = false) {
    return catalogCached(c, 'playlist', () => readPlaylist(c), force);
  }
  const xtreamActions = { movie: 'get_vod_streams', series: 'get_series', live: 'get_live_streams' };
  // IPTV providers' movies and series are mostly H.265, which the car cannot decode without a
  // transcoder, so only live channels are offered unless IPTV_ON_DEMAND=1 turns them back on.
  const iptvOnDemand = dependencies.iptvOnDemand ?? process.env.IPTV_ON_DEMAND === '1';
  const IPTV_KINDS = iptvOnDemand ? ['live', 'movie', 'series'] : ['live'];
  const iptvOnDemandOff = () => providerError('IPTV movies and series are not available.', 404);
  /** The provider lists one kind of title is made of: all of them in one, or one per chosen category. */
  function xtreamLists(c, kind) {
    const action = xtreamActions[kind], selected = c.config.loadedCategories;
    if (!Array.isArray(selected)) return [{ name: action, load: (signal) => xtreamListing(c, action, {}, signal) }];
    return [...new Set(selected.filter(id => id.startsWith(`${kind}:`)))].map(id => ({
      name: `${action}:${id}`, load: (signal) => xtreamListing(c, action, { category_id: id.split(':')[1] }, signal),
    }));
  }
  /** The prepared list of one kind of title; see catalog-index.js. Made once, then read from memory. */
  async function xtreamIndex(c, kind, force = false) {
    const index = await catalogIndex(c, kind, xtreamLists(c, kind), { selected: Array.isArray(c.config.loadedCategories) ? c.config.loadedCategories : null, force });
    if (index.outdated && kind === "live") renewChannels(c, index);
    return index;
  }
  /**
   * Channels stored by an earlier version do not say whether they keep what they have shown. They are fetched again behind
   * the ones that are shown, rather than when they are old, and also where lists are not refreshed by themselves: there
   * nobody would learn of catch-up. One that fails, or whose answer is not believed, is left to that refresh.
   */
  const CHANNELS_MS = 12 * 3600_000, channelsTried = new Map();
  function renewChannels(c, { madeOf }) {
    const now = Date.now(), key = (name) => `${c.id}\n${name}`;
    const old = xtreamLists(c, "live").filter(({ name }) => madeOf.lists.get(name)?.parts.some((part) => part.outdated) && now - (channelsTried.get(key(name)) ?? 0) >= CHANNELS_MS);
    if (!old.length) return;
    for (const { name } of old) channelsTried.set(key(name), now);
    (async () => {
      for (const { name, load } of old) await renewList(c, "live", name, load).catch(() => {});
      await renewIndex(c, "live");
    })().catch(() => { /* With the next refresh. */ });
  }
  const categoryActions = { movie: 'get_vod_categories', series: 'get_series_categories', live: 'get_live_categories' };
  async function iptvCategories(c, kinds, force = false, draft = false) {
    const read = (resource, get) => draft ? get() : catalogCached(c, resource, get, force);
    if (c.type === 'm3u') return [...new Set((await (draft ? readPlaylist(c) : playlist(c, force))).map(x => x.category || '__ungrouped__'))]
      .map(id => ({ id, name: id === '__ungrouped__' ? 'Uncategorized' : id, kind: 'live' }));
    return (await Promise.all(kinds.map(async kind => {
      const raw = await read(`categories:${kind}`, () => xtream(c, categoryActions[kind]));
      return array(raw).filter(x => x?.category_id != null).map(x => ({
        id: `${kind}:${x.category_id}`, name: cleanText(x.category_name), kind,
      }));
    }))).flat();
  }
  // What is in the file of each IPTV movie or episode, and so how it plays; see title-files.js.
  const titles = createTitleFiles({ media, store: ctx });
  const titleOf = (c, kind, id) => ({ key: `${cacheKey(c)}:${kind}:${id}`, connectionId: c.id, fingerprint: cacheKey(c), name: `title:${kind}:${id}` });
  /**
   * The file behind a movie or episode, as the provider lists it: `{ extension, duration }`. Its
   * details ask for this, and so does Play a moment later, so the answer is kept for an hour. An
   * episode the answer does not have, and a file that does not open (`forget`), are asked for again.
   */
  const titleFiles = new Map();
  async function titleFile(c, kind, id, series) {
    const key = `${cacheKey(c)}:${kind}:${series ?? id}`, hit = titleFiles.get(key);
    const file = (extension, seconds) => ({ extension: String(extension || "mp4"), duration: Number(seconds) || 0 });
    let files = hit && Date.now() - hit.at < 3600000 ? hit.files : null;
    if (!files?.has(id)) {
      // Played before: its file is known, and so is what to do when it turns out to have changed.
      const title = titleOf(c, kind, id), known = titles.recall(title);
      if (known) return { extension: known.extension, duration: known.duration, forget: () => titles.forget(title) };
      if (kind === "episode") {
        const data = await xtream(c, "get_series_info", { series_id: series });
        files = new Map(Object.values(data.episodes || {}).flatMap(array).map((x) => [String(x.id), file(x.container_extension, x.info?.duration_secs)]));
      } else {
        const data = await xtream(c, "get_vod_info", { vod_id: id });
        files = new Map(data.movie_data ? [[id, file(data.movie_data.container_extension, data.info?.duration_secs)]] : []);
      }
      if (!files.has(id)) throw providerError(kind === "episode" ? "Episode not found." : "Movie not found.", 404);
      titleFiles.delete(key);
      titleFiles.set(key, { at: Date.now(), files });
      if (titleFiles.size > 200) titleFiles.delete(titleFiles.keys().next().value);
    }
    return { ...files.get(id), forget: () => titleFiles.delete(key) };
  }
  async function ensureXtream(req,c,kind,id) {
    if(!c.access && !Array.isArray(c.config.loadedCategories)) { const value={type:kind};ensure(req,c,value);return value; }
    const category=(await xtreamIndex(c,kind)).categoryOf(String(id));
    if(category===undefined) throw providerError('This title is not available.',404);
    const value={type:kind,category};ensure(req,c,value);return value;
  }
  // Lists are fetched again by themselves once they are this old (catalog-refresh.js); 0 leaves that to Refresh.
  const refreshHours = Math.max(0, Number(ctx.catalogRefreshHours ?? (process.env.CATALOG_REFRESH_HOURS || 12)) || 0);
  // Episodes of a series someone opens: new ones come out daily, so these are fetched again sooner,
  // behind the list that is shown. After a failure the provider is left alone for a while.
  const EPISODES_MS = Math.min(3, refreshHours) * 3600000, episodesTried = new Map(), renewing = new Map();
  function renewEpisodes(c, resource, ask) {
    const at = refreshHours ? cachedAt(c, resource) : undefined, key = `${c.id}:${resource}`, now = Date.now();
    if (at === undefined || now - at < EPISODES_MS || now - (episodesTried.get(key) ?? 0) < 10 * 60_000) return;
    episodesTried.set(key, now);
    if (episodesTried.size > 500) episodesTried.delete(episodesTried.keys().next().value);
    const episodes = (data) => Object.values(data?.episodes || {}).flatMap(array).length;
    renewing.set(key, catalogCached(c, resource, ask, true, (next, earlier) => plausible(episodes(next), episodes(earlier))).catch(() => {}).finally(() => renewing.delete(key)));
  }
  /** Added to an answer with episodes while newer ones are being fetched: the app then asks once more, for those. */
  const renewingNote = (c, seriesId) => (renewing.has(`${c.id}:series:${seriesId}`) ? { renewing: true } : {});
  async function xtreamEpisodes(req, c, seriesId, force = false) {
    const access=await ensureXtream(req,c,"series",seriesId);
    const resource = `series:${numeric(seriesId)}`;
    if (req.query.renewed === "1") await renewing.get(`${c.id}:${resource}`);
    const ask = () => xtream(c, "get_series_info", { series_id: numeric(seriesId) });
    const data = await catalogCached(c, resource, ask, force);
    if (!force) renewEpisodes(c, resource, ask);
    return parseXtreamEpisodes({ ...data, series_id: seriesId }, c.id).map(
      (item) => ({
        ...item,
        source: c.name,
        providerType: c.type, contentKind:"series", accessCategory:access?.category,
        poster: art(req, c, item.poster),
      }),
    );
  }
  const guide = createProgramGuide({ store: ctx, ask: async (c, streamId, limit) =>
    programsIn(c, await xtream(c, "get_short_epg", { stream_id: streamId, limit: String(limit) })) });
  /** What a guide says; the provider is asked for its clock only where that is needed to read the times. */
  const programsIn = async (c, data) => epgPrograms(data, epgStamped(data) ? undefined : await clockOf(c));

  /** The clock by which a provider's archive is addressed; asked for once an hour. */
  const CLOCK_MS = 3600_000, clocks = new Map();
  function clockOf(c) {
    const print = cacheKey(c), known = clocks.get(c.id);
    if (known?.print === print && Date.now() - known.at < CLOCK_MS) return known.clock;
    const made = { print, at: Date.now(), clock: xtream(c).then(({ server_info: info }) => providerClock(info)) };
    clocks.set(c.id, made);
    made.clock.catch(() => { if (clocks.get(c.id) === made) clocks.delete(c.id); });
    return made.clock;
  }
  /**
   * What a channel that keeps it for `days` has shown and will show, as far as its provider has a guide for that. Many a
   * guide goes back only for hours, but tells days ahead: so what it says is stored, and joined to what it said before.
   */
  const PAST_MS = 30 * 60_000, pastGuides = (c) => `past:${contentKey(c).slice(-8)}:`;
  async function askPast(c, channel, days, known, signal) {
    const programs = joinGuides(known?.programs ?? [], await programsIn(c, await xtream(c, "get_simple_data_table", { stream_id: channel }, signal)), keptSince(days + 1));
    // Those of channels that are gone, or do not keep anything any more, are dropped after a while.
    ctx.writeGuides?.(c.id, [{ guide: pastGuides(c) + channel, at: Date.now(), programs }], keptSince(31) * 1000);
    return programs;
  }
  /** The same as `{ programs }`, from what is known when the provider does not answer; it is then `failed`. */
  async function pastPrograms(c, channel, days) {
    const known = ctx.readGuide?.(c.id, pastGuides(c) + channel);
    if (known && Date.now() - known.at < PAST_MS) return { programs: known.programs };
    return askPast(c, channel, days, known).then((programs) => ({ programs }), () => ({ programs: known?.programs ?? [], failed: true }));
  }

  // When a library was last looked at: only libraries in use are kept current, and never while
  // someone is looking through one.
  const USED_DAYS = 14, used = new Map();
  let browsedAt = 0;
  function noteUse(c) {
    const now = Date.now();
    browsedAt = now;
    // A pasted playlist has nowhere to be fetched from.
    if (now - (used.get(c.id) ?? 0) < 3600000 || c.type === 'm3u' && c.config.content) return;
    used.set(c.id, now);
    try { ctx.markCatalogUsed?.(c.id, now); } catch { /* It is noted next time. */ }
  }
  /** Every stored list of the libraries in use, for catalog-refresh.js. */
  function storedLists() {
    return (ctx.usedIptvConnections?.(Date.now() - USED_DAYS * 86400000) ?? []).flatMap((c) => {
      const answer = (resource, group, get, count) => ({
        id: `${c.id}\n${resource}`, provider: c.id, group, storedAt: cachedAt(c, resource), join: async () => {},
        async renew(signal, believe) {
          let outcome = "kept";
          await catalogCached(c, resource, () => get(signal), true, (next, earlier) => {
            const fits = plausible(count(next), count(earlier)) || believe(count(next), count(earlier));
            if (fits) outcome = "replaced";
            return fits;
          });
          return outcome;
        },
      });
      if (c.type === 'm3u') return [answer('playlist', `${c.id}\nplaylist`, (signal) => readPlaylist(c, signal), (entries) => entries.length)];
      const times = listTimes(c);
      return IPTV_KINDS.flatMap((kind) => [
        answer(`categories:${kind}`, `${c.id}\ncategories`, (signal) => xtream(c, categoryActions[kind], {}, signal), (raw) => array(raw).filter((x) => x?.category_id != null).length),
        ...xtreamLists(c, kind).map(({ name, load }) => ({
          id: `${c.id}\n${name}`, provider: c.id, group: `${c.id}\n${kind}`, storedAt: times.get(name),
          renew: (signal, believe) => renewList(c, kind, name, () => load(signal), { believe }), join: () => renewIndex(c, kind),
        })),
      ]);
    }).filter((list) => list.storedAt !== undefined);
  }
  const watching = () => !!media.watching?.(), busy = () => watching() || Date.now() - browsedAt < 30_000;
  ctx.catalogRefresh = createCatalogRefresh({
    lists: storedLists, hours: refreshHours, stop: watching, busy,
    tidy: async () => { for (const c of ctx.usedIptvConnections?.(0) ?? []) await tidy(c); },
  });
  /** What was on the channels that keep it (see `pastPrograms`), for the same: asked for once a day, nothing of it is missed. */
  const PAST_HOURS = 24, archives = new Map();
  async function storedPast() {
    const lists = [];
    for (const c of ctx.usedIptvConnections?.(Date.now() - USED_DAYS * 86400000) ?? []) {
      const names = c.type === "xtream" ? xtreamLists(c, "live").map(({ name }) => name) : [], stored = listTimes(c);
      if (!names.length || !names.every((name) => stored.has(name))) continue;
      const kind = pastGuides(c), times = ctx.guideTimes(c.id, kind);
      // The channels need not be looked through as long as all are there and none is due.
      if (times.size >= archives.get(kind) && ![...times.values()].some((at) => at + PAST_HOURS * 3600_000 <= Date.now())) continue;
      const channels = (await xtreamIndex(c, "live")).archives;
      archives.set(kind, channels.length);
      for (const [channel, days] of channels) lists.push({
        id: `${c.id}\n${channel}`, provider: c.id, group: c.id, storedAt: times.get(kind + channel) ?? 0,
        renew: async (signal) => { await askPast(c, channel, days, ctx.readGuide(c.id, kind + channel), signal); return "same"; },
      });
    }
    return lists;
  }
  ctx.pastRefresh = createCatalogRefresh({ lists: storedPast, hours: refreshHours && PAST_HOURS, stop: watching, busy, firstMs: 4 * 60_000, gapMs: 2000, restMs: 20 * 60_000 });
  const youtubeSignInLimit = rateLimit({ windowMs: 60000, limit: 6, keyGenerator: (req) => req.user.id, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "Too many Google sign-in attempts. Try again in a minute." } });
  if (innertube) registerInnertubeRoutes(app, { connection, route, art, service: innertube, limiter: youtubeSignInLimit,
    favorites: ctx.favoriteChannels });
  // Saved favorites show their channel's picture: found by YouTube's answers, sent like all other artwork.
  ctx.artwork = art;
  ctx.channelPicture = (id) => innertube?.channelPicture?.(id);
  if (!ctx.media) {
    app.get("/api/media/:token", media.handler);
    app.delete("/api/media/:token", media.releaseHandler);
  }
  async function youtubePlayback(req, videoId, c = null) {
    const controller = new AbortController();
    req.res.once("close", () => { if (!req.res.writableEnded) controller.abort(); });
    // A picture size chosen in the player, straight from YouTube; absent means automatic.
    const height = youtubeHeight(req.query.height);
    // What this screen's browser plays well besides H.264 (see src/youtube-formats.ts).
    const codecs = youtubeCodecs(req.query.codecs);
    // The sizes offered for the player's choice, and the one playing.
    const sizes = (found) => ({
      youtubeQualities: found?.qualities?.length ? found.qualities : YOUTUBE_HEIGHTS.filter((h) => h >= 360).map((h) => ({ height: h, fps: 30, upTo: true })),
      ...(height ? { youtubeHeight: height } : {}),
      ...(found?.picture?.height ? { youtubePicture: found.picture } : {}),
    });
    // InnerTube first (signed-in TV client, then anonymous iOS); yt-dlp remains the fallback and the live path.
    let resolved = innertube ? await innertube.resolve(req, c, videoId, controller.signal, { height, codecs }).catch(error => { if (error?.status === 400) throw error; return null; }) : null;
    if (resolved?.live) {
      // A live broadcast relayed segment by segment: two growing fragmented-MP4 tracks.
      const track = (name) => media.register(req, c, { kind: "video", live: { session: resolved.live, track: name }, contentType: name === "audio" ? "audio/mp4" : "video/mp4" });
      return { url: track("video"), audioUrl: track("audio"), type: "video", isLive: true, streamKind: "growing-fmp4", provider: "youtube", via: resolved.via, ...sizes(resolved) };
    }
    // yt-dlp cannot list the sizes cheaply; it plays the tallest at or below the chosen one.
    if (!resolved?.video) resolved = await resolveYouTube(videoId, controller.signal, { height });
    const register = (resource, prefetchBytes) => media.register(req, c, resource.spool
      // A SABR track spooled on the server: served by byte range as it downloads.
      ? { kind: "video", spool: resource.spool, contentType: "video/mp4", touch: () => resolved.sabr?.touch?.() }
      : {
        url: resource.url, headers: resource.headers, kind: resource.hls ? "hls" : "video",
        // googlevideo refuses open-ended and multi-megabyte ranges; the proxy re-chunks them.
        // The opening bytes are fetched right away, while this answer travels to the player.
        ...(resolved.via && !resource.hls ? { chunkBytes: 4 * 1024 * 1024, prefetchBytes, onRefused: () => innertube?.forget?.(c, videoId) } : {}),
      });
    // One link for all of a video's subtitles; YouTube is asked for those the viewer chooses.
    const subtitles = resolved.subtitles?.length ? { subtitles: {
      url: media.register(req, c, { kind: "subtitles", subtitles: resolved.subtitles.map((track) => ({ read: () => (dependencies.readSubtitles || readSubtitles)(track) })) }),
      tracks: resolved.subtitles.map(({ id, label, language, automatic }) => ({ id, label, language, ...(automatic ? { automatic } : {}) })),
    } } : {};
    return {
      youtubeId: videoId, ...subtitles,
      url: register(resolved.video, 2 * 1024 * 1024),
      ...(resolved.audio ? { audioUrl: register(resolved.audio, 512 * 1024) } : {}),
      type: resolved.video.hls ? "hls" : "video",
      isLive: resolved.isLive,
      streamKind: resolved.audio ? "dual-input" : "direct-file",
      provider: "youtube",
      ...(resolved.via ? { via: resolved.via } : {}),
      ...sizes(resolved.via ? resolved : null),
    };
  }
  const youtubeLimit = rateLimit({ windowMs: 60000, limit: 10, keyGenerator: (req) => req.user.id, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "Too many YouTube requests. Try again in a minute." } });
  app.get("/api/youtube/resolve/:videoId", youtubeLimit, route(async (req, res) => {
    res.json(await youtubePlayback(req, req.params.videoId));
  }));
  const sponsors = dependencies.sponsors || createSponsorBlock();
  const sponsorLimit = rateLimit({ windowMs: 60000, limit: 30, keyGenerator: (req) => req.user.id, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "Too many YouTube requests. Try again in a minute." } });
  app.get("/api/youtube/sponsors/:videoId", sponsorLimit, route(async (req, res) => {
    res.json({ parts: await sponsors(validateYouTubeId(req.params.videoId)) });
  }));

  app.post(
    "/api/connections/:id/test",
    route(async (req, res) => {
      const c = connection(req, req.params.id);
      if (c.type === "xtream") {
        const data = await xtream(c);
        if (!data.user_info)
          throw providerError(
            "This does not appear to be an Xtream Codes endpoint.",
          );
      } else if (c.type === "m3u") {
        if (!(await playlist(c)).length)
          throw providerError(
            "The playlist contains no supported HTTP streams.",
          );
      } else if (c.type === "youtube") {
        if (!innertube) throw providerError("YouTube is unavailable on this server.", 503);
        await innertube.test(req, c);
      } else throw providerError("Unsupported connection type.");
      res.json({ ok: true, message: `${c.name} is connected.` });
    }),
  );

  app.post('/api/connections/categories/preview', route(async (req, res) => {
    const c = validateConnection(req.body);
    if (!['xtream', 'm3u'].includes(c.type)) throw providerError('Choose an IPTV connection.', 400);
    const config = c.config;
    if (c.type === 'xtream' && ['url', 'username', 'password'].some(key => typeof config[key] !== 'string' || !config[key].trim()))
      throw providerError('Enter the provider URL, username and password first.', 400);
    if (c.type === 'm3u' && ![config.url, config.content].some(value => typeof value === 'string' && value.trim()))
      throw providerError('Enter a playlist URL or paste a playlist first.', 400);
    // Unsaved credentials and playlist data stay in this request, outside catalog persistence.
    try {
      res.json({ categories: await iptvCategories(c, IPTV_KINDS, false, true) });
    } catch (error) {
      // A reverse proxy replaces gateway responses with its own page, hiding the
      // provider's explanation. A failed draft is a setup error, not a TesPlay outage.
      if ([502, 503, 504].includes(error.status))
        throw Object.assign(providerError(`Could not load IPTV categories. ${error.message}`, 422), { code: 'IPTV_PROVIDER_UNAVAILABLE' });
      throw error;
    }
  }));

  app.get(
    '/api/connections/:id/categories',
    route(async (req, res) => {
      const c = connection(req, req.params.id);
      if (!['xtream', 'm3u'].includes(c.type)) throw providerError('Choose an IPTV connection.', 400);
      res.json({ categories: await iptvCategories(c, IPTV_KINDS, req.query.refresh === '1'),
        loadedCategories: c.config.loadedCategories ?? null });
    }),
  );

  app.get(
    "/api/catalog",
    route(async (req, res) => {
      const c = connection(req, req.query.connectionId);
      noteUse(c);
      const p = pageData(req.query);
      const kind = String(req.query.kind || "all");
      const parent = String(req.query.parentId || "");
      const force = req.query.refresh === "1";
      if (c.type === "xtream") {
        if ((parent && !iptvOnDemand) || (kind !== "all" && !IPTV_KINDS.includes(kind)))
          return res.json({ ...paginate([], req.query), categories: [] });
        if (parent) {
          const items = await xtreamEpisodes(req, c, parent, force);
          return res.json({
            ...paginate(items, req.query), ...renewingNote(c, parent),
            categories: [...new Set(items.map((item) => item.category))].map(
              (name) => ({ id: name, name }),
            ),
          });
        }
        const kinds = kind === "all" ? ["movie", "series", "live"].filter(k => IPTV_KINDS.includes(k)).filter(k=>!c.access || c.access.kinds.includes(k)) : [kind];
        if(kind!=="all" && c.access && !c.access.kinds.includes(kind)) throw providerError("This content type is not shared with your account.",403);
        if (kinds.some((k) => !["movie", "series", "live"].includes(k)))
          throw providerError("Unsupported IPTV catalog.");
        const category =
          p.category && !p.category.includes(":") && kinds.length === 1
            ? `${kinds[0]}:${p.category}`
            : p.category;
        // Access is decided once per category, then titles are read from the prepared lists.
        const sources = await Promise.all(kinds.map(async (k) => {
          const index = await xtreamIndex(c, k, force);
          if (p.q) await index.prepareSearch(pacer());
          const allowed = index.catIds.map((id) => permitted(req, c, { type: k, category: id }));
          return { index, keeps: index.archived.some((yes, i) => yes && allowed[i]), mask: Uint8Array.from(index.catIds, (id, i) => ((!category || id === category) && allowed[i] ? 1 : 0)) };
        }));
        const categories = (
          await Promise.all(
            kinds.map(async (k) => {
              const raw = await catalogCached(c, `categories:${k}`, () => xtream(c, categoryActions[k]), force).catch(() => []);
              return array(raw)
                .filter((x) => x?.category_id != null)
                .map((x) => ({
                  id: `${k}:${String(x.category_id)}`,
                  label: cleanText(x.category_name),
                  name: `${kinds.length > 1 ? { movie: "Movies · ", series: "Series · ", live: "Live TV · " }[k] : ""}${cleanText(x.category_name)}`,
                }));
            }),
          )
        ).flat();
        const categoryLabels = new Map(
          categories.map((entry) => [entry.id, entry.label]),
        );
        // Some providers write 4K in the category instead of the title.
        for (const source of sources) source.heavy = Uint8Array.from(source.index.catIds, (id) => (marksHeavy(categoryLabels.get(id)) ? 1 : 0));
        // Home previews should show the most recent titles whose provider supplied
        // valid artwork, each film once. Keep the complete catalog and an empty-artwork fallback.
        const preview = req.query.artwork === 'prefer' && kinds.every(k => k !== 'live'), sortRecent = req.query.sort === "recent";
        const { hits, hasMore } = queryIndexes(sources, {
          q: p.q, page: p.page, limit: p.limit, sortRecent, preferArtwork: preview, onePerFilm: preview && sortRecent, archived: req.query.catchup === "1",
        });
        const paged = { items: hits.map(({ source, position }) => {
          const item = itemBase(c, source.index.item(position));
          return {
            ...item,
            poster: art(req, c, item.poster),
            ...(item.backdrop ? { backdrop: art(req, c, item.backdrop) } : {}),
          };
        }), hasMore };
        paged.items = paged.items.map((item) => ({
          ...item,
          categoryLabel:
            categoryLabels.get(item.category) ||
            { movie: "Movies", series: "Series", live: "Live TV" }[item.type],
        }));
        return res.json({
          ...paged,
          // Some channels keep what they have shown: the app offers those by themselves.
          ...(sources.some(({ keeps }) => keeps) ? { catchup: true } : {}),
          categories: [
            ...new Map(
              categories.filter(x=>(!Array.isArray(c.config.loadedCategories) || c.config.loadedCategories.includes(x.id)) && (!c.access?.categories || c.access.categories.includes(x.id))).map(({ id, name }) => [id, { id, name }]),
            ).values(),
          ],
        });
      }
      if (c.type === "m3u") {
        const entries = (await playlist(c, force)).filter(x=>permitted(req,c,{type:"live",category:x.category || '__ungrouped__'}));
        const paged = paginate(
          // A playlist does not say whether its channels keep what they have shown.
          (req.query.catchup === "1" ? [] : entries).map((x) =>
            itemBase(c, {
              id: x.id,
              title: x.title,
              category: x.category || '__ungrouped__',
              type: "live",
              poster: x.logo,
            }),
          ),
          req.query,
        );
        paged.items = paged.items.map((x) => ({
          ...x,
          poster: art(req, c, x.poster),
        }));
        return res.json({
          ...paged,
          categories: [
            ...new Set(entries.map((x) => x.category || '__ungrouped__')),
          ].map((x) => ({ id: x, name: x === '__ungrouped__' ? 'Uncategorized' : x })),
        });
      }
      throw providerError("Unsupported library.");
    }),
  );

  async function seriesEpisodes(req, c, id, kind) {
    if (c.type === "xtream") {
      if (!IPTV_KINDS.includes('series')) return { items: [] };
      const seriesId = kind === 'series' ? numeric(id) : /^(\d+):\d+:[a-zA-Z0-9]{1,8}$/.exec(id)?.[1];
      if (!seriesId) throw providerError("Invalid series or episode.");
      return { items: await xtreamEpisodes(req, c, seriesId), ...renewingNote(c, seriesId) };
    }
    return { items: [] };
  }
  app.get('/api/episodes', route(async (req, res) => {
    const c = connection(req, req.query.connectionId), id = String(req.query.itemId || '');
    const { items, ...note } = await seriesEpisodes(req, c, id, String(req.query.kind || 'episode'));
    const index = items.findIndex(item => item.id === id || c.type === 'xtream' && item.id.split(':').slice(0,2).join(':') === id.split(':').slice(0,2).join(':'));
    res.json({items, ...note, next: index >= 0 ? items[index + 1] || null : null, previous: index > 0 ? items[index - 1] : null});
  }));

  /** A past programme, or the one that is on from its beginning, out of the provider's archive; see recording.js. */
  async function playPast(req, c, { channel, start, end }, chosen) {
    // A page from before the server was updated does not say where to begin: it would lose the place that is saved.
    if (req.query.start === undefined) throw providerError("TesPlay has been updated. Reload this page to watch past programs.");
    await ensureXtream(req, c, "live", channel);
    const now = Date.now() / 1000, days = (await xtreamIndex(c, "live")).archiveOf(channel);
    if (!days) throw providerError("This channel does not keep what it has shown.", 404);
    if (end < keptSince(days, now)) throw providerError(`This program is not kept any more. The channel keeps what it has shown for ${days === 1 ? "one day" : `${days} days`}.`, 404);
    if (start > now - RECORDED_LATE) throw providerError(start > now ? "This program has not begun yet." : "This program has only just begun. It can be watched from the start in a few minutes.", 404);
    media.learnLimit(req, c, async () => (await streamsOf(c)).allowed);
    const clock = await clockOf(c), base = streamBase(c), durationSeconds = end - start;
    const height = req.query.compatibility === "video" && media.carModeAvailable ? req.query.carHeight === "480" ? 480 : 720 : null;
    const from = Math.max(0, Math.min(Math.floor(Number(req.query.start) || 0), durationSeconds - 5, now - RECORDED_LATE - start));
    const { url, seconds } = await media.playRecording(req, c, {
      name: `${channel}:${start}:${end}`, start, end, from, height, chosen, allowedPrivateHosts: privateHosts(c.config.url),
      address: (time, minutes) => base + archivePath(c.config, channel, time, minutes, clock),
    });
    return {
      url, type: "video", streamKind: "continuous-ts", compatibility: "vod", durationSeconds, startSeconds: Math.max(0, seconds),
      ...(media.carModeAvailable ? { carMode: true } : {}), ...(height ? { carModeHeight: height } : {}),
    };
  }
  app.get(
    "/api/playback",
    route(async (req, res) => {
      const asked = Date.now(), c = connection(req, req.query.connectionId);
      const id = String(req.query.itemId || "");
      const kind = String(req.query.kind || "movie");
      // A player that goes on by itself does not take the stream from somebody who has chosen something since.
      const again = req.query.again === "1", taken = again && media.takenFrom(req, c);
      if (taken) throw Object.assign(providerError(taken, 409), { code: STREAM_TAKEN });
      // The channel this one takes over from: many accounts allow one connection at a time.
      for (const token of String(req.query.replaces || "").split(",", 4))
        try { if (token) media.release(req, token); } catch { /* Another profile's stream: it ends when its player leaves. */ }
      const programme = kind === "video" && c.type === "xtream" ? parseCatchupId(id) : null;
      if (programme) return res.json(await playPast(req, c, programme, { again, asked }));
      media.endWaiting(req, c);
      // Server audio conversion (AC-3 to AAC) and car mode (a 720p30 stream
      // from the transcoder) need a continuous MPEG-TS source and are offered
      // for live channels only. Car mode without a configured transcoder plays
      // the channel normally, so a device setting can never break playback.
      const requested = req.query.compatibility === undefined ? null : String(req.query.compatibility);
      if (requested !== null && !["audio", "video"].includes(requested)) throw providerError("Choose a valid compatibility option.");
      if (requested === "audio" && kind !== "live") throw providerError("Audio conversion is available for live channels only.");
      let compatibility = requested === "video" && (kind !== "live" || !media.carModeAvailable) ? null : requested;
      // Car mode is offered for live channels and, on Xtream, for movies and episodes.
      const carMode = media.carModeAvailable && (kind === "live" || c.type === "xtream") ? { carMode: true } : {};
      // Car mode sizes the player offers; 720p unless 480p is asked for.
      const carHeight = req.query.carHeight === "480" ? 480 : 720;
      // A movie or episode in car mode is converted to that size even when it is H.264.
      const titleCarHeight = requested === "video" && kind !== "live" && media.carModeAvailable ? carHeight : null;
      const conversion = () => compatibility === "video" ? { remux: "video", transcodeHeight: carHeight } : compatibility ? { remux: compatibility } : {};
      const converted = () => compatibility ? { compatibility, isLive: true, ...(compatibility === "video" ? { carModeHeight: carHeight } : {}) } : {};
      if (c.type === "xtream") {
        media.learnLimit(req, c, async () => (await streamsOf(c)).allowed);
        if (!IPTV_KINDS.includes(kind === "episode" ? "series" : kind)) throw iptvOnDemandOff();
        // A title's details only ask how it plays; whoever plays it asks for a place in it.
        if (kind !== "live" && req.query.start === undefined) media.looksInto(req, c);
        let category, extension, streamId, titleSource = null, titleDirect = {};
        if (kind === "live") {
          await ensureXtream(req,c,"live",id);
          category = "live";
          streamId = numeric(id);
          extension = c.config.output === "ts" || compatibility ? "ts" : "m3u8";
        } else if (kind === "episode") {
          const match = /^(\d+):(\d+):([a-zA-Z0-9]{1,8})$/.exec(id);
          if (!match) throw providerError("Invalid episode.");
          await ensureXtream(req,c,"series",match[1]);
          titleSource = await titleFile(c, "episode", match[2], match[1]);
          category = "series";
          streamId = match[2];
        } else if (kind === "movie") {
          await ensureXtream(req,c,"movie",id);
          category = "movie";
          streamId = numeric(id);
          titleSource = await titleFile(c, "movie", streamId);
        } else throw providerError("Select an episode before playing.");
        if (titleSource) extension = titleSource.extension;
        if (!/^[a-zA-Z0-9]{1,8}$/.test(extension))
          throw providerError("Invalid stream format.");
        const u = `${streamBase(c)}${category}/${encodeURIComponent(c.config.username)}/${encodeURIComponent(c.config.password)}/${streamId}.${extension}`;
        const type = extension === "m3u8" ? "hls" : "video";
        // Read the index ahead of the player: it is what a film played as a file needs first.
        const file = kind !== "live" && type === "video" && extension !== "ts";
        const film = file ? { fromStart: req.query.start === "0", failed: titleSource.forget } : null;
        // IPTV movies and episodes the browser cannot decode (most are H.265)
        // are converted to H.264 by the transcoder, from the requested position.
        if (kind !== "live" && media.carModeAvailable) {
          const title = { ...titleOf(c, kind, streamId), extension, duration: titleSource.duration, url: u, allowedPrivateHosts: privateHosts(c.config.url), readable: file && !UNREADABLE.test(extension),
            failed({ again = false } = {}) { if (again && titles.doubt(title)) return; titleSource.forget(); titles.forget(title); } };
          // The same title in the same browser: this playback follows another, and takes its provider connection.
          const viewer = createHash("sha256").update([req.session?.id, ctx.getProfileId(req), title.key].join("\0")).digest("base64url");
          if (req.query.start !== undefined) media.endConversion(viewer);
          if (["0", "1"].includes(req.query.convertFrom)) titles.convertFrom(title, Number(req.query.convertFrom));
          const begins = Math.max(0, Math.floor(Number(req.query.start) || 0));
          const { probe, plan, opening } = await titles.decide(title, (probe, { convertFrom = Infinity } = {}) => planTitleConversion(probe, titleCarHeight, { dolby: req.query.sound === "dolby", anew: begins >= convertFrom || unreadable(probe, extension) }), { fromStart: film?.fromStart, answer: res });
          if (film) Object.assign(film, { opening, failed: title.failed });
          // Already light enough for car mode, sound included: it plays as it is.
          if (plan?.direct) titleDirect = { carModeHeight: plan.carModeHeight, carModeDirect: true };
          else if (plan) {
            const durationSeconds = probe.durationSeconds || (titleSource.duration > 0 ? Math.round(titleSource.duration) : null);
            const wanted = durationSeconds ? Math.min(begins, Math.max(0, durationSeconds - 5)) : begins;
            // For a title that is played, the conversion begins while this answer travels.
            const playing = req.query.start !== undefined;
            const { start, input } = playing ? await titles.place(title, plan, wanted, { answer: res }) : { start: wanted };
            return res.json({
              url: media.register(req, c, {
                url: u, allowedPrivateHosts: privateHosts(c.config.url), kind: "video",
                remux: "vod", transcodeStart: start, transcodeHeight: plan.height,
                ...(plan.fps ? { transcodeFps: plan.fps } : {}),
                ...(plan.copyVideo ? { transcodeCopyVideo: true } : {}),
                ...(plan.hdr ? { transcodeHdr: plan.hdr } : {}),
                ...(input ? { transcodeInput: input } : {}), ...(playing ? { viewer, chosen: { again, asked } } : {}), failed: title.failed,
              }),
              type: "video", streamKind: "continuous-ts", compatibility: "vod",
              durationSeconds, startSeconds: start, ...carMode,
              ...(plan.carModeHeight ? { carModeHeight: plan.carModeHeight } : {}),
            });
          }
        }
        const answer = {
          url: media.register(req, c, {
            url: u,
            allowedPrivateHosts: privateHosts(c.config.url),
            kind: type,
            ...conversion(),
            ...(film ? { film } : {}),
            ...(kind === "live" || req.query.start !== undefined ? { chosen: { again, asked, live: kind === "live" } } : {}),
          }),
          type,
          streamKind: extension === "ts" ? "continuous-ts" : "direct-file",
          ...(file ? { opening: true } : {}),
          ...converted(),
          ...carMode,
          ...titleDirect,
        };
        // A player that can take it gets the playlist and the first segment along with the address.
        if (kind === "live" && type === "hls" && req.query.ahead === "1") return await media.liveStart(req, res, answer, asStream(c, u.replace(/\.m3u8$/, ".ts")));
        return res.json(answer);
      }
      if (c.type === "m3u") {
        const entry = (await playlist(c)).find((x) => x.id === id);
        if (!entry) throw providerError("Channel not found.", 404);
        ensure(req,c,{type:"live",category:entry.category || '__ungrouped__'});
        const playlistEntry = /\.m3u8(?:\?|$)/i.test(entry.url);
        if (compatibility === "audio" && playlistEntry)
          throw providerError("Audio conversion needs a continuous stream; this channel is an HLS playlist.");
        // The transcoder reads continuous MPEG-TS, so HLS entries play normally.
        if (compatibility === "video" && playlistEntry) compatibility = null;
        const type = playlistEntry && !compatibility ? "hls" : "video";
        return res.json({
          url: media.register(req, c, {
            url: entry.url,
            allowedPrivateHosts: c.config.url ? privateHosts(c.config.url) : [],
            ...conversion(),
          }),
          type,
          streamKind: compatibility || /\.ts(?:\?|$)/i.test(entry.url) ? "continuous-ts" : "direct-file",
          ...converted(),
          ...(playlistEntry ? {} : carMode),
        });
      }
      if (c.type === "youtube") {
        if (!/^[a-zA-Z0-9_-]{11}$/.test(id))
          throw providerError("Invalid YouTube video.");
        ensure(req,c,{type:"video"});
        return res.json(await youtubePlayback(req, id, c));
      }
      throw providerError("Unsupported playback source.");
    }),
  );

  app.get(
    "/api/epg",
    route(async (req, res) => {
      const c = connection(req, req.query.connectionId, "xtream");
      await ensureXtream(req,c,"live",req.query.itemId);
      const id = numeric(req.query.itemId);
      // The guide id is a help, not worth fetching the whole channel list for.
      const listed = [...listTimes(c).keys()].some((name) => name.startsWith(xtreamActions.live));
      const index = listed ? await xtreamIndex(c, "live").catch(() => null) : null;
      const programs = await guide.programs(c, id, index?.guideOf(id), 30);
      // A kept schedule began hours ago.
      res.json({ programs: programs.filter(({ end }) => !(Date.parse(end) <= Date.now())) });
    }),
  );

  // What can be played of a channel that keeps what it has shown: for how many days, and the programmes since, up to the
  // one that is on. Many a channel is kept without a guide for it; the app then offers the time by the hour.
  app.get(
    "/api/epg/past",
    route(async (req, res) => {
      const c = connection(req, req.query.connectionId, "xtream"), id = numeric(req.query.itemId);
      await ensureXtream(req, c, "live", id);
      const days = (await xtreamIndex(c, "live")).archiveOf(id);
      if (!days) return res.json({ days, programs: [] });
      // Needed when one of them is played.
      Promise.resolve(clockOf(c)).catch(() => {});
      const since = keptSince(days) * 1000, now = Date.now(), { programs: known, failed } = await pastPrograms(c, id, days);
      const programs = known.filter(({ start, end }) => Date.parse(end) > since && Date.parse(start) <= now);
      // Nothing because the provider did not answer is not the same as a channel without a guide: the app asks again.
      res.json({ days, programs, ...(failed && !programs.length ? { failed: true } : {}) });
    }),
  );

  // The guide view asks for the channels on screen, a few dozen at most. Each schedule is
  // kept for a while so scrolling back, changing page or reopening Live TV costs the
  // provider nothing, and only a few provider requests run at once (program-guide.js).
  const EPG_BATCH = 40;
  app.get(
    "/api/epg/guide",
    route(async (req, res) => {
      const c = connection(req, req.query.connectionId, "xtream");
      const ids = [...new Set(String(req.query.ids || "").split(",").filter(Boolean))];
      if (!ids.length || ids.length > EPG_BATCH || ids.some((id) => !/^\d{1,20}$/.test(id)))
        throw providerError(`Ask for 1 to ${EPG_BATCH} channel numbers.`);
      noteUse(c);
      const guides = {}, failed = [], index = await xtreamIndex(c, "live").catch(() => null);
      await Promise.all(ids.map(async (id) => {
        try { await ensureXtream(req, c, "live", id); guides[id] = await guide.programs(c, id, index?.guideOf(id), 12); }
        catch { failed.push(id); }
      }));
      res.json({ guides, failed });
    }),
  );

}
