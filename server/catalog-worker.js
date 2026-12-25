// Runs on a second thread: unpacks and reads a provider's long film, series or channel list and
// prepares its catalogue parts, so the main thread keeps answering and relaying video.
// It receives the answer's bytes as they arrive and sends back each part's bytes; nothing else is shared.
import { parentPort } from "node:worker_threads";
import { readList } from "./catalog-reader.js";

const lists = new Map();
/** The chunks of one list, in the order they come; the sender is told how much has been used. */
function incoming(id) {
  const waiting = [];
  let ended = false, wake = null;
  const next = () => { wake?.(); wake = null; };
  return {
    add(chunk) { waiting.push(chunk); next(); },
    end() { ended = true; next(); },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (waiting.length) { const chunk = waiting.shift(); yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength); parentPort.postMessage({ id, used: chunk.byteLength }); }
        if (ended) return;
        await new Promise((resolve) => { wake = resolve; });
      }
    },
  };
}
parentPort.on("message", async ({ id, start, chunk, end }) => {
  if (chunk) return lists.get(id)?.add(chunk);
  if (end) return lists.get(id)?.end();
  const list = incoming(id);
  lists.set(id, list);
  try {
    const done = await readList(start.kind, list, (part) => parentPort.postMessage({ id, part }, [part.buffer]), { maxBytes: start.maxBytes });
    parentPort.postMessage({ id, done });
  } catch (error) {
    parentPort.postMessage({ id, error: error?.reason || "failed" });
  } finally {
    lists.delete(id);
  }
});
