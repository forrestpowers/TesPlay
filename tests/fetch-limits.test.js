import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { allowLargeResponseHeaders } from "../server/fetch-limits.js";

test("fetch accepts YouTube-sized response headers once the limit is raised", async (t) => {
  // YouTube's TV page sends about 17 KB of headers; Node's fetch stops at 16 KB.
  const server = http.createServer((_req, res) => res.writeHead(200, { "connection-allowlist-report-only": "x".repeat(24 * 1024) }).end("ok"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/tv`;
  await assert.rejects(fetch(url), (error) => error.cause?.code === "UND_ERR_HEADERS_OVERFLOW", "Node's default refuses them");
  assert.equal(allowLargeResponseHeaders(), true);
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "ok");
  assert.equal(allowLargeResponseHeaders(), true, "calling it again changes nothing");
  assert.equal((await fetch(url)).status, 200);
});
