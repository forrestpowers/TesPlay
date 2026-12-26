import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { addressClass, readBytes, requestRemote } from "./media.js";
import { cameraInput, describeProbe } from "./transcoder.js";

// Security cameras at home. Their streams (RTSP, as cameras and their rebroadcasters such as Scrypted, go2rtc or
// Frigate give them) and their still pictures are in reach of the transcoder only, which stands in the same network.
// An address may hold a login, so it is kept out of every message and log.

const fault = (message, status = 400) => Object.assign(new Error(message), { status });
const hostOf = (url) => url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
/** This machine itself, and the addresses clouds keep their secrets at. */
const offLimits = (host) => !host || host === "localhost" || host.endsWith(".localhost") || host === "metadata.google.internal" || !!isIP(host) && addressClass(host) === "blocked";

/** The address of a camera's stream, as FFmpeg gets it. */
export function cameraStream(input) {
  let url;
  try { url = new URL(String(input).trim()); } catch { throw fault("Enter the camera's rebroadcast address, such as rtsp://192.168.1.20:8554/driveway."); }
  if (!["rtsp:", "rtsps:"].includes(url.protocol)) throw fault("A camera's address begins with rtsp:// or rtsps://.");
  if (offLimits(hostOf(url))) throw fault("Use the camera's address in your home network, such as 192.168.1.20, not localhost.");
  // UniFi adds this to its addresses. It asks for an encryption FFmpeg does not know, and works without.
  if (/^\?enableSrtp$/i.test(url.search)) url.search = "";
  url.hash = "";
  return url;
}
/** The address of a camera's still picture. A login in it is taken out, to be sent apart. */
export function cameraStill(input) {
  let url;
  try { url = new URL(String(input).trim()); } catch { throw fault("Enter the screenshot's full address, beginning with http:// or https://."); }
  if (!["http:", "https:"].includes(url.protocol)) throw fault("A screenshot's address begins with http:// or https://.");
  if (offLimits(hostOf(url))) throw fault("Use the screenshot's address in your home network, such as 192.168.1.20, not localhost.");
  const login = url.username || url.password ? `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}` : null;
  url.username = url.password = url.hash = "";
  return { url, headers: login ? { Authorization: `Basic ${Buffer.from(login).toString("base64")}` } : {} };
}

/** FFmpeg finds the camera by itself, so where its name leads is looked at first. */
export async function assertCameraHost(url, find = lookup) {
  const host = hostOf(url);
  if (isIP(host)) return;
  const found = await find(host, { all: true }).catch(() => []);
  if (!found.length) throw fault("The camera's name could not be found from the transcoder. Use its IP address instead.", 502);
  if (found.some(({ address }) => addressClass(address) === "blocked")) throw fault("That network destination is not allowed.");
}

/** The address a camera's stream is opened at, or why it is not. */
export async function openableCamera(input) {
  const url = cameraStream(input);
  await assertCameraHost(url);
  return url;
}

