// The first requests of a page load are started by a small script in index.html while the app's
// code is still downloading, instead of one after another once it has run:
//   - "who is signed in?" on every load;
//   - for a returning viewer, the reads every signed-in start makes (settings, connections,
//     library) and, when opening Home, the reads for its rows. Their paths are remembered here.
// The app then picks each answer up instead of asking again. An answer is used once, only during
// start-up, and never after something was changed (sign-in, sign-out, profile, library).

export type EarlyRequests = { at: number; requests: Record<string, Promise<Response>> };
type PathStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export const STARTUP_STORAGE_KEY = 'tesplay:startup:v1';
/** What may be asked ahead of time. index.html checks the same pattern: change both together. */
export const REPLAYABLE = /^\/(settings|connections|library\/state|catalog\?[\w=&%.*~+-]*|youtube\/[\w-]+\/feed)$/;
export const MAX_REPLAYED = 12;
/** Read by every signed-in start, whatever screen opens first. */
export const SESSION_READS = ['/settings', '/connections', '/library/state'];
const ANSWER_LIFETIME_MS = 30_000;

export function createStartupRequests({ early, storage, now = Date.now }: {
  early?: EarlyRequests;
  storage: () => PathStorage;
  now?: () => number;
}) {
  const pending = new Map(Object.entries(early?.requests ?? {}));
  const startedAt = early?.at ?? now();
  let saved: string | null | undefined;
  return {
    /** The answer to a read that index.html already started, if there is one and it is still fresh. */
    take(path: string): Promise<Response> | undefined {
      if (!pending.size) return undefined;
      if (now() - startedAt > ANSWER_LIFETIME_MS) { pending.clear(); return undefined; }
      const answer = pending.get(path);
      pending.delete(path);
      return answer;
    },
    /** Every API call passes through here: a change retires the answers that were read before it. */
    note(path: string, method: string): void {
      // The phone-remote heartbeat changes nothing that these reads return.
      if (method !== 'GET' && !path.startsWith('/remote/')) pending.clear();
    },
    /** A signed-in viewer's start-up reads, for the next visit: the session's, then Home's rows. */
    remember(homeReads: string[]): void {
      const paths = [...new Set([...SESSION_READS, ...homeReads])].filter(path => REPLAYABLE.test(path) && !/[?&]refresh=/.test(path)).slice(0, MAX_REPLAYED);
      const value = JSON.stringify({ paths });
      if (value === saved) return;
      try { storage().setItem(STARTUP_STORAGE_KEY, value); saved = value; }
      catch { /* Private browsing: the next load simply asks in the usual order. */ }
    },
    /** Nobody is signed in: nothing to ask for ahead of time on the next visit. */
    forget(): void {
      pending.clear();
      if (saved === null) return;
      try { storage().removeItem(STARTUP_STORAGE_KEY); saved = null; } catch { /* Nothing was stored. */ }
    },
  };
}
export type StartupRequests = ReturnType<typeof createStartupRequests>;

type HomeLoader<Connection, Star> = (connection: Connection, request: (path: string, signal: AbortSignal) => Promise<{ items: never[] }>, signal: AbortSignal, stars: Star[]) => Promise<unknown>;
/** The reads Home will make for these connections and stars, found by running its own loader against a recorder. */
export async function homeReads<Connection, Star>(connections: Connection[], stars: Star[], loadHome: HomeLoader<Connection, Star>): Promise<string[]> {
  const paths: string[] = [], signal = new AbortController().signal;
  await Promise.all(connections.map(connection => loadHome(connection, async path => { paths.push(path); return { items: [] }; }, signal, stars).catch(() => undefined)));
  return paths;
}
