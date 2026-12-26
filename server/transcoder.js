import { spawn, execFile } from "node:child_process";
import { httpError } from "./security.js";

// Car mode: a live IPTV channel is converted to a lighter stream for screens
// that struggle with 1080p or 60 fps video, such as a car browser on LTE.
// Video becomes H.264 at up to 720p and 30 fps, audio becomes stereo AAC, in
// one continuous MPEG-TS stream. FFmpeg reads and writes pipes only: the
// service opens and validates the provider connection itself, so FFmpeg never
// resolves names or opens sockets, and nothing is written to disk.

export const DEFAULT_PROFILE = Object.freeze({ height: 720, fps: 30, videoKbps: 3000, audioKbps: 128 });
/** Output heights a request may ask for; the player offers 720p and 480p. */
export const CAR_MODE_HEIGHTS = Object.freeze([360, 480, 540, 720, 1080]);

/**
 * The profile for one request. A requested height scales the configured
 * bitrate with the picture area (720p at 3000 kbps gives 480p about 1330 kbps);
 * an unknown or missing height keeps the configured profile.
 */
export function profileForHeight(base = DEFAULT_PROFILE, height) {
  const requested = Number(height);
  if (!CAR_MODE_HEIGHTS.includes(requested) || requested === base.height) return base;
  const scale = (requested / base.height) ** 2;
  return { ...base, height: requested, videoKbps: Math.min(20000, Math.max(300, Math.round(base.videoKbps * scale))) };
}

const input = ["-nostdin", "-hide_banner", "-loglevel", "error",
  "-protocol_whitelist", "pipe", "-f", "mpegts",
  "-analyzeduration", "3000000", "-probesize", "3000000"];
/**
 * Movies and episodes are files that FFmpeg must seek in, so it reads them by
 * byte range from the service's loopback relay, which validates every
 * provider request. Only ordinary video containers are accepted, so a "movie"
 * that is really a playlist cannot make FFmpeg fetch other addresses.
 */
export const FILE_FORMATS = "mov,matroska,webm,mpegts,avi,flv,mpeg";
function fileInput(source, { keyframeStart = false } = {}) {
  // A copied picture can only begin on a keyframe, so the sound starts there too
  // instead of at the exact second.
  // The copied start is a keyframe's own time (see keyframeProbeArguments), kept to the millisecond.
  // Part of a film (see film-excerpt.js) begins at that part, so the place is given in the film's own times.
  const at = (seconds) => source.origin === undefined ? ["-ss", String(seconds)] : ["-seek_timestamp", "1", "-ss", String(+(Number(seconds) + source.origin).toFixed(3))];
  const start = Number(source.start) > 0 ? (keyframeStart ? ["-noaccurate_seek", ...at((Number(source.start) + 0.001).toFixed(3))] : at(Math.floor(Number(source.start)))) : [];
  return ["-protocol_whitelist", "http,tcp", "-format_whitelist", FILE_FORMATS, ...start, "-i", source.url];
}

/** A security camera (see camera-input.js): FFmpeg opens that itself, over TCP, as lost packets would spoil the picture. */
export const cameraInput = (url) => ["-protocol_whitelist", "rtsp,rtsps,tcp,tls,crypto", "-rtsp_transport", "tcp", "-timeout", "15000000",
  "-allowed_media_types", "video+audio", "-analyzeduration", "3000000", "-probesize", "3000000", "-i", url];

/**
 * Rebroadcasters such as Scrypted send a camera's last seconds at once, and its picture then arrives long before its
 * sound is converted. Written first, it had the sound begin before time zero, which MPEG-TS turns into a day from now:
 * players lose their clock over that. So everything begins at one second, and the picture waits for the sound. Not
 * forever, as some cameras announce sound and send none.
 */
const CAMERA_CLOCK = ["-output_ts_offset", "1", "-max_interleave_delta", "5000000"];

function videoRate(profile) {
  const kbps = Math.round(profile.videoKbps);
  return [
    "-b:v", `${kbps}k`, "-maxrate", `${Math.round(kbps * 1.2)}k`, "-bufsize", `${kbps * 2}k`,
    // A keyframe about every two seconds lets the player join and recover quickly.
    "-g", String((profile.fps || 30) * 2),
  ];
}
/** With `skip` the first seconds of the stream are read and left out: a recording can be asked for by the minute only. */
function audioAndContainer(profile, skip = 0) {
  return [
    // IPTV audio often has small timestamp gaps or jumps; resample against the
    // timestamps so the player gets continuous sound instead of clicks.
    "-af", "aresample=async=1000",
    "-c:a", "aac", "-b:a", `${Math.round(profile.audioKbps)}k`, "-ac", "2", "-ar", "48000",
    "-muxdelay", "0", "-muxpreload", "0", ...(skip > 0 ? ["-ss", String(skip)] : []), "-f", "mpegts", "pipe:1",
  ];
}
const output = (profile, skip, camera) => [...videoRate(profile), ...(camera ? CAMERA_CLOCK : []), ...audioAndContainer(profile, skip)];

