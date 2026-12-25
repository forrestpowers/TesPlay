export class AccessSessionExpiredError extends Error {
  constructor() {
    super("Your server sign-in expired. Reload TesPlay to sign in again; your library is saved.");
  }
}

/** Reads that index.html started before this code had loaded (see startup-requests.ts). */
type StartupSource = { take(path: string): Promise<Response> | undefined; note(path: string, method: string): void };
let startup: StartupSource | undefined;
export function connectStartupRequests(source: StartupSource | undefined): void { startup = source; }

/** This page, for the server: two of them in one browser are two screens (see server/account-streams.js). */
const SCREEN = Math.random().toString(36).slice(2).padEnd(8, '0');
/** Ask a reverse proxy's sign-in layer for an HTTP error instead of following an HTML login redirect. */
export const tesPlayFetch: typeof fetch = (input, init) => request(input, init);
async function request(input: RequestInfo | URL, init?: RequestInit, started?: Promise<Response>): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  const ownApi = url.origin === location.origin && url.pathname.startsWith('/api/');
  if (!ownApi) return fetch(input, init);
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  headers.set('X-Requested-With', 'XMLHttpRequest');
  headers.set('X-TesPlay-Screen', SCREEN);
  // An answer that was asked for early stands in for this request only if it succeeded;
  // a failed or refused one is asked again here, so errors are handled exactly as before.
  let res = started ? await started.then(early => (early.ok ? early : undefined), () => undefined) : undefined;
  if (res) init?.signal?.throwIfAborted();
  res ??= await fetch(input, { ...init, headers, redirect: 'manual' });
  if (res.type === 'opaqueredirect' || (res.status === 401 && !res.headers.get('content-type')?.includes('application/json')))
    throw new AccessSessionExpiredError();
  // The player only sees a failed status; keep the server's explanation for its error message.
  // Read the short explanation now: the player aborts a failed request at once, which also ends its body.
  if (!res.ok && /^\/api\/media\//.test(url.pathname) && res.headers.get('content-type')?.includes('application/json')) {
    const text = await res.text().catch(() => '');
    lastMediaError = null;
    try { const { error, code } = JSON.parse(text) as { error?: unknown; code?: unknown }; if (typeof error === 'string') lastMediaError = { at: Date.now(), message: error.slice(0, 300), taken: code === STREAM_TAKEN }; } catch { /* Not an explanation. */ }
    return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers });
  }
  return res;
}

/** Whether the server can be reached right now. A few hundred bytes, and nothing for a provider to do. */
export function reachable(patienceMs = 3000): Promise<boolean> {
  return tesPlayFetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(patienceMs) })
    .then(response => response.status < 500, error => error instanceof AccessSessionExpiredError);
}

/** When the last piece of a film or channel arrived, on the clock of performance.now(). */
export const arrival = { at: 0 };
export function arrived(): void { arrival.at = performance.now(); }

/** The server's word for a stream that somebody else on the IPTV account has now: only a person may ask for it again. */
export const STREAM_TAKEN = 'stream-taken';
let lastMediaError: { at: number; message: string; taken: boolean } | null = null;
/** The explanation the server gave for the most recent failed media request, if it was recent. */
export function recentMediaError(maxAgeMs = 20_000) {
  return lastMediaError && Date.now() - lastMediaError.at <= maxAgeMs ? lastMediaError : null;
}
export function clearMediaError(): void { lastMediaError = null; }

export class ApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly code?:string) { super(message); }
}

export async function api<T = Record<string, never>>(
  path: string,
  body?: unknown,
  method?: string,
  signal?: AbortSignal,
  keepalive = false,
): Promise<T> {
  const verb = method || (body === undefined ? "GET" : "POST");
  startup?.note(path, verb);
  const res = await request(`/api${path}`, {
    method: verb,
    credentials: "same-origin",
    headers:
      body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
    keepalive,
  }, verb === "GET" && body === undefined ? startup?.take(path) : undefined);
  return answerOf<T>(res);
}
/** The content of an API answer, or its explanation as an error. */
export async function answerOf<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => {
    if (!res.ok && res.status >= 500)
      throw new Error(`The TesPlay server is temporarily unavailable (${res.status}). Please try again in a moment.`);
    throw new Error("The server returned an unreadable response. Reload TesPlay and sign in again if requested.");
  });
  if (!res.ok) throw new ApiError(data.error || `Request failed (${res.status}).`, res.status, data.code);
  return data as T;
}
/** What browsers say of a request that nobody answered. */
const UNANSWERED = /^(?:Failed to fetch|Load failed|NetworkError\b)/;
export const unanswered = (error: unknown) => error instanceof TypeError && UNANSWERED.test(error.message);
export function errorMessage(error: unknown) {
  if (unanswered(error)) return "There is no connection to your server.";
  return error instanceof Error
    ? error.message
    : "Something went wrong. Please try again.";
}
export function youtubeId(input: string) {
  if (/^[A-Za-z0-9_-]{11}$/.test(input.trim())) return input.trim();
  try {
    const u = new URL(input);
    if (u.hostname === "youtu.be")
      return u.pathname.slice(1).match(/^[A-Za-z0-9_-]{11}$/)?.[0];
    if (
      ["youtube.com", "www.youtube.com", "m.youtube.com", "www.youtube-nocookie.com", "youtube-nocookie.com"].includes(u.hostname)
    )
      return (u.searchParams.get("v") || u.pathname.split("/")[2] || "").match(
        /^[A-Za-z0-9_-]{11}$/,
      )?.[0];
  } catch {
    /* Not a video URL. */
  }
  return undefined;
}
