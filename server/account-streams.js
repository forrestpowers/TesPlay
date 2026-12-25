// Who watches on which IPTV account.
//
// Many accounts allow one stream at a time, and most providers then end the older one. A player that
// took its stream back by itself would end the newer one, whose player would do the same, without end
// and with a sign-in at the provider each time. So whoever chose something last keeps the stream, and
// the other screen stays stopped until somebody asks for it there.
//
// How many streams an account allows the provider may say, and it shows: some screens are served side by
// side. Another app on the account cannot be seen. It shows in a stream that ends right after it was
// opened, and again right after it was opened anew.
//
// A film that is converted is read by the transcoder, which opens it anew without a word when the
// provider breaks it off.

/** For so long after a stream was opened it may be the reason why another one ends. When both are served after that, both are allowed. */
const SETTLED_MS = 30_000;
/** The same for a film that is converted: the transcoder has some of it ahead. It has to go on without a pause for so long. */
const CONVERTED_MS = 60_000, PAUSE_MS = 15_000;
/** With nothing sent to a screen for this long nobody is watching there any more. */
const WATCHED_MS = 30_000;
/** Ended this soon after it was opened, so many times within so short a time: somebody else keeps taking it. A film is read in many pieces, and providers break those off for other reasons, too. */
const SOON_MS = 20_000, TIMES = { channel: 3, film: 6 }, WITHIN_MS = 120_000;
/** Screens remembered for each account. */
const SCREENS = 50;
/** The provider is asked again how many streams it allows after half a day. */
const ASK_AGAIN_MS = 12 * 3600_000;

/** Tells the player that somebody else has the stream, so that it does not try again by itself. */
export const STREAM_TAKEN = "stream-taken";
const BY_A_SCREEN = "Another screen started watching. This IPTV account does not seem to allow both at the same time.";
const BY_SOMEBODY = "The provider keeps ending this stream. Another screen or app may be using this IPTV account.";

/** The provider's account behind a connection: two people may have entered the same one. */
export const accountOf = ({ config }) => `${config.username} ${new URL(config.url).host}`;
/** A page names itself, so that two of them in one browser are two screens. */
export const screenOf = (req) => /^[\w-]{6,40}$/.exec(req.headers?.["x-tesplay-screen"] || "")?.[0] ?? req.session?.id;

/**
 * `item` is always what the media service keeps for a stream that somebody chose, with its `account` and
 * `screen`. `stop(item)` ends a conversion that would otherwise take the stream from somebody.
 */
