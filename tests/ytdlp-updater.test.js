import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chooseRelease, compareVersions, createYtDlpUpdater, scriptsVersion, validVersion } from '../server/ytdlp-updater.js';

const now = Date.parse('2026-12-24T12:00:00Z'), HOUR = 3600000, hash = 'a'.repeat(64);
const file = (name, version, age = 48, extra = {}) => [{
  filename: `${name}-${version}-py3-none-any.whl`, url: `https://files.pythonhosted.org/packages/c8/b0/ab/${name}-${version}-py3-none-any.whl`,
  digests: { sha256: hash }, upload_time_iso_8601: new Date(now - age * HOUR).toISOString(), yanked: false, ...extra,
}];
const release = (version, age, extra) => file('yt_dlp', version, age, extra);
const needs = ['certifi>=2026.10.19; extra == "default"', 'yt-dlp-ejs==0.9.0; extra == "default"', 'yt-dlp-ejs==0.9.0; extra == "pin"'];
const image = '/opt/yt-dlp/bin/yt-dlp';
const playable = JSON.stringify({ info: { id: 'jNQXAC9IVRw' }, formats: [{ url: 'https://test.googlevideo.com/v?signed=secret', vcodec: 'avc1', acodec: 'mp4a', protocol: 'https' }] });
const bot = 'ERROR: [youtube] jNQXAC9IVRw: Sign in to confirm you’re not a bot. Use --cookies';

/** An updater with a stand-in for PyPI, pip and yt-dlp. `finds` says per version what a video leads to: true, false or a message. */
async function fixture(t, { releases = {}, state, folders = [], enabled = true, writable = true, imageVersion = '2026.08.19', finds = () => true, installs = () => true, starts = () => true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'ytdlp-updater-')), versions = join(directory, 'versions');
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const name of folders) await mkdir(join(versions, name), { recursive: true });
  if (state) await writeFile(join(directory, 'state.json'), typeof state === 'string' ? state : JSON.stringify(state));
  if (!writable) await writeFile(join(directory, 'closed'), '');
  const calls = [], logs = [], timers = [], control = { releases, finds, installs, starts, online: true, requires: needs, scripts: file('yt_dlp_ejs', '0.9.0') };
  const updater = createYtDlpUpdater({
    builtIn: image, enabled, directory: writable ? directory : join(directory, 'closed'), clock: () => now, random: () => 0.5, log: (line) => logs.push(line), pause: async () => {},
    schedule: (action, delay) => { timers.push({ action, delay }); },
    request: async (url) => {
      calls.push(['ask', url]);
      if (!control.online) throw new Error('offline');
      return { ok: true, json: async () => url.includes('/yt-dlp-ejs/') ? { urls: control.scripts } : url.endsWith('/yt-dlp/json') ? { releases: control.releases } : { info: { requires_dist: control.requires } } };
    },
    run: async (program, args, options) => {
      calls.push([program, args, options]);
      if (args[0] === 'install') {
        if (!control.installs()) throw Object.assign(new Error('pip failed'), { stderr: 'notice\nERROR: No space left https://user:secret@example.com/x on device\n' });
        await mkdir(args[args.indexOf('--target') + 1], { recursive: true });
        return { stdout: '' };
      }
      const version = program === image ? 'image' : options.env.PYTHONPATH.slice(versions.length + 1);
      if (!control.starts(version)) throw Object.assign(new Error('missing'), { code: 1 });
      if (args.includes('--version')) return { stdout: `${version === 'image' ? imageVersion : version}\n` };
      const found = control.finds(version);
      if (found !== true) throw Object.assign(new Error('no'), { stderr: found || 'ERROR: [youtube] jNQXAC9IVRw: Requested format is not available' });
      return { stdout: playable };
    },
  });
  t.after(() => updater.stop());
  return { updater, calls, logs, timers, control, directory, versions, saved: async () => JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')), kept: () => readdir(versions) };
}
const used = async (f) => { f.calls.length = 0; await f.updater.run('ignored', ['--print', 'x'], { timeout: 5 }); const [program, args, options] = f.calls.at(-1); return { program, args, options }; };

test('versions are checked strictly and compared by number', () => {
  for (const value of ['2026.12.12', '2026.1.5', '2026.01.05', '2026.1.5.1']) assert.ok(validVersion(value), value);
  for (const value of ['2026.12.12.dev0', '2026.12', '2026.12.12\n', '../2026.12.12', '--help', '2026.12.12; id', null, 2026]) assert.ok(!validVersion(value), String(value));
  assert.equal(compareVersions('2026.01.05', '2026.1.5'), 0);
  assert.ok(compareVersions('2026.10.1', '2026.9.30') > 0);
  assert.ok(compareVersions('2026.12.12.1', '2026.12.12') > 0);
});

