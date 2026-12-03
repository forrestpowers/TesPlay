import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { openSteadyRange } from "../server/media.js";

const payload = Buffer.from(Array.from({ length: 1024 * 1024 }, (_, i) => i % 251));
/**
 * A stand-in provider: `plan(n)` says how the n-th request for the file behaves:
 * "fast", "trickle" (16 KB every 200 ms), "cut" (stops after 100 KB and closes) or a status code.
 */
function provider(plan) {
  const calls = [];
  const request = async (_url, { headers, signal }) => {
    const [, from, to] = /bytes=(\d+)-(\d+)/.exec(headers.Range).map(Number);
    const n = calls.push({ from, to });
    const mode = plan(n);
    const body = new PassThrough();
    if (typeof mode === "number") return Object.assign(body.end(), { statusCode: mode, headers: {} });
    const response = Object.assign(body, { statusCode: 206, headers: { "content-range": `bytes ${from}-${to}/${payload.length}`, "content-type": "video/mp4" } });
    const slice = payload.subarray(from, to + 1);
    let timer;
    signal?.addEventListener("abort", () => { clearInterval(timer); body.destroy(Object.assign(new Error("aborted"), { name: "AbortError" })); }, { once: true });
    if (mode === "fast") setImmediate(() => body.end(slice));
    if (mode === "cut") setImmediate(() => { body.write(slice.subarray(0, 100 * 1024)); body.end(); });
    if (mode === "trickle") { let at = 0; timer = setInterval(() => { if (body.destroyed) return clearInterval(timer); body.write(slice.subarray(at, at + 16 * 1024)); at += 16 * 1024; if (at >= slice.length) { clearInterval(timer); body.end(); } }, 200); }
    return response;
  };
  return { request, calls };
}
const read = async (chunks) => { const parts = []; for await (const chunk of chunks) parts.push(chunk); return Buffer.concat(parts); };
const options = (request, extra = {}) => ({ request, from: 0, to: payload.length - 1, graceMs: 300, minBytesPerSecond: 500_000, ...extra });

test("a fast provider is read with one request", async () => {
  const { request, calls } = provider(() => "fast");
  const { response, chunks } = await openSteadyRange("https://v.example/f", options(request));
  assert.equal(response.statusCode, 206);
  assert.deepEqual(await read(chunks), payload);
  assert.equal(calls.length, 1);
});

test("a trickling connection is replaced from where it got to, and the bytes stay in order", async () => {
  const { request, calls } = provider((n) => (n === 1 ? "trickle" : "fast"));
  const began = performance.now();
  const { chunks } = await openSteadyRange("https://v.example/f", options(request));
  assert.deepEqual(await read(chunks), payload, "every byte, once, in order");
  assert.ok(performance.now() - began < 2000, "instead of the minute a trickle would take");
  assert.equal(calls.length, 2);
  assert.ok(calls[1].from > 0 && calls[1].to === payload.length - 1, "the second request resumes where the first stopped");
});

test("a connection that closes early is resumed", async () => {
  const { request, calls } = provider((n) => (n === 1 ? "cut" : "fast"));
  const { chunks } = await openSteadyRange("https://v.example/f", options(request));
  assert.deepEqual(await read(chunks), payload);
  assert.deepEqual(calls.map((call) => call.from), [0, 100 * 1024]);
});

test("restarts are bounded: a provider that is always slow is read slowly rather than given up", async () => {
  const { request, calls } = provider(() => "trickle");
  const { chunks } = await openSteadyRange("https://v.example/f", options(request, { to: 200 * 1024 - 1, maxRestarts: 2, graceMs: 100 }));
  assert.equal((await read(chunks)).length, 200 * 1024);
  assert.equal(calls.length, 3, "two replacements, then the last connection is kept");
});

test("time spent waiting on a slow viewer is not blamed on the provider", async () => {
  const { request, calls } = provider(() => "fast");
  const { chunks } = await openSteadyRange("https://v.example/f", options(request, { graceMs: 50 }));
  const parts = [];
  for await (const chunk of chunks) { parts.push(chunk); await new Promise((resolve) => setTimeout(resolve, 120)); }
  assert.deepEqual(Buffer.concat(parts), payload);
  assert.equal(calls.length, 1, "no restart while the reader was the slow side");
});

test("an error answer is handed back for the caller, and a failed resume ends the read", async () => {
  const refused = provider(() => 403);
  const result = await openSteadyRange("https://v.example/f", options(refused.request));
  assert.deepEqual([result.response.statusCode, result.chunks], [403, null]);
  const resumeRefused = provider((n) => (n === 1 ? "cut" : 403));
  const { chunks } = await openSteadyRange("https://v.example/f", options(resumeRefused.request));
  await assert.rejects(read(chunks), /HTTP 403 when resuming/);
  const stopped = provider(() => "trickle"), controller = new AbortController();
  const open = await openSteadyRange("https://v.example/f", options(stopped.request, { signal: controller.signal, graceMs: 10_000 }));
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(read(open.chunks));
  assert.equal(stopped.calls.length, 1, "a viewer who leaves stops the read without retries");
});
