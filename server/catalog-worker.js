// Runs on a second thread: reads a provider's long film, series or channel list and
// prepares its catalogue parts, so the main thread keeps answering and relaying video.
// It receives the answer's bytes and sends back the parts' bytes; nothing else is shared.
import { parentPort } from "node:worker_threads";
import { StringDecoder } from "node:string_decoder";
import { buildParts } from "./catalog-index.js";

parentPort.on("message", async ({ id, kind, body }) => {
  try {
    let value;
    try {
      // The answer arrives in slabs; decode them in turn rather than joining them first.
      const decoder = new StringDecoder("utf8");
      let text = "";
      for (const slab of body) text += decoder.write(Buffer.from(slab.buffer, slab.byteOffset, slab.byteLength));
      value = JSON.parse(text + decoder.end());
    } catch {
      return parentPort.postMessage({ id, error: "invalid" });
    }
    if (value?.user_info && String(value.user_info.auth) !== "1") return parentPort.postMessage({ id, error: "rejected" });
    const parts = await buildParts(kind, value);
    parentPort.postMessage({ id, parts }, parts.map((part) => part.buffer));
  } catch {
    parentPort.postMessage({ id, error: "failed" });
  }
});