test('only a newer finished release from PyPI with a checksum and a day of age is chosen', () => {
  const pick = (releases) => chooseRelease(releases, '2026.12.12', now);
  assert.equal(pick({ '2026.12.20': release('2026.12.20'), '2026.12.18': release('2026.12.18') }).requirement,
    `yt-dlp @ https://files.pythonhosted.org/packages/c8/b0/ab/yt_dlp-2026.12.20-py3-none-any.whl#sha256=${hash}`);
  assert.deepEqual(pick({ '2026.12.24': release('2026.12.24', 23) }), { version: null, waiting: '2026.12.24' });
  assert.equal(pick({ '2026.12.24': release('2026.12.24', 23), '2026.12.18': release('2026.12.18') }).version, '2026.12.18');
  for (const extra of [{ yanked: true }, { digests: {} }, { url: 'https://example.com/packages/ab/yt_dlp-2026.12.20-py3-none-any.whl' }, { url: undefined }, { upload_time_iso_8601: 'soon' }])
    assert.equal(pick({ '2026.12.20': release('2026.12.20', 48, extra) }).version, null, JSON.stringify(extra));
  for (const version of ['2026.12.12', '2026.11.1', '2026.12.20.dev0', '../../evil']) assert.deepEqual(pick({ [version]: release(version) }), { version: null, waiting: null });
  assert.equal(pick(undefined).version, null);
  assert.equal(scriptsVersion(needs), '0.9.0');
  assert.equal(scriptsVersion(['certifi']), null);
  for (const lines of [['yt-dlp-ejs>=0.9.0'], ['yt-dlp-ejs==0.9.0', 'yt-dlp-ejs==0.8.0']]) assert.throws(() => scriptsVersion(lines));
});

test('a tested update is used without a restart, in the Python of the image and so with its token plugin', async (t) => {
  const f = await fixture(t, { releases: { '2026.12.20': release('2026.12.20') } });
  await f.updater.start();
  assert.equal((await used(f)).program, image);
  assert.ok(f.timers[0].delay >= 60000 && f.timers[0].delay <= 3 * 60000);
  f.calls.length = 0;
  await f.timers[0].action();
  const [pip, args] = f.calls.find(([, list]) => list?.[0] === 'install');
  assert.equal(pip, '/opt/yt-dlp/bin/pip');
  assert.ok(args.includes('--no-deps') && args.includes('--no-cache-dir') && args[args.indexOf('--only-binary') + 1] === ':all:');
  assert.deepEqual(args.slice(-2), [`yt-dlp @ https://files.pythonhosted.org/packages/c8/b0/ab/yt_dlp-2026.12.20-py3-none-any.whl#sha256=${hash}`, `yt-dlp-ejs @ https://files.pythonhosted.org/packages/c8/b0/ab/yt_dlp_ejs-0.9.0-py3-none-any.whl#sha256=${hash}`]);
  const { program, args: given, options } = await used(f);
  assert.equal(program, '/opt/yt-dlp/bin/python');
  assert.deepEqual(given, ['-m', 'yt_dlp', '--print', 'x']);
  assert.equal(options.env.PYTHONPATH, join(f.versions, '2026.12.20'));
  assert.equal(options.env.PATH, process.env.PATH);
  assert.equal(options.timeout, 5);
  assert.deepEqual(await f.saved(), { active: '2026.12.20', rejected: [] });
  assert.deepEqual(f.updater.status(), { version: '2026.12.20', source: 'updated', autoUpdate: true, lastCheck: { at: '2026-12-24T12:00:00.000Z', result: 'updated', version: '2026.12.20' } });
  assert.ok(f.timers[1].delay >= 24 * HOUR);
  assert.match(f.logs.at(-1), /updated from 2026\.08\.19 to 2026\.12\.20/);
  // The version before stays while a video may still be using it, and goes with the next check.
  f.control.releases['2026.12.22'] = release('2026.12.22');
  await f.updater.check();
  assert.deepEqual((await f.kept()).sort(), ['2026.12.20', '2026.12.22']);
  assert.equal((await f.updater.check()).result, 'current');
  assert.deepEqual(await f.kept(), ['2026.12.22']);
});

test('a release younger than a day waits, and so does one whose scripts are', async (t) => {
  const f = await fixture(t, { releases: { '2026.12.24': release('2026.12.24', 5) } });
  await f.updater.start();
  assert.deepEqual(await f.updater.check(), { at: '2026-12-24T12:00:00.000Z', result: 'too-new', version: '2026.12.24' });
  f.control.releases = { '2026.12.20': release('2026.12.20') };
  f.control.scripts = file('yt_dlp_ejs', '0.9.0', 5);
  assert.equal((await f.updater.check()).result, 'too-new');
  f.control.scripts = file('yt_dlp_ejs', '0.9.0', 48, { digests: {} });
  assert.equal((await f.updater.check()).result, 'check-failed');
  assert.ok(!f.calls.some(([, list]) => list?.[0] === 'install'));
});