/**
 * HDR (10-bit PQ or HLG) to ordinary 8-bit colour. Without this an HDR film
 * converted to 8 bits looks grey and flat. On the processor, after the picture
 * has been made smaller: linear light, BT.709 primaries, a Mobius curve (which
 * keeps ordinary scenes as bright as they were and only rolls off highlights;
 * Hable came out a fifth darker, hard to see in a car by day), then BT.709
 * video levels.
 */
export const SOFTWARE_TONEMAP = "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=mobius:desat=0,zscale=t=bt709:m=bt709:r=tv";
/** The ways to convert an HDR title, best first; the last (null) is no colour conversion, as before. */
export function tonemapChoices(encoder, hdr) {
  if (!["pq", "hlg"].includes(hdr)) return [null];
  if (encoder === "software") return ["software", null];
  // The GPU's own tone mapping handles HDR10 (PQ) only; HLG goes through the processor.
  return [...(hdr === "pq" ? ["vaapi"] : []), "software", null];
}

/**
 * In a film's file the picture's header stands apart. Passed through, FFmpeg puts it right before the first
 * picture, behind what else belongs to that: timing information, in many films, which refers to the header.
 * Browsers then refuse the picture. So the header comes first, also before the mark that a picture begins,
 * of which there must be one only; the output gets a new one in front.
 */
const HEADER_FIRST = "h264_mp4toannexb,filter_units=remove_types=9,dump_extra=freq=keyframe";
/** The same with a clock rate in the header, whose place camera-order.js uses. */
const CAMERA_HEADER = HEADER_FIRST.replace(",", ",h264_metadata=tick_rate=60,");

/**
 * FFmpeg arguments for one conversion.
 * encoder: "vaapi" (Intel/AMD GPU), "vaapi-lp" (low-power GPU encoder, which
 * some Intel chips such as the N97 offer exclusively) or "software" (libx264).
 */
export function transcodeArguments({ encoder = "software", device = "/dev/dri/renderD128", profile = DEFAULT_PROFILE, source = null, camera = null, copyVideo = false, tonemap = null, skip = 0 } = {}) {
  const map = ["-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn", "-map_metadata", "-1"];
  const quiet = ["-nostdin", "-hide_banner", "-loglevel", "error"];
  if (camera && copyVideo)
    return [...quiet, ...cameraInput(camera), ...map, "-c:v", "copy", "-bsf:v", CAMERA_HEADER, ...CAMERA_CLOCK, ...audioAndContainer(profile)];
  // A picture that is already light enough (H.264, small, 30 fps or less) is passed
  // through untouched: no GPU work and no loss. Only the sound is converted.
  if (copyVideo)
    return [...(source ? [...quiet, ...fileInput(source, { keyframeStart: true })] : [...input, "-i", "pipe:0"]), ...map,
      "-c:v", "copy", ...(source ? ["-bsf:v", HEADER_FIRST] : []), ...audioAndContainer(profile)];
  // Never upscale: a source already at or below the target height keeps its size.
  const height = `min(ih\\,${profile.height})`;
  // Live channels are capped at 30 fps; files keep their own rate unless it is higher.
  const fps = profile.fps ? `fps=${profile.fps},` : "";
  const reading = camera ? cameraInput(camera) : source ? fileInput(source) : [...input.slice(4), "-i", "pipe:0"];
  if (encoder === "vaapi" || encoder === "vaapi-lp") {
    // Frames the GPU could not decode arrive in memory; upload those too.
    // Films are progressive; live TV may be interlaced. 10-bit HEVC becomes 8-bit here.
    let filters = `format=nv12|vaapi,hwupload,${source || camera ? "" : "deinterlace_vaapi=auto=1,"}${fps}scale_vaapi=w=-2:h=${height}:format=nv12`;
    // HDR: shrink the 10-bit picture on the GPU first, then convert its colours,
    // on the GPU where the driver can, otherwise on the processor.
    if (tonemap === "vaapi")
      filters = `format=p010le|vaapi,hwupload,${fps}scale_vaapi=w=-2:h=${height},tonemap_vaapi=format=nv12:t=bt709:m=bt709:p=bt709`;
    if (tonemap === "software")
      filters = `format=p010le|vaapi,hwupload,scale_vaapi=w=-2:h=${height},hwdownload,format=p010le,${fps}${SOFTWARE_TONEMAP},format=nv12,hwupload`;
    return [
      ...quiet,
      "-init_hw_device", `vaapi=gpu:${device}`, "-filter_hw_device", "gpu",
      "-hwaccel", "vaapi", "-hwaccel_device", "gpu", "-hwaccel_output_format", "vaapi",
      ...reading, ...map,
      "-vf", filters,
      "-c:v", "h264_vaapi", "-profile:v", "high",
      ...(encoder === "vaapi-lp" ? ["-low_power", "1"] : []),
      ...output(profile, skip, camera),
    ];
  }
  return [
    ...(source || camera ? [...quiet, ...reading] : [...input, "-i", "pipe:0"]), ...map,
    "-vf", `yadif=mode=send_frame:deint=interlaced,${fps}scale=w=-2:h=${height}${tonemap === "software" ? `,${SOFTWARE_TONEMAP},format=yuv420p` : ""}`,
    "-c:v", "libx264", "-preset", "veryfast", "-profile:v", "high", "-pix_fmt", "yuv420p",
    // At a camera's ten pictures a second, those the encoder keeps back to look ahead are seconds.
    ...(camera ? ["-tune", "zerolatency"] : []),
    ...output(profile, skip, camera),
  ];
}

