// YouTube's pages now answer with more response headers than Node accepts by
// default (16 KB; one reporting header alone is over 13 KB), which fails every
// fetch of them with UND_ERR_HEADERS_OVERFLOW, such as the request that starts
// the phone sign-in. Node's fetch takes its limits from a process-wide
// dispatcher; replace it with one of the same kind that accepts larger headers.
// Incoming requests to TesPlay's own server keep Node's default limit.
const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");
let raised = false;

/** Lets fetch() accept responses with up to `bytes` of headers. Safe to call more than once. */
export function allowLargeResponseHeaders(bytes = 256 * 1024) {
  if (raised) return true;
  try {
    // Reading fetch loads Node's HTTP client, which creates the dispatcher.
    void globalThis.fetch;
    const current = globalThis[GLOBAL_DISPATCHER];
    if (typeof current?.constructor !== "function") return false;
    globalThis[GLOBAL_DISPATCHER] = new current.constructor({ maxHeaderSize: bytes });
    raised = true;
  } catch { /* Keep the default dispatcher; fetches of very large headers keep failing. */ }
  return raised;
}
