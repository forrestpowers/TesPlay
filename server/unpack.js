// Provider lists travel compressed when the provider can: about an eighth of the bytes.
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";

/** What is wrong with an answer: `reason` is "invalid", "rejected" or "large". */
export class AnswerError extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

/** The bytes of an answer as they were before the provider compressed them, however it labelled them. */
export async function* unpacked(chunks, maxBytes = Infinity) {
  const source = chunks[Symbol.asyncIterator]?.() ?? chunks[Symbol.iterator]();
  let first = await source.next(), size = 0;
  while (!first.done && !first.value.length) first = await source.next();
  async function* rest() {
    try { for (let next = first; !next.done; next = await source.next()) yield next.value; } finally { await source.return?.(); }
  }
  // Compressed bytes say so themselves; JSON never begins like this.
  const gzip = !first.done && first.value[0] === 0x1f && (first.value.length === 1 || first.value[1] === 0x8b);
  if (!gzip) { for await (const chunk of rest()) { if ((size += chunk.length) > maxBytes) throw new AnswerError("large"); yield chunk; } return; }
  const input = Readable.from(rest()), output = createGunzip({ chunkSize: 128 * 1024 });
  let failed = null;
  input.on("error", (error) => { failed = error; output.destroy(error); });
  input.pipe(output);
  try {
    for await (const chunk of output) { if ((size += chunk.length) > maxBytes) throw new AnswerError("large"); yield chunk; }
  } catch (error) { throw failed || (error instanceof AnswerError ? error : new AnswerError("invalid")); }
  finally { input.destroy(); output.destroy(); }
}