/** What FFmpeg says about a camera, in plain words. */
export function cameraTrouble(stderr) {
  const said = String(stderr || "");
  if (/\b40[13]\b|unauthorized|forbidden/i.test(said)) return "The camera refuses the login. Check the user name and password in its address.";
  if (/\b404\b|not found/i.test(said)) return "The camera answers, but does not know this address. Check the part after the host.";
  if (/refused|no route|unreachable|timed out|input\/output error/i.test(said)) return "The camera does not answer. Check its address, and that the transcoder is in the same network.";
  return "The camera's stream could not be read.";
}
/** The same for the log, without the address. */
export const withoutAddress = (text) => String(text || "").replace(/\b(?:rtsps?|https?|tcp|tls):\/\/[^\s'"]+/gi, "(address)").trim().slice(0, 300);

/** Reads what a camera sends: its codecs, size and frame rate. */
export function createCameraProbe({ ffprobe = "ffprobe", run = execFile } = {}) {
  return (url, signal) => new Promise((resolve, reject) =>
    run(ffprobe, ["-v", "error", ...cameraInput(url),
      "-show_entries", "stream=codec_type,codec_name,width,height,refs,avg_frame_rate,r_frame_rate,pix_fmt,field_order", "-of", "json"],
    { timeout: 20000, maxBuffer: 256 * 1024, windowsHide: true, signal }, (error, stdout, stderr) => {
      if (error?.code === "ENOENT") return reject(fault("FFmpeg is not installed on the transcoder.", 503));
      let seen = null;
      if (!error) try {
        const report = JSON.parse(stdout), { width, refs } = report.streams.find((stream) => stream.codec_type === "video") || {};
        seen = describeProbe(report);
        if (seen.video) Object.assign(seen.video, { width: Number(width) || null, refs: Number(refs) || 1 });
      } catch { /* Told below. */ }
      if (seen?.video) return resolve(seen);
      reject(fault(cameraTrouble(error?.killed ? "timed out" : stderr), 502));
    }));
}
// H.264 levels: the largest picture and the room for decoded ones, in blocks of 16 x 16.
const LEVELS = [["3", 1620, 8100], ["3.1", 3600, 18000], ["4", 8192, 32768], ["5", 22080, 110400], ["5.1", 36864, 184320]];
/**
 * The lowest level a picture of this size fits in, or null. Cameras often claim one for 4K whatever they send, and do
 * not say that their pictures come in order. The device's decoder then holds back as many as that level has room for:
 * 16 at 720p, which is 1.6 seconds at ten a second, and every one of them is shown too late or not at all.
 */
export function fittingLevel({ width, height, refs = 1 }) {
  const blocks = Math.ceil(width / 16) * Math.ceil(height / 16);
  return blocks ? LEVELS.find(([, size, room]) => blocks <= size && Math.floor(room / blocks) >= refs)?.[0] ?? null : null;
}

/**
 * How a camera is shown at a height, or as it is (null). H.264 passes through where it is no larger than asked.
 * Everything else is converted, H.265 above all, which browsers do not play: to 1080p where no height is asked for.
 */
export function planCamera(probe, height, { passthrough = true } = {}) {
  const video = probe.video, fps = video.fps >= 5 && video.fps <= 30 ? video.fps : 30;
  const plays = video.codec === "h264" && video.eightBit && video.progressive;
  const fits = !height || !!video.height && video.height <= height && !(video.fps > 31);
  const copyVideo = passthrough && plays && fits, level = copyVideo ? fittingLevel(video) : null;
  return { copyVideo, height: height || 1080, fps, ...(level ? { level } : {}) };
}

const MAX_STILL_BYTES = 16 * 1024 * 1024;
// As wide as a card gets on a large screen. A camera's own picture is often a megabyte or more.
const SMALL_JPEG = ["-frames:v", "1", "-vf", "scale=w=min(iw\\,800):h=-2", "-q:v", "6", "-f", "mjpeg", "pipe:1"];
const QUIET = ["-nostdin", "-hide_banner", "-loglevel", "error"];
export const stillArguments = () => [...QUIET, "-protocol_whitelist", "pipe", "-format_whitelist", "jpeg_pipe,png_pipe,webp_pipe", "-i", "pipe:0", ...SMALL_JPEG];
/** The first full picture of a camera's stream. */
export const frameArguments = (stream) => [...QUIET, "-skip_frame", "nokey", ...cameraInput(stream), "-an", ...SMALL_JPEG];
/** So many streams are opened at a time for a picture: a page asks for all its cameras at once. */
const FRAMES_AT_ONCE = 3;

/** A camera's still picture, made small: from the address it has for that, or else out of its stream. */
export function createCameraStill({ ffmpeg = "ffmpeg", run = execFile, request = requestRemote, openable = openableCamera } = {}) {
  let taking = 0;
  const waiting = [];
  const picture = (given, input, timeout, signal, trouble) => new Promise((resolve, reject) => {
    const child = run(ffmpeg, given, { encoding: "buffer", timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true, signal }, (error, stdout, stderr) =>
      stdout?.length && !error ? resolve(stdout) : reject(fault(trouble(error, stderr), 502)));
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
  return async ({ url: address, stream }, signal) => {
    if (!address) {
      if (taking >= FRAMES_AT_ONCE) await new Promise((next) => waiting.push(next));
      else taking++;
      try {
        signal?.throwIfAborted();
        return await picture(frameArguments((await openable(stream)).toString()), undefined, 15000, signal, (error, stderr) => cameraTrouble(error?.killed ? "timed out" : stderr));
      } finally { const next = waiting.shift(); if (next) next(); else taking--; }
    }
    const { url, headers } = cameraStill(address);
    // At home a certificate is usually the device's own.
    const response = await request(url, { headers, allowedPrivateHosts: [hostOf(url)], ownCertificate: true, timeout: 10000, signal });
    if (response.statusCode !== 200) {
      response.resume();
      throw fault([401, 403].includes(response.statusCode) ? "The screenshot's address refuses the login." : `The screenshot's address returned HTTP ${response.statusCode}.`, 502);
    }
    return picture(stillArguments(), await readBytes(response, MAX_STILL_BYTES), 10000, signal, () => "The screenshot's address does not give a picture.");
  };
}
