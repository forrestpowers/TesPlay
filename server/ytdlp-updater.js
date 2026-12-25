import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { createYouTubeResolver } from './youtube.js';

// Keeps yt-dlp current in the YouTube container. YouTube changes its pages every few weeks, and a yt-dlp from
// before such a change finds no streams any more. Once a day the newest release is fetched from PyPI into a folder
// of its own and tried on a real video. Only then is it used, and the version of the image stays as the way back.
//
// Fetched are yt-dlp and its scripts for YouTube's player, two packages of plain Python. Everything else, the
// proof-of-origin plugin included, stays the image's: a new version runs in the image's own Python, which looks in
// its folder first. Nothing in the folder is a program itself, so the container's temporary folder will do. That one
// is empty after a restart, and the update is then fetched again (3 MB); YT_DLP_UPDATE_DIR on a volume keeps it.

const execute = promisify(execFile);
const HOUR = 60 * 60 * 1000, DAY = 24 * HOUR;
const wait = (ms) => new Promise((done) => setTimeout(done, ms).unref?.());
const TRIED_ON = 'jNQXAC9IVRw'; // the first video on YouTube

export const validVersion = (value) => typeof value === 'string' && /^20\d{2}\.\d{1,2}\.\d{1,2}(?:\.\d{1,6})?$/.test(value);
export function compareVersions(a, b) {
  const left = String(a || '0').split('.').map(Number), right = String(b || '0').split('.').map(Number);
  for (let i = 0; i < 4; i++) if ((left[i] || 0) !== (right[i] || 0)) return (left[i] || 0) - (right[i] || 0);
  return 0;
}

/** The address of a package file that PyPI lists with a checksum, and whether it has been out for a day. */
function packageFile(name, version, files, now) {
  const file = (Array.isArray(files) ? files : []).find((entry) => entry?.filename === `${name.replaceAll('-', '_')}-${version}-py3-none-any.whl` && !entry.yanked);
  let address;
  try { address = new URL(file.url); } catch { return null; }
  if (address.origin !== 'https://files.pythonhosted.org' || !/^\/packages\/[a-f0-9/]+\/[\w.-]+\.whl$/.test(address.pathname) || !address.pathname.endsWith(`/${file.filename}`)) return null;
  if (!/^[a-f0-9]{64}$/.test(file.digests?.sha256 || '')) return null;
  // pip compares what it fetched with the checksum in the address.
  return { requirement: `${name} @ ${address.origin}${address.pathname}#sha256=${file.digests.sha256}`, settled: now - Date.parse(file.upload_time_iso_8601) >= DAY };
}

/** The newest release above `current` that has been out for a day: a broken one is usually withdrawn within hours. */
export function chooseRelease(releases, current, now) {
  let waiting = null;
  for (const version of Object.keys(releases || {}).filter(validVersion).sort((a, b) => compareVersions(b, a))) {
    if (compareVersions(version, current) <= 0) break;
    const file = packageFile('yt-dlp', version, releases[version], now);
    if (!file) continue;
    if (file.settled) return { version, requirement: file.requirement, waiting };
    waiting ||= version;
  }
  return { version: null, waiting };
}

/** The one version of the player scripts that a release of yt-dlp asks for. */
export function scriptsVersion(requirements) {
  const lines = (Array.isArray(requirements) ? requirements : []).filter((line) => /^yt[-_.]dlp[-_.]ejs(?![\w.-])/i.test(line));
  if (!lines.length) return null;
  const versions = new Set(lines.map((line) => /^yt-dlp-ejs==(\d+(?:\.\d+){1,3})(?:\s*;.*)?$/.exec(line)?.[1]));
  if (versions.size !== 1 || versions.has(undefined)) throw new Error('unclear requirement');
  return [...versions][0];
}

const reason = (error) => {
  const line = String(error?.stderr || '').split('\n').find((text) => text.startsWith('ERROR:'));
  return line ? ` (${line.slice(6).replace(/\S*:\/\/\S*/g, '').replace(/\s+/g, ' ').trim().slice(0, 160)})` : '';
};