export function createAccountStreams({ now = Date.now, stop = () => {} } = {}) {
  const accounts = new Map();
  const account = (id) => accounts.get(id) ?? accounts.set(id, { screens: new Map(), choices: 0, allowed: 1, askedAt: -Infinity }).get(id);
  /** What is known of the screen this stream is on, unless that shows something else by now. */
  const of = (item) => { const screen = accounts.get(item.account)?.screens.get(item.screen); return screen?.item === item ? screen : null; };
  const reading = ({ item }) => item?.controllers?.size > 0;
  const others = (own, { screens }) => [...screens.values()].filter((other) => other !== own && other.item && (reading(other) || now() - other.seenAt < WATCHED_MS));
  /** Whether `other` opened a stream so shortly before the end of this one that it may be the reason. */
  const since = (own) => (other) => other.converted && reading(other) || other.openedAt >= own.seenAt - SETTLED_MS;
  /** Whether `other` was still served when the newest stream had been open for a while. */
  const beside = (newest) => (other) => other !== newest && (other.converted
    ? !newest.converted && Math.min(other.served, newest.served) - Math.max(newest.openedAt, other.steadyFrom) >= CONVERTED_MS
    : other.served - newest.openedAt >= SETTLED_MS);
  /** Why this screen has to leave the stream to somebody, or null. */
  const lost = (own, mine) => {
    if (own.soon.filter((at) => now() - at < WITHIN_MS).length >= (own.live ? TIMES.channel : TIMES.film)) return BY_SOMEBODY;
    const later = others(own, mine).filter((other) => other.choice > own.choice);
    return later.length >= mine.allowed && (own.yields || later.some(since(own))) ? BY_A_SCREEN : null;
  };

  return {
    /** Something is about to be opened on a screen. With `again` nobody has chosen it: the screen goes on by itself. */
    chosen(item, { again = false, live = false, converted = false } = {}) {
      const mine = account(item.account), { screens } = mine, before = again && screens.get(item.screen), at = now();
      screens.delete(item.screen);
      screens.set(item.screen, { item, live, converted, choice: before?.choice ?? ++mine.choices, openedAt: at, seenAt: at, served: 0, steadyFrom: at, over: false, yields: false, soon: before?.soon ?? [] });
      if (screens.size > SCREENS) screens.delete(screens.keys().next().value);
    },
    /** The provider is asked for the stream anew. */
    opened(item) {
      const screen = of(item);
      if (screen) Object.assign(screen, { openedAt: now(), seenAt: now(), served: 0, over: false, yields: false });
    },
    /** The provider answers with a piece of it. */
    served(item) {
      const screen = of(item);
      if (!screen) return;
      if (now() - screen.served > PAUSE_MS) screen.steadyFrom = now();
      Object.assign(screen, { served: now(), seenAt: now(), over: false });
      const mine = account(item.account), together = [screen, ...others(screen, mine)].filter(({ served, over }) => served && !over);
      const newest = together.reduce((one, other) => other.openedAt > one.openedAt ? other : one);
      mine.allowed = Math.max(mine.allowed, 1 + together.filter(beside(newest)).length);
    },
    /** It was still arriving until now. */
    seen(item) {
      const screen = of(item);
      if (screen && !screen.over) screen.seenAt = now();
    },
    /** The provider refuses what it has served, or broke it off. Returns why it has to stay so, or null when it may be opened again. */
    ended(item) {
      const screen = of(item);
      if (!screen) return null;
      const mine = account(item.account), at = now();
      // Refused from the start, or since it was opened anew: then nobody has taken it.
      if (!screen.served) { screen.soon = []; return null; }
      if (screen.over) return lost(screen, mine);
      screen.over = true;
      const why = lost(screen, mine);
      if (why) return why;
      // This one was chosen last, so when another one's stream has ended it, that one has to stop.
      const rivals = others(screen, mine), blamed = rivals.length < mine.allowed ? [] : rivals.filter(since(screen)).filter(({ choice }) => choice < screen.choice);
      for (const other of blamed) { other.over = other.yields = true; if (other.converted) stop(other.item); }
      if (!blamed.length) screen.soon = at - screen.openedAt < SOON_MS ? [...screen.soon, at].slice(-TIMES.film) : [];
      return lost(screen, mine);
    },
    /** Whether to ask the provider how many streams it allows: somebody watches on another screen of the account already. */
    unsure({ account: id, screen: name }) {
      const mine = accounts.get(id);
      if (!mine || now() - mine.askedAt < ASK_AGAIN_MS || !others(mine.screens.get(name), mine).length) return false;
      mine.askedAt = now();
      return true;
    },
    /** It says so many. */
    allows({ account: id }, count) { const mine = account(id); if (count > mine.allowed) mine.allowed = count; },
    /** It was closed here. */
    closed(item) {
      const screen = of(item);
      if (screen) screen.item = null;
    },
    /** Why a stream that has ended must not be opened again, or null. */
    stays(item) {
      const screen = of(item);
      return screen?.over ? lost(screen, account(item.account)) : null;
    },
    /** Why a screen whose player has stopped must not go on by itself, or null. A stream names its account and screen as well. */
    taken({ account: id, screen: name }) {
      const screen = accounts.get(id)?.screens.get(name);
      return screen ? lost(screen, account(id)) : null;
    },
  };
}