test('a version that finds no video while the one in use does is left out, after a second chance', async (t) => {
  const f = await fixture(t, { releases: { '2026.12.20': release('2026.12.20') }, finds: (version) => version === 'image' });
  await f.updater.start();
  assert.equal((await f.updater.check()).result, 'rejected');
  assert.equal((await used(f)).program, image);
  assert.deepEqual(await f.saved(), { active: null, rejected: ['2026.12.20'] });
  assert.deepEqual(await f.kept(), []);
  f.calls.length = 0;
  assert.equal((await f.updater.check()).result, 'rejected');
  assert.ok(!f.calls.some(([, list]) => list?.[0] === 'install'), 'not fetched again');
  f.control.releases['2026.12.22'] = release('2026.12.22'); f.control.finds = () => true;
  assert.equal((await f.updater.check()).result, 'updated');
  assert.deepEqual(await f.saved(), { active: '2026.12.22', rejected: [] });
  // One hiccup is not held against a version.
  let tries = 0;
  const g = await fixture(t, { releases: { '2026.12.20': release('2026.12.20') }, finds: (version) => version === 'image' || ++tries > 1 });
  await g.updater.start();
  assert.equal((await g.updater.check()).result, 'updated');
});

test('YouTube refusing this server says nothing about a version: it is tried again later', async (t) => {
  const f = await fixture(t, { releases: { '2026.12.20': release('2026.12.20') }, finds: (version) => version === 'image' || bot });
  await f.updater.start();
  await f.timers[0].action();
  assert.equal(f.updater.status().lastCheck.result, 'untested');
  assert.deepEqual(await f.kept(), []);
  assert.equal(f.timers[1].delay, 3 * HOUR);
  await f.timers[1].action();
  assert.equal(f.timers[2].delay, 6 * HOUR, 'and less often the longer it goes on');
  // A refusal that passes within seconds does not even delay it.
  let tries = 0;
  f.control.finds = () => ++tries > 2 || bot;
  await f.timers[2].action();
  assert.equal(f.updater.status().lastCheck.result, 'updated');
  // Neither version finds anything: that is not the new one's fault either.
  const g = await fixture(t, { releases: { '2026.12.20': release('2026.12.20') }, finds: () => false });
  await g.updater.start();
  assert.equal((await g.updater.check()).result, 'untested');
});

test('a failed question or download keeps the version in use and gives nothing away', async (t) => {
  const f = await fixture(t, { releases: { '2026.12.20': release('2026.12.20') }, installs: () => false });
  await f.updater.start();
  assert.equal((await f.updater.check()).result, 'install-failed');
  assert.match(f.logs.at(-1), /could not be installed, keeping 2026\.08\.19 \(No space left on device\)/);
  f.control.online = false;
  assert.equal((await f.updater.check()).result, 'check-failed');
  assert.equal((await used(f)).program, image);
  assert.ok(!f.logs.some((line) => /secret/.test(line)));
});

test('a restart goes on with the saved version unless the image is newer or its files are gone', async (t) => {
  const saved = { state: { active: '2026.12.20', rejected: ['2026.12.22', 7] }, folders: ['2026.12.20'] };
  const f = await fixture(t, saved);
  await f.updater.start();
  assert.equal((await used(f)).options.env.PYTHONPATH, join(f.versions, '2026.12.20'));
  const newer = await fixture(t, { ...saved, imageVersion: '2026.12.24' });
  await newer.updater.start();
  assert.equal((await used(newer)).program, image);
  const gone = await fixture(t, { ...saved, starts: (version) => version === 'image' });
  await gone.updater.start();
  assert.equal((await used(gone)).program, image);
  const damaged = await fixture(t, { state: '{', folders: [] });
  await damaged.updater.start();
  assert.equal(damaged.updater.status().version, '2026.08.19');
});

test('a version that stops starting is given up during a request, a video that cannot be found is not', async (t) => {
  const f = await fixture(t, { state: { active: '2026.12.20', rejected: [] }, folders: ['2026.12.20'] });
  await f.updater.start();
  f.control.finds = () => false;
  await assert.rejects(f.updater.run('', ['--print', 'x']), /no/);
  assert.equal(f.updater.status().source, 'updated');
  f.control.finds = () => true; f.control.starts = (version) => version === 'image';
  assert.deepEqual(await f.updater.run('', ['--print', 'x']), { stdout: playable });
  assert.equal(f.updater.status().source, 'image');
});

test('switched off, or without a place to write, the version of the image is used and nothing is asked', async (t) => {
  for (const options of [{ enabled: false }, { writable: false }]) {
    const f = await fixture(t, { ...options, releases: { '2026.12.20': release('2026.12.20') } });
    await f.updater.start();
    assert.equal(f.timers.length, 0);
    assert.ok(!f.calls.some(([what]) => what === 'ask'));
    assert.equal(f.updater.status().autoUpdate, false);
    assert.equal((await used(f)).program, image);
    assert.match(f.logs.at(-1), /automatic updates are off/);
  }
});