export function createYtDlpUpdater({
  builtIn = process.env.YT_DLP_PATH || 'yt-dlp', directory = process.env.YT_DLP_UPDATE_DIR || join(tmpdir(), 'yt-dlp'),
  enabled = process.env.YT_DLP_AUTO_UPDATE !== 'false',
  run = execute, request = fetch, clock = Date.now, random = Math.random, schedule = setTimeout, pause = wait, log = console.log,
} = {}) {
  const versions = join(directory, 'versions'), stateFile = join(directory, 'state.json'), tools = dirname(builtIn);
  const closing = new AbortController();
  let state = { active: null, rejected: [] }; // active: null is the image's own version
  let builtInVersion = null, ready = false, lastCheck = null, checking = null, timer = null, failures = 0;
  const say = (message) => log(`yt-dlp: ${message}`);
  const current = () => state.active || builtInVersion;
  const folder = (version) => join(versions, version);

  const runVersion = (version, args, options = {}) => version
    ? run(join(tools, 'python'), ['-m', 'yt_dlp', ...args], { ...options, env: { ...process.env, ...options.env, PYTHONPATH: folder(version) } })
    : run(builtIn, args, options);
  async function versionOf(version) {
    try {
      const { stdout } = await runVersion(version, ['--ignore-config', '--version'], { timeout: 30000, windowsHide: true, signal: closing.signal });
      const found = String(stdout).trim();
      return validVersion(found) ? found : null;
    } catch { return null; }
  }
  const starts = async (version) => { const found = await versionOf(version); return !!found && compareVersions(found, version) === 0; };
  /**
   * Whether a version finds the streams of a video: 'yes', 'no', or 'refused' when YouTube takes this server for a
   * bot. That happens now and then to any version at a data centre address and says nothing about the version.
   */
  async function findsVideo(version) {
    let said = '';
    const resolve = createYouTubeResolver({ enabled: true, resolverUrl: '', run: async (_file, args, options) => {
      try { return await runVersion(version, args, options); } catch (error) { said = String(error?.stderr || ''); throw error; }
    } });
    for (let left = 3; ; left--) {
      try { await resolve(TRIED_ON, closing.signal); return 'yes'; }
      catch { if (!/not a bot|HTTP Error 429/i.test(said)) return 'no'; }
      if (left === 1 || closing.signal.aborted) return 'refused';
      said = '';
      await pause(5000);
    }
  }
  const tryOut = async (version) => await starts(version) ? findsVideo(version) : 'no';

  async function save(next) {
    await writeFile(`${stateFile}.tmp`, JSON.stringify(next));
    await rename(`${stateFile}.tmp`, stateFile);
    state = next;
  }
  /** Removes everything but the version in use. Runs before an update, so a video that is just being prepared keeps its version. */
  async function tidy() {
    try { for (const name of await readdir(versions)) if (name !== state.active) await rm(join(versions, name), { recursive: true, force: true }); }
    catch { say('old versions could not be removed'); }
  }
  async function ask(path) {
    const response = await request(`https://pypi.org/pypi/${path}/json`, { signal: AbortSignal.any([closing.signal, AbortSignal.timeout(30000)]) });
    if (!response.ok) throw new Error('unavailable');
    return response.json();
  }
  async function install(version, requirements) {
    await rm(folder(version), { recursive: true, force: true });
    await run(join(tools, 'pip'), ['install', '--no-deps', '--no-compile', '--only-binary', ':all:', '--no-cache-dir', '--no-input', '--disable-pip-version-check', '--quiet', '--target', folder(version), ...requirements],
      { timeout: 5 * 60 * 1000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, signal: closing.signal });
  }
  async function update() {
    await tidy();
    let release;
    try { release = chooseRelease((await ask('yt-dlp')).releases, current(), clock()); }
    catch { say('could not ask for the latest version, trying again later'); return { result: 'check-failed' }; }
    const { version } = release, before = current() || 'the version of the image';
    if (!version) return release.waiting ? { result: 'too-new', version: release.waiting } : { result: 'current' };
    if (state.rejected.includes(version)) return { result: 'rejected', version };
    const requirements = [release.requirement];
    try {
      const scripts = scriptsVersion((await ask(`yt-dlp/${version}`)).info?.requires_dist);
      const file = scripts && packageFile('yt-dlp-ejs', scripts, (await ask(`yt-dlp-ejs/${scripts}`)).urls, clock());
      if (scripts && !file) throw new Error('no safe file');
      if (file && !file.settled) return { result: 'too-new', version };
      if (file) requirements.push(file.requirement);
    } catch { say(`the parts of ${version} could not be checked, keeping ${before}`); return { result: 'check-failed', version }; }
    try { await install(version, requirements); }
    catch (error) { say(`${version} could not be installed, keeping ${before}${reason(error)}`); return { result: 'install-failed', version }; }
    let found = await tryOut(version);
    // Is it the version or the moment? When the one in use finds the video, the new one gets a second chance and is then left out.
    if (found === 'no') found = await findsVideo(state.active) === 'yes' ? await tryOut(version) : 'refused';
    if (found === 'refused' || closing.signal.aborted) { say(`${version} could not be tested because YouTube does not answer this server, keeping ${before} and trying again later`); return { result: 'untested', version }; }
    if (found === 'no') {
      await save({ ...state, rejected: [...state.rejected, version].slice(-20) });
      say(`${version} failed its test, keeping ${before}`);
      return { result: 'rejected', version };
    }
    await save({ active: version, rejected: state.rejected.filter((item) => compareVersions(item, version) > 0) });
    say(`updated from ${before} to ${version}`);
    return { result: 'updated', version };
  }
  function check() {
    checking ||= (async () => {
      let outcome;
      try { outcome = await update(); }
      catch { say('the update could not be saved, trying again later'); outcome = { result: 'check-failed' }; }
      if (outcome.version && outcome.version !== state.active) await rm(folder(outcome.version), { recursive: true, force: true }).catch(() => {});
      lastCheck = { at: new Date(clock()).toISOString(), ...outcome };
      return lastCheck;
    })().finally(() => { checking = null; });
    return checking;
  }
  function plan(delay) {
    if (closing.signal.aborted) return;
    timer = schedule(async () => {
      const { result } = await check();
      failures = ['check-failed', 'install-failed', 'untested'].includes(result) ? failures + 1 : 0;
      plan(failures ? Math.min(failures * 3, 24) * HOUR : DAY + random() * HOUR);
    }, delay);
    timer?.unref?.();
  }

  return {
    check,
    async start() {
      builtInVersion = await versionOf(null);
      if (!enabled) { say(`automatic updates are off, using ${builtInVersion || 'the version of the image'}`); return; }
      try {
        await mkdir(versions, { recursive: true });
        await writeFile(`${stateFile}.tmp`, '');
        await rm(`${stateFile}.tmp`);
      } catch { say('automatic updates are off because their folder cannot be written to'); return; }
      try {
        const saved = JSON.parse(await readFile(stateFile, 'utf8'));
        state = { active: validVersion(saved.active) ? saved.active : null, rejected: Array.isArray(saved.rejected) ? saved.rejected.filter(validVersion) : [] };
      } catch {} // nothing saved yet
      // An image built with a newer version, or a folder that lost its files, ends the use of a saved one.
      if (state.active && (compareVersions(state.active, builtInVersion) <= 0 || !await starts(state.active))) state = { ...state, active: null };
      say(`using ${current() || 'the version of the image'}`);
      ready = true;
      plan(HOUR / 60 + random() * HOUR / 30);
    },
    /** Runs the version in use; the resolver's own idea of the program is not needed. */
    async run(_file, args, options) {
      const version = state.active;
      try { return await runVersion(version, args, options); }
      catch (error) {
        // Most failures are about the video. Only a version that no longer starts at all is given up.
        if (!version || options?.signal?.aborted || await starts(version)) throw error;
        if (state.active === version) { state = { ...state, active: null }; say(`${version} no longer starts, using ${builtInVersion || 'the version of the image'}`); }
        return runVersion(state.active, args, options);
      }
    },
    status: () => ({ version: current(), source: state.active ? 'updated' : 'image', autoUpdate: ready, lastCheck }),
    stop() { clearTimeout(timer); closing.abort(); },
  };
}