/** Arguments for a one-second synthetic encode that shows whether an encoder works here. */
export function probeArguments(encoder, device = "/dev/dri/renderD128") {
  const source = ["-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30", "-t", "1"];
  if (encoder === "software")
    return ["-nostdin", "-hide_banner", "-loglevel", "error", ...source, "-c:v", "libx264", "-preset", "veryfast", "-f", "null", "-"];
  // Exercise the same GPU filters as a real conversion, so an unsupported
  // filter falls back at startup instead of failing every channel.
  return ["-nostdin", "-hide_banner", "-loglevel", "error",
    "-init_hw_device", `vaapi=gpu:${device}`, "-filter_hw_device", "gpu", ...source,
    "-vf", `format=nv12,hwupload,deinterlace_vaapi=auto=1,fps=30,scale_vaapi=w=-2:h=min(ih\\,${DEFAULT_PROFILE.height}):format=nv12`,
    "-c:v", "h264_vaapi",
    ...(encoder === "vaapi-lp" ? ["-low_power", "1"] : []), "-f", "null", "-"];
}

/** Picks the first encoder that completes a short test encode. */
export async function detectEncoder({ ffmpeg = "ffmpeg", device = "/dev/dri/renderD128", preference = "auto", run = execFile } = {}) {
  const candidates = preference === "auto" ? ["vaapi", "vaapi-lp", "software"] : [preference];
  const failures = {};
  for (const encoder of candidates) {
    const error = await new Promise((resolve) =>
      run(ffmpeg, probeArguments(encoder, device), { timeout: 20000, windowsHide: true }, (failure, _stdout, stderr) =>
        resolve(failure ? String(stderr || failure.message).trim().slice(0, 300) : null)));
    if (error === null) return { encoder, failures };
    failures[encoder] = error;
  }
  return { encoder: null, failures };
}

