import { assertAllowed } from "./access.js";
import { categoryLoaded } from './iptv-selection.js';
import { cleanText, httpError, validateMediaItem } from "./security.js";
import { isRetiredConnection } from "./connection-routes.js";
export function createLibraryContext(store, { getProfileId, getConnection, artwork = () => undefined }) {
  /**
   * A favorite channel's picture as a link of this server; the address it was found at stays here.
   * The same picture keeps the same link while the server runs, so browsers load it once.
   */
  const links = new Map();
  const picture = (req, c, url) => {
    if (!url) return undefined;
    const key = `${req.user.id}:${getProfileId(req)}:${c.id}:${url}`;
    let link = links.get(key);
    if (!link && (link = artwork(req, c, url))) {
      links.set(key, link);
      if (links.size > 2000) links.delete(links.keys().next().value);
    }
    return link;
  };
  /**
   * Looks a connection up for this request, once. A library holds many titles of a few
   * connections, and each lookup decrypts the connection's settings; one request used to
   * repeat it three times per saved title.
   */
  const connections = (req) => {
    const opened = new Map();
    return (id) => {
      let entry = opened.get(id);
      if (!entry) {
        try { entry = { connection: store.visibleConnection(req.user.id, id) }; }
        catch (error) { entry = { error }; }
        opened.set(id, entry);
      }
      if (entry.error) throw entry.error;
      return entry.connection;
    };
  };
  // Saved titles and stars of a connection type TesPlay no longer offers stay
  // in the database but are not shown: they can no longer be opened.
  const usable = (connectionOf, item) => {
    if (!item?.connectionId) return true;
    try { return !isRetiredConnection(connectionOf(item.connectionId)); }
    catch { return true; }
  };
  const shownStar = (req, connectionOf) => ({ picture: url, ...star }) => {
    const thumbnail = star.kind === "channel" && picture(req, connectionOf(star.connectionId), url);
    return thumbnail ? { ...star, thumbnail } : star;
  };
  const stars = (req, connectionOf = connections(req)) =>
    store.stars(getProfileId(req)).filter((s) => {
      try {
        const c = connectionOf(s.connectionId);
        if (isRetiredConnection(c)) return false;
        if (
          s.kind === "category" &&
          c.access?.categories &&
          !c.access.categories.includes(s.id)
        )
          return false;
        if (
          s.kind === "category" &&
          c.type === "xtream" &&
          c.access &&
          !c.access.kinds.includes(s.id.split(":")[0])
        )
          return false;
        return true;
      } catch {
        return false;
      }
    }).map(shownStar(req, connectionOf));
  /** The favorite YouTube channels of the active profile for one connection, in the order they were added. */
  const favoriteChannels = {
    list: (req, c) => store.stars(getProfileId(req)).filter((s) => s.kind === "channel" && s.connectionId === c.id),
    learn: (req, c, id, url) => store.setStarPicture(getProfileId(req), c.id, id, url),
    picture,
  };
  function visibleLibrary(req) {
    const state = store.libraryState(getProfileId(req));
    const connectionOf = connections(req);
    const visible = (item) => store.visibleItem(req.user.id, item, connectionOf) && usable(connectionOf, item);
    const normalize = (i) => {
      const c = i.connectionId ? connectionOf(i.connectionId) : null;
      return {
        ...i,
        ...(c
          ? {
              providerType: c.type,
              source: c.type === "youtube" ? "YouTube" : i.source,
            }
          : {}),
      };
    };
    return {
      ...state,
      favorites: state.favorites.filter(visible).map(normalize),
      progress: state.progress
        .filter((p) => visible(p.item))
        .map((p) => ({ ...p, item: normalize(p.item) })),
      stars: stars(req, connectionOf),
      queue: store
        .queue(getProfileId(req))
        .filter(visible)
        .map(normalize),
    };
  }
  function ownedItem(req) {
    const item = validateMediaItem(req.body?.item);
    if (item.providerType === "remote-media") throw httpError(400, "Videos sent from a phone are no longer supported.");
    if (item.connectionId) {
      const c = getConnection(req, item.connectionId);
      if (!categoryLoaded(c, item)) throw httpError(403, 'This category is not loaded. Enable it in IPTV settings.');
      assertAllowed(c.access, item);
    } else if (req.user.role !== "owner")
      throw httpError(403, "Choose a title from a shared connection.");
    return item;
  }
  return { stars, favoriteChannels, visibleLibrary, ownedItem };
}

