// Where the paid parts of YouTube videos are, as their viewers marked them: SponsorBlock, https://sponsor.ajay.app
// (data under CC BY-NC-SA 4.0).
//
// This server asks, with the first four digits of a checksum of the video's id. A great many videos share
// those, so SponsorBlock learns neither who is watching nor what.
import { createHash } from 'node:crypto';
import { providerError, readBody, requestRemote } from './media.js';

const SERVICE = 'https://sponsor.ajay.app/api/skipSegments/';
/** Paid promotion. What makers say of their own things is another category (`selfpromo`), and stays in. */
const CATEGORY = 'sponsor';
/** Seconds. A jump past less than this takes about as long as it saves. */
const SHORTEST = 3;
const KEPT_MS = 60 * 60_000, FAILED_MS = 20_000, MAX_VIDEOS = 500, MAX_PARTS = 100, MAX_BYTES = 4 * 1024 * 1024, TIMEOUT_MS = 5000;

/** The paid parts of one video, out of an answer about all those it may be; with the video's length when each was marked. */
export function sponsorParts(answer, videoId) {
  if (!Array.isArray(answer)) throw new Error('Not an answer.');
  const marked = answer.find((video) => video?.videoID === videoId)?.segments;
  return (Array.isArray(marked) ? marked : []).flatMap((mark) => {
    const [start, end] = Array.isArray(mark?.segment) ? mark.segment : [], duration = mark?.videoDuration;
    if (mark?.category !== CATEGORY || mark.actionType !== 'skip' || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end - start < SHORTEST) return [];
    return [{ start, end, ...(Number.isFinite(duration) && duration > 0 ? { duration } : {}) }];
  }).sort((a, b) => a.start - b.start).slice(0, MAX_PARTS);
}

export function createSponsorBlock({ request = requestRemote, now = Date.now } = {}) {
  /** Videos asked about lately, the latest last. */
  const known = new Map();
  async function ask(videoId) {
    const url = new URL(createHash('sha256').update(videoId).digest('hex').slice(0, 4), SERVICE);
    url.search = new URLSearchParams({ categories: JSON.stringify([CATEGORY]), actionTypes: '["skip"]' });
    const response = await request(url, { headers: { Accept: 'application/json' }, allowedPrivateHosts: [], timeout: TIMEOUT_MS, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (response.statusCode !== 200) response.resume();
    // None of the videos it may be has any.
    if (response.statusCode === 404) return [];
    if (response.statusCode !== 200) throw new Error(`HTTP ${response.statusCode}`);
    return sponsorParts(JSON.parse(await readBody(response, MAX_BYTES)), videoId);
  }
  return function sponsors(videoId) {
    const kept = known.get(videoId);
    if (kept && kept.until > now()) return kept.parts;
    const entry = { until: Infinity, parts: ask(videoId).then(
      (parts) => { entry.until = now() + KEPT_MS; return parts; },
      () => { entry.until = now() + FAILED_MS; throw providerError('SponsorBlock did not answer.', 502); },
    ) };
    known.delete(videoId);
    if (known.size >= MAX_VIDEOS) known.delete(known.keys().next().value);
    known.set(videoId, entry);
    return entry.parts;
  };
}