export function createTranscoder({
  ffmpeg = process.env.FFMPEG_PATH || "ffmpeg",
  limit = Math.max(1, Number(process.env.TRANSCODE_LIMIT) || 3),
  encoder = "software",
  device = "/dev/dri/renderD128",
  profile = DEFAULT_PROFILE,
  spawnProcess = spawn,
} = {}) {
  let active = 0;
  return {
    get active() { return active; },
    get limit() { return limit; },
    get encoder() { return encoder; },
    // Starts FFmpeg on `input` (a readable MPEG-TS stream) and returns its
    // output stream; `camera` is an address FFmpeg opens itself. `stop` ends the conversion; `exit` resolves once the
    // process has finished, with its bounded stderr for logging.
    start({ input: source, file = null, camera = null, signal, profile: requested = profile, copyVideo = false, tonemap = null, skip = 0 }) {
      if (active >= limit)
        throw httpError(503, "Too many channels are in car mode right now. Try again shortly.");
      active++;
      const child = spawnProcess(ffmpeg, transcodeArguments({ encoder, device, profile: requested, source: file, camera, copyVideo, tonemap, skip }), {
        stdio: [file || camera ? "ignore" : "pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      let stderr = "";
      child.stderr?.on("data", (chunk) => {
        if (stderr.length < 4096) stderr += chunk.toString("utf8").slice(0, 4096 - stderr.length);
      });
      const stop = () => {
        source?.destroy();
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      };
      const exit = new Promise((resolve) => {
        child.once("error", (error) => resolve({ error, stderr }));
        child.once("exit", (code, signalName) => resolve({ code, signal: signalName, stderr }));
      }).finally(() => { active--; });
      if (source) {
        // FFmpeg closes its input after a fatal error; the broken pipe is reported through `exit`.
        child.stdin.on("error", () => {});
        source.once("error", stop);
        source.pipe(child.stdin);
      }
      // A signal that is aborted already tells nobody any more.
      if (signal?.aborted) stop();
      signal?.addEventListener("abort", stop, { once: true });
      exit.then(() => signal?.removeEventListener("abort", stop));
      return { output: child.stdout, exit, stop };
    },
  };
}

/**
 * ffprobe arguments that describe a file: its duration and first video and
 * audio streams. It reads through the same relay and container list as a
 * conversion.
 */
export function fileProbeArguments(url) {
  return ["-v", "error", "-protocol_whitelist", "http,tcp", "-format_whitelist", FILE_FORMATS,
    "-show_entries", "format=format_name,duration,bit_rate:stream=codec_type,codec_name,height,avg_frame_rate,r_frame_rate,pix_fmt,field_order,color_transfer",
    "-of", "json", url];
}

/** ffprobe arguments that describe the start of a live MPEG-TS stream given on its input. */
export function liveProbeArguments() {
  return ["-v", "error", "-protocol_whitelist", "pipe", "-f", "mpegts", "-analyzeduration", "3000000", "-probesize", "3000000",
    "-show_entries", "stream=index,codec_type,codec_name,height,avg_frame_rate,r_frame_rate,pix_fmt,field_order,color_transfer:packet=stream_index,pts_time",
    "-of", "json", "pipe:0"];
}

/** ffprobe arguments that find the keyframe at or before `seconds`, where a copied picture can begin. */
export function keyframeProbeArguments(url, seconds) {
  return ["-v", "error", "-protocol_whitelist", "http,tcp", "-format_whitelist", FILE_FORMATS,
    "-select_streams", "v:0", "-read_intervals", `${Math.max(0, Number(seconds) || 0).toFixed(3)}%+#1`,
    "-show_entries", "packet=pts_time", "-of", "json", url];
}

const rate = (value) => {
  const [n, d] = String(value || "").split("/").map(Number);
  return d > 0 && n > 0 ? n / d : null;
};
/** The parts of ffprobe's report TesPlay needs to choose between direct play and conversion. */
export function describeProbe(report, { live = false } = {}) {
  const streams = Array.isArray(report?.streams) ? report.streams : [];
  const video = streams.find((stream) => stream.codec_type === "video");
  const audio = streams.find((stream) => stream.codec_type === "audio");
  const duration = Number(report?.format?.duration), bitrate = Number(report?.format?.bit_rate);
  return {
    container: String(report?.format?.format_name || "") || null,
    durationSeconds: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : null,
    // Everything in the file, sound included, as the container reports it.
    bitrateKbps: bitrate > 0 ? Math.round(bitrate / 1000) : null,
    video: video ? {
      codec: String(video.codec_name || ""), height: Number(video.height) || null, fps: rate(video.avg_frame_rate) ?? rate(video.r_frame_rate),
      // 8-bit 4:2:0 is the only picture format every browser decodes.
      eightBit: ["yuv420p", "yuvj420p"].includes(video.pix_fmt),
      progressive: video.field_order === "progressive" || (video.field_order == null && !live),
      hdr: video.color_transfer === "smpte2084" ? "pq" : video.color_transfer === "arib-std-b67" ? "hlg" : null,
    } : null,
    audio: audio ? { codec: String(audio.codec_name || "") } : null,
  };
}

/**
 * Whether a browser can begin with the picture of an H.264 channel that starts with these bytes. Many broadcasters
 * send only full pictures that some behind them still look past: FFmpeg begins with those, a browser never does. The
 * picture's header goes before every full picture, so without one there was none yet, and nothing speaks against it.
 */
export function browserBegins(head) {
  const holds = (part) => [0x20, 0x40, 0x60].some((importance) => head.includes(Buffer.from([0, 0, 1, importance | part])));
  return holds(5) || !holds(7);
}

/**
 * Whether a picture can be passed through untouched for car mode at `height`:
 * H.264, 8-bit, progressive, no taller than asked, 30 fps or less, and within
 * about a third of the bitrate a conversion would produce.
 */
export function lightEnough(probe, height, base = DEFAULT_PROFILE) {
  const video = probe?.video;
  if (!video || video.codec !== "h264" || !video.eightBit || !video.progressive) return false;
  if (!video.height || video.height > height || !video.fps || video.fps > 31) return false;
  const target = profileForHeight(base, height);
  return !!probe.bitrateKbps && probe.bitrateKbps <= (target.videoKbps + target.audioKbps) * 1.35;
}