export function registerLibraryRoutes(
  app,
  { store, ctx, getProfileId, stars, visibleLibrary, ownedItem },
) {
  app.get("/api/library/state", (req, res) => res.json(visibleLibrary(req)));
  // Live channels have no position to resume; their checkpoints count how often each channel
  // is started, and for how long it plays, from the checkpoints the player already sends:
  // one when playback starts, then every 10 s while playing, and one when it stops.
  // - A start: a "playing" checkpoint for a channel this browser has not reported for
  //   2 minutes (so the player restarting its stream, or zapping straight back, is not
  //   another start), or 30 minutes after an earlier run that never said it stopped.
  // - Watch time: the time between two checkpoints when the first said "playing"; a longer
  //   gap than 30 s (sleep, lost connection) counts as one 10 s interval at most.
  const RESTART_MS = 2 * 60_000, ABANDONED_MS = 30 * 60_000, WATCH_INTERVAL_MS = 10_000, WATCH_GAP_MS = 30_000, CHECKPOINTS = 2000;
  const checkpoints = new Map();
  function countChannelUse(req, profileId, item, state, now = Date.now()) {
    if (item.type !== "live") return undefined;
    const key = `${req.session?.id ?? ""}:${profileId}:${item.connectionId ?? ""}:${item.id}`;
    const previous = checkpoints.get(key);
    checkpoints.delete(key);
    checkpoints.set(key, { at: now, state });
    while (checkpoints.size > CHECKPOINTS) checkpoints.delete(checkpoints.keys().next().value);
    const gap = previous ? now - previous.at : Infinity;
    const started = state === "playing" && (!previous || gap > ABANDONED_MS || (previous.state === "stopped" && gap > RESTART_MS));
    const elapsed = previous?.state === "playing" && gap > 0 ? Math.min(gap, gap > WATCH_GAP_MS ? WATCH_INTERVAL_MS : gap) : 0;
    if (!started && !elapsed) return undefined;
    return store.recordChannelUse(profileId, item, { plays: started ? 1 : 0, seconds: elapsed / 1000 }, now);
  }
  function verifyProfile(req) {
    if (
      req.body?.profileId !== undefined &&
      req.body.profileId !== getProfileId(req)
    )
      throw httpError(
        409,
        "The active profile changed. Try again in this profile.",
      );
  }
  app.post("/api/library/favorites", (req, res) => {
    verifyProfile(req);
    const item = ownedItem(req);
    res.json({
      favorites: store.toggleFavorite(getProfileId(req), item),
    });
  });
  app.post("/api/library/progress", async (req, res) => {
    if (
      req.body?.profileId !== undefined &&
      req.body.profileId !== getProfileId(req)
    )
      throw httpError(
        409,
        "The active profile changed. Reopen the title to continue.",
      );
    const item = ownedItem(req);
    const { seconds, duration } = req.body;
    if (
      !Number.isFinite(seconds) ||
      !Number.isFinite(duration) ||
      seconds < 0 ||
      duration < 0 ||
      seconds > 604800 ||
      duration > 604800 ||
      (duration > 0 && seconds > duration + 5)
    )
      throw httpError(
        400,
        "Playback progress must be a valid position and duration in seconds.",
      );
    store.saveProgress(getProfileId(req), item, seconds, duration);
    const state = ["playing", "paused", "stopped"].includes(req.body.state) ? req.body.state : "stopped";
    const channelUse = countChannelUse(req, getProfileId(req), item, state);
    res.json({ ok: true, ...(channelUse ? { channelUse } : {}) });
  });
  app.post("/api/library/stars", (req, res) => {
    verifyProfile(req);
    const value = req.body;
    if (!["category", "channel"].includes(value?.kind))
      throw httpError(400, "Choose a channel or category to star.");
    const c = ctx.getConnection(req, value.connectionId);
    const id = cleanText(value.id, "Star ID", 200),
      title = cleanText(value.title, "Star name", 200);
    if (
      value.kind === "channel" &&
      (c.type !== "youtube" || !/^UC[A-Za-z0-9_-]{22}$/.test(id))
    )
      throw httpError(400, "Choose a YouTube channel.");
    if (value.kind === "category" && !["xtream", "m3u"].includes(c.type))
      throw httpError(400, "Choose an IPTV category.");
    const url = value.kind === "channel" && ctx.channelPicture?.(id);
    store.toggleStar(getProfileId(req), {
      connectionId: c.id,
      kind: value.kind,
      id,
      title,
      ...(url ? { picture: url } : {}),
    });
    res.json({ stars: stars(req) });
  });
  app.post("/api/library/queue", (req, res) => {
    verifyProfile(req);
    const action = req.body?.action;
    const item = action === "clear" ? null : ownedItem(req);
    if (item && ["series", "folder"].includes(item.type))
      throw httpError(400, "Choose a playable title for your queue.");
    if (
      item?.connectionId &&
      ctx.getConnection(req, item.connectionId).type === "youtube" &&
      (item.type !== "video" || !/^[A-Za-z0-9_-]{11}$/.test(item.id))
    )
      throw httpError(400, "Choose a YouTube video for your playlist.");
    store.updateQueue(getProfileId(req), action, item);
    res.json({ queue: visibleLibrary(req).queue });
  });
}
