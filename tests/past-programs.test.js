// The app's part of catch-up TV: which past programs of a channel are offered, and how one becomes a title.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { parseCatchupId } from '../server/catchup.js';
import { validateMediaItem } from '../server/security.js';
// A clock that is an hour and a half off the full hour of UTC, and one with summer time, in one go each.
const zone = process.env.TZ;
const load = async (file) => import('data:text/javascript;base64,' + Buffer.from(ts.transpileModule(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText).toString('base64'));
const { recordingOf, isRecording, recording, channelOf, pastPrograms, canStartOver, aroundRecording, dayName, whenShown } = await load('catchup.ts');
const { carModeChannel } = await load('device-preferences.ts');
const inZone = (name, run) => { process.env.TZ = name; try { return run(); } finally { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; } };

const HOUR = 3600_000, at = (time, day = 20) => Date.parse(`2026-12-${day}T${time.length > 5 ? time : `${time}:00`}Z`);
const program = (title, start, end, day = 20, more = {}) => ({ title, start: new Date(at(start, day)).toISOString(), end: new Date(typeof end === 'number' ? end : at(end, day)).toISOString(), ...more });
const shown = (list) => list.map(({ title, start, end }) => `${new Date(start).toISOString().slice(8, 16).replace('T', ' ')}-${new Date(end).toISOString().slice(11, 16)}${title && ` ${title}`}`);

test('programs that follow each other are offered as the guide has them, up to the one that is on', () => inZone('UTC', () => {
  const guide = [program('Films', '18:00', '20:10'), program('News', '20:10', '20:15', 20, { description: 'Of the day' }), program('Sport', '20:15', '21:00'), program('Talk', '21:00', '22:00'), program('Night', '22:00', '23:00')];
  const list = pastPrograms(guide, at('18:00'), at('21:20'));
  assert.deepEqual(shown(list), ['20 18:00-20:10 Films', '20 20:10-20:15 News', '20 20:15-21:00 Sport', '20 21:00-22:00 Talk']);
  assert.equal(list[1].description, 'Of the day');
  assert.equal(canStartOver(list[3], at('21:03')), false); assert.equal(canStartOver(list[3], at('21:04')), true);
}));

test('listed twice, out of order, overlapping or senseless: each program is offered once, with its own times', () => inZone('UTC', () => {
  const guide = [program('B', '20:00', '21:00'), program('A', '19:00', '20:05'), program('B again', '20:00', '20:30'), program('B by seconds', '20:00:20', '21:00:20'), program('C', '20:55', '22:00'), program('Backwards', '20:30', '20:10'), { title: 'No time', start: 'x', end: 'y' }];
  assert.deepEqual(shown(pastPrograms(guide, at('19:00'), at('22:01'))), ['20 19:00-20:05 A', '20 20:00-21:00 B', '20 20:55-22:00 C', '20 22:00-01:00']);
}));

test('what is no longer kept from its beginning is left out', () => inZone('UTC', () => {
  const guide = [program('Half gone', '18:00', '19:30'), program('Whole', '19:30', '20:00')];
  assert.deepEqual(shown(pastPrograms(guide, at('18:40'), at('19:59'))), ['20 19:30-20:00 Whole']);
}));

test('without a guide one can begin at every full hour of this device, and a film is not cut in two', () => {
  const now = at('21:20');
  inZone('UTC', () => assert.deepEqual(shown(pastPrograms([], at('17:20'), now)), ['20 18:00-21:00', '20 19:00-22:00', '20 20:00-23:00', '20 21:00-00:00']));
  // India's full hours are half past in UTC.
  inZone('Asia/Kolkata', () => assert.deepEqual(shown(pastPrograms([], at('18:20'), now)), ['20 18:30-21:30', '20 19:30-22:30', '20 20:30-23:30']));
  // The same titles are named the same later on, or a place saved in one would be lost.
  inZone('UTC', () => { const names = (when) => pastPrograms([], at('00:00'), when).map((past) => recording({ id: '7', title: 'Seven', source: 'TV', type: 'live' }, past).id); assert.deepEqual(names(now + 5 * HOUR).slice(0, names(now).length), names(now)); });
});

test('gaps in a guide are offered by the hour, breaks are not, and what comes next ends them', () => inZone('UTC', () => {
  const guide = [program('A', '15:00', '15:50'), program('After a break', '15:59', '16:30'), program('Late', '21:00', '22:00'), program('Next', '23:30', '23:45')];
  assert.deepEqual(shown(pastPrograms(guide, at('14:00'), at('22:20'))),
    ['20 15:00-15:50 A', '20 15:59-16:30 After a break', '20 16:30-19:30', '20 17:00-20:00', '20 18:00-21:00', '20 19:00-21:00', '20 20:00-21:00', '20 21:00-22:00 Late', '20 22:00-23:30']);
}));

test('a channel that says the same all day is offered by the hour, under that name', () => inZone('UTC', () => {
  const guide = [program('Friends 24/7', '00:00', at('00:00', 21)), program('Friends 24/7', '00:00', at('00:00', 22), 21)], list = pastPrograms(guide, at('21:30'), at('01:10', 21));
  assert.deepEqual(shown(list), ['20 22:00-00:00 Friends 24/7', '20 23:00-00:00 Friends 24/7', '21 00:00-03:00 Friends 24/7', '21 01:00-04:00 Friends 24/7']);
}));

const channel = { id: '12', type: 'live', title: 'Seven HD', source: 'My TV', connectionId: 'c1', providerType: 'xtream', poster: '/logo.png', category: 'live:3', categoryLabel: 'Films', catchupDays: 5 };
test('a past program is a title of its own that belongs to its channel, and the server takes it as such', () => {
  const item = recording(channel, { title: 'Evening film', description: 'A story', start: at('20:15'), end: at('22:00') });
  assert.deepEqual(parseCatchupId(item.id), { channel: '12', start: at('20:15') / 1000, end: at('22:00') / 1000 });
  assert.deepEqual(validateMediaItem(item), Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined)));
  assert.deepEqual([item.type, item.title, item.subtitle, item.duration, item.category, item.contentKind], ['video', 'Evening film', 'Seven HD', 6300, 'live:3', 'live']);
  assert.deepEqual(JSON.parse(JSON.stringify(channelOf(item))), channel); assert.equal(channelOf(channel), channel);
  assert.equal(recording(channel, { title: '', start: at('20:00'), end: at('23:00') }).title, 'Seven HD');
  assert.doesNotThrow(() => validateMediaItem(recording(channel, { title: 'x'.repeat(400), start: at('20:00'), end: at('23:00') })));
  assert.deepEqual(recordingOf(item), { channel: '12', start: at('20:15'), end: at('22:00') });
  for (const other of [channel, { type: 'video', id: 'dQw4w9WgXcQ' }, { type: 'live', id: item.id }, { type: 'video', id: `${item.id}:1` }]) assert.equal(isRecording(other), false);
  // Every stretch that is offered can be asked for.
  for (const past of pastPrograms([program('All day', '00:00', at('00:00', 22))], at('00:00'), at('23:00', 21))) assert.ok(parseCatchupId(recording(channel, past).id));
});

