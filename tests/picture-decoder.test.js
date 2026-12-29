import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const code = ts.transpileModule(readFileSync(new URL('../src/picture-decoder.ts', import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { pictureDecoders } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));

const CONFIG = { codec: 'avc1.640029', codedWidth: 1920, codedHeight: 1080 }, turn = () => new Promise((resolve) => setTimeout(resolve, 5));
/** Decoders that answer in the next turn, as a browser's do. `device` and `browser`: how many pictures each shows before it refuses the next. */
function machine({ device = Infinity, browser = Infinity } = {}) {
  const made = [];
  const open = (init) => {
    const one = { init, state: 'unconfigured', decodeQueueSize: 0, given: [], shown: 0, flushes: [] };
    const by = () => one.config.hardwareAcceleration === 'prefer-software' ? 'browser' : 'device', limit = () => by() === 'browser' ? browser : device;
    const refuse = () => {
      if (one.state === 'closed') return;
      one.state = 'closed';
      for (const { reject } of one.flushes.splice(0)) reject(new DOMException('Refused.', 'EncodingError'));
      init.error(new DOMException(`The ${by()} refuses it.`, 'EncodingError'));
    };
    Object.assign(one, {
      configure(config) { one.config = config; one.state = 'configured'; },
      decode(chunk) {
        if (one.state !== 'configured') throw new DOMException('Not configured.', 'InvalidStateError');
        one.given.push(chunk);
        setTimeout(() => { if (one.state !== 'configured') return; if (one.shown >= limit()) return refuse(); one.shown++; init.output({ timestamp: chunk.timestamp, by: by() }); });
      },
      flush: () => new Promise((resolve, reject) => { one.flushes.push({ reject }); setTimeout(() => setTimeout(resolve)); }),
      close() { one.state = 'closed'; },
    });
    made.push(one);
    return one;
  };
  return { made, open };
}
function viewer(decoders) {
  const seen = [], errors = [], decoder = decoders.create({ output: (frame) => seen.push(`${frame.timestamp} ${frame.by}`), error: (error) => errors.push(error.message) });
  return { seen, errors, decoder };
}

test('a picture the device decodes stays with it, and nothing is kept back', async () => {
  const { made, open } = machine({ device: 2 }), decoders = pictureDecoders(open), { seen, errors, decoder } = viewer(decoders);
  decoder.configure(CONFIG);
  assert.deepEqual(made[0].config, CONFIG);
  for (const timestamp of [0, 40]) decoder.decode({ timestamp });
  await turn();
  assert.deepEqual(seen, ['0 device', '40 device']);
  // Trouble later on is not a refusal of the stream: the engine opens it again, with the device's decoder.
  decoder.decode({ timestamp: 80 });
  await turn();
  assert.deepEqual(errors, ['The device refuses it.']);
  assert.equal(made.length, 1); assert.equal(decoders.software, false);
});

test('what the device refuses from the start is given to the browser’s own decoder, every picture of it', async () => {
  const { made, open } = machine({ device: 0 }), decoders = pictureDecoders(open), { seen, errors, decoder } = viewer(decoders);
  decoder.configure(CONFIG);
  for (const timestamp of [0, 40, 80]) decoder.decode({ timestamp });
  await turn();
  assert.deepEqual(seen, ['0 browser', '40 browser', '80 browser']);
  assert.deepEqual(errors, []);
  assert.deepEqual(made[1].config, { ...CONFIG, hardwareAcceleration: 'prefer-software' });
  assert.equal(decoder.state, 'configured'); assert.equal(decoders.software, true);
  decoder.decode({ timestamp: 120 }); await turn();
  assert.equal(seen.at(-1), '120 browser');
  // After a jump it is not tried again.
  const after = viewer(decoders);
  after.decoder.configure(CONFIG); after.decoder.decode({ timestamp: 9000 }); await turn();
  assert.deepEqual(after.seen, ['9000 browser']); assert.equal(made.length, 3);
  // Another title starts afresh.
  const other = viewer(pictureDecoders(open));
  other.decoder.configure(CONFIG);
  assert.equal(made[3].config.hardwareAcceleration, undefined);
});

test('a stream neither decoder takes is reported once, with what the device said', async () => {
  const { made, open } = machine({ device: 0, browser: 0 }), decoders = pictureDecoders(open), { seen, errors, decoder } = viewer(decoders);
  decoder.configure(CONFIG); decoder.decode({ timestamp: 0 });
  await turn();
  assert.deepEqual(seen, []); assert.deepEqual(errors, ['The device refuses it.']); assert.equal(made.length, 2);
  assert.equal(decoders.software, false, 'the next attempt begins with the device again');
});

test('a browser without a decoder of its own reports what the device said', async () => {
  const { open } = machine({ device: 0 });
  let opened = 0;
  const { errors, decoder } = viewer(pictureDecoders((init) => { const one = open(init); if (opened++) one.configure = () => { throw new TypeError('Unsupported.'); }; return one; }));
  decoder.configure(CONFIG); decoder.decode({ timestamp: 0 });
  await turn();
  assert.deepEqual(errors, ['The device refuses it.']);
});

test('the end of a short stream waits for the decoder that took over', async () => {
  const { open } = machine({ device: 0 }), { seen, errors, decoder } = viewer(pictureDecoders(open));
  decoder.configure(CONFIG); decoder.decode({ timestamp: 0 });
  await decoder.flush();
  assert.deepEqual(seen, ['0 browser']); assert.deepEqual(errors, []);
  // A flush that fails for another reason still fails.
  const broken = machine(), other = viewer(pictureDecoders(broken.open));
  other.decoder.configure(CONFIG); other.decoder.decode({ timestamp: 0 }); await turn();
  broken.made[0].flush = () => Promise.reject(new Error('No.'));
  await assert.rejects(other.decoder.flush(), /No\./);
});

test('a title that was left does not open another decoder', async () => {
  const { made, open } = machine({ device: 0 }), { errors, decoder } = viewer(pictureDecoders(open));
  decoder.configure(CONFIG); decoder.decode({ timestamp: 0 }); decoder.close();
  await turn();
  assert.equal(made.length, 1); assert.deepEqual(errors, []); assert.equal(decoder.state, 'closed');
});

test('it says when decoding has stopped, until a picture comes again', async () => {
  const { open } = machine({ device: 0, browser: 1 }), decoders = pictureDecoders(open), first = viewer(decoders);
  first.decoder.configure(CONFIG);
  first.decoder.decode({ timestamp: 0 }); await turn(); await turn();
  assert.deepEqual(first.seen, ['0 browser']); assert.equal(decoders.failed, false, 'the other decoder shows it');
  first.decoder.decode({ timestamp: 40 }); await turn(); await turn();
  assert.equal(first.errors.length, 1); assert.equal(decoders.failed, true);
  const next = viewer(decoders);
  next.decoder.configure(CONFIG); next.decoder.decode({ timestamp: 40 }); await turn();
  assert.deepEqual(next.seen, ['40 browser']); assert.equal(decoders.failed, false);
});
