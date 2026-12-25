import test from 'node:test';
import assert from 'node:assert/strict';
import { createProgramGuide } from '../server/program-guide.js';

const HOUR = 3600000, c = { id: 'c1' };
function setup({ answer, store, saveMs = 1 } = {}) {
  const clock = { now: Date.parse('2024-06-01T12:00:00Z') }, asked = [];
  let active = 0;
  const load = { most: 0 };
  const programs = (title, hours = 6) => [{ title, start: new Date(clock.now - HOUR).toISOString(), end: new Date(clock.now + hours * HOUR).toISOString() }];
  const guide = createProgramGuide({ store, now: () => clock.now, saveMs, ask: async (connection, id) => {
    asked.push(`${connection.id}/${id}`.replace('c1/', '')); load.most = Math.max(load.most, ++active);
    await new Promise((resolve) => setTimeout(resolve, 2)); active--;
    return answer ? answer(id, programs) : programs(`Show ${id}`);
  } });
  return { guide, asked, clock, load, programs };
}
const title = (programs) => programs[0]?.title;

test('channels that share a guide are asked for once per connection, and at most six requests run at a time', async () => {
  const { guide, asked, load } = setup();
  const all = await Promise.all(Array.from({ length: 30 }, (_, i) => guide.programs(c, String(i), `guide${i % 10}`, 12)));
  assert.equal(asked.length, 10); assert.ok(load.most <= 6, String(load.most));
  assert.equal(title(all[13]), 'Show 3'); assert.equal(title(all[3]), 'Show 3');
  // Another connection has its own answers, whatever the guide is called there.
  await guide.programs({ id: 'c2' }, '3', 'guide3', 12);
  assert.deepEqual(asked.slice(10), ['c2/3']);
  // A channel whose guide is not known is asked for itself.
  assert.equal(title(await guide.programs(c, '77', undefined, 12)), 'Show 77');
  await guide.programs(c, '77', undefined, 12);
  assert.deepEqual(asked.slice(11), ['77']);
});

test('channels listed without a guide are not asked for, once a few of them turned out to have none', async () => {
  const { guide, asked } = setup({ answer: () => [] });
  for (let i = 0; i < 3; i++) assert.deepEqual(await Promise.all(Array.from({ length: 40 }, (_, n) => guide.programs(c, String(i * 100 + n), null, 12))), Array(40).fill([]));
  assert.equal(asked.length, 6);
  // A provider that has guides it does not mention: every channel is asked for.
  const other = setup({ answer: (id, programs) => (Number(id) % 2 ? programs(`Show ${id}`) : []) });
  const found = await Promise.all(Array.from({ length: 40 }, (_, n) => other.guide.programs(c, String(n), null, 12)));
  assert.equal(other.asked.length, 40); assert.deepEqual(found.map((x) => x.length), Array.from({ length: 40 }, (_, n) => n % 2));
});

test('an outage does not pass for a provider without a guide', async () => {
  let down = true; const { guide, asked } = setup({ answer: (id, programs) => { if (down) throw new Error('down'); return programs(`Show ${id}`); } });
  const first = await Promise.allSettled(Array.from({ length: 10 }, (_, n) => guide.programs(c, String(n), null, 12)));
  assert.ok(first.every((one) => one.status === 'rejected')); assert.equal(asked.length, 10);
  down = false;
  assert.equal((await Promise.all(Array.from({ length: 30 }, (_, n) => guide.programs(c, String(n), null, 12)))).filter((programs) => programs.length).length, 30);
});

test('where the shared guide is empty a channel is asked for itself, until that proves useless', async () => {
  // Channel 1 of each guide has nothing; the others do: the provider keeps them apart.
  const apart = setup({ answer: (id, programs) => (id.endsWith('1') ? [] : programs(`Show ${id}`)) });
  assert.deepEqual(await apart.guide.programs(c, '11', 'one', 12), []);
  assert.equal(title(await apart.guide.programs(c, '12', 'one', 12)), 'Show 12');
  assert.equal(title(await apart.guide.programs(c, '11', 'one', 12)), 'Show 12', 'what was found is shared from then on');
  assert.deepEqual(apart.asked, ['11', '12']);
  // Guides that are empty for everyone: a few channels show it, the rest are not asked for.
  const empty = setup({ answer: () => [] });
  for (let i = 0; i < 40; i++) assert.deepEqual(await empty.guide.programs(c, String(i), 'none', 12), []);
  assert.equal(empty.asked.length, 7);
});

test('a schedule is asked for again when it is old or has run out, behind the one that still fills the screen', async () => {
  const { guide, asked, clock } = setup();
  await guide.programs(c, '1', 'g', 12);
  clock.now += 14 * 60000; await guide.programs(c, '1', 'g', 12); assert.equal(asked.length, 1);
  clock.now += 2 * 60000;
  const before = await guide.programs(c, '1', 'g', 12); assert.equal(asked.length, 2);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.notEqual(await guide.programs(c, '1', 'g', 12), before); assert.equal(asked.length, 2);
  // Too short to fill the screen by now: the viewer gets the new one.
  clock.now += 3 * HOUR;
  assert.equal(Date.parse((await guide.programs(c, '1', 'g', 12))[0].end), clock.now + 6 * HOUR); assert.equal(asked.length, 3);
  // Without an answer an earlier schedule stays, and a channel that never had one says so.
  let broken = false;
  const failing = setup({ answer: (id, programs) => { if (broken) throw new Error('down'); return programs('Kept'); } });
  await failing.guide.programs(c, '1', 'g', 12); broken = true; failing.clock.now += 20 * 60000;
  assert.equal(title(await failing.guide.programs(c, '1', 'g', 12)), 'Kept'); await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(title(await failing.guide.programs(c, '1', 'g', 12)), 'Kept');
  await assert.rejects(failing.guide.programs(c, '2', 'h', 12), /down/);
});

test('schedules are kept across a restart, except old ones and those of a connection that changed', async () => {
  const rows = new Map(), store = { readGuide: (id, guide) => rows.get(`${id}|${guide}`), writes: 0,
    writeGuides(id, guides) { store.writes++; for (const { guide, at, programs } of guides) rows.set(`${id}|${guide}`, { at, programs }); } };
  // Long enough for three answers to arrive within it, also on a busy machine.
  const saveMs = 60, saved = () => new Promise((resolve) => setTimeout(resolve, 2 * saveMs));
  const first = setup({ store, saveMs });
  await Promise.all(['1', '2', '3'].map((id) => first.guide.programs(c, id, `g${id}`, 12)));
  await saved();
  assert.equal(rows.size, 3); assert.equal(store.writes, 1, 'stored together');
  const second = setup({ store, saveMs });
  assert.equal(title(await second.guide.programs(c, '9', 'g2', 12)), 'Show 2'); assert.equal(second.asked.length, 0);
  second.guide.forget('c1'); rows.clear();
  assert.equal(title(await second.guide.programs(c, '9', 'g2', 12)), 'Show 9');
  second.clock.now += 13 * HOUR; await saved();
  const third = setup({ store, saveMs }); third.clock.now = second.clock.now;
  assert.equal(title(await third.guide.programs(c, '10', 'g2', 12)), 'Show 10');
  // A store that cannot write changes nothing for the viewer.
  const broken = setup({ store: { writeGuides() { throw new Error('disk full'); } } });
  assert.equal(title(await broken.guide.programs(c, '1', 'g', 12)), 'Show 1'); await new Promise((resolve) => setTimeout(resolve, 10));
});