test('a past program is converted for the car the way its channel is', () => {
  const item = recording(channel, { title: 'Evening film', start: at('20:15'), end: at('22:00') });
  assert.equal(carModeChannel(item), carModeChannel(channel)); assert.equal(carModeChannel({ connectionId: 'y', type: 'video', id: 'catchup' }), 'y:video:catchup');
});

test('the next program is the one that follows, and the one before is there to go back to', () => inZone('UTC', () => {
  const guide = [program('A', '18:00', '18:05'), program('B', '18:05', '18:10'), program('C', '18:10', '19:00'), program('D', '18:55', '20:00')], list = pastPrograms(guide, at('16:30'), at('19:30'));
  const around = (title) => { const { previous, next } = aroundRecording(recording(channel, list.find((past) => past.title === title)), list); return [previous?.title, next?.title]; };
  assert.deepEqual(['A', 'B', 'C', 'D'].map(around), [['', 'B'], ['A', 'C'], ['B', 'D'], ['C', undefined]]);
  // By the hour: what comes after the three that were seen, not the hour in the middle of them.
  const hours = pastPrograms([], at('12:00'), at('19:30')), { previous, next } = aroundRecording(recording(channel, hours[1]), hours);
  assert.deepEqual(shown([hours[1], previous, next]), ['20 14:00-17:00', '20 13:00-16:00', '20 17:00-20:00']);
  assert.deepEqual(aroundRecording(channel, hours), {});
}));

test('when it was on is said by the days of this device', () => {
  const item = recording(channel, { title: 'Evening film', start: at('20:15'), end: at('22:00') }), said = (now) => whenShown(item, now).replace(/\s/g, ' ');
  inZone('UTC', () => {
    assert.match(said(at('23:59')), /^Seven HD · Today, 8:15 PM$/); assert.match(said(at('00:01', 21)), /^Seven HD · Yesterday, 8:15 PM$/); assert.match(said(at('00:01', 22)), /^Seven HD · Sun, Dec 20, 8:15 PM$/);
    assert.equal(whenShown(channel), undefined); assert.equal(dayName(at('00:01', 22), at('23:59', 21)), 'Tomorrow');
  });
  inZone('Asia/Tokyo', () => assert.match(said(at('23:59')), /^Seven HD · Today, 5:15 AM$/));
  // The nights in which the clocks change are 23 and 25 hours long.
  inZone('America/New_York', () => { for (const day of ['2026-03-08', '2026-11-01']) assert.equal(dayName(Date.parse(`${day}T12:00:00-05:00`), Date.parse(`${day}T12:00:00-05:00`) + 24 * HOUR), 'Yesterday'); });
});
