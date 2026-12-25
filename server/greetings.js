import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { cleanText, httpError } from "./security.js";
import { startsLikePicture } from "./media.js";

// A greeting the server owner leaves for one account: a photo, a line of text and a robot voice
// that says it. It is shown a chosen number of times, when that account opens TesPlay or plays
// something, and then deleted.

const MAX_PHOTO_BYTES = 3 * 1024 * 1024, MAX_TIMES = 20;

/** What the voice is given to say: plain letters and punctuation, which is also all FFmpeg's filter syntax may see. */
export const spoken = (text) => String(text).normalize("NFKD").replace(/[\u0300-\u036f'’]/g, "").replace(/&/g, " and ").replace(/[^A-Za-z0-9 ,.!?-]+/g, " ").replace(/\s+/g, " ").trim();
/** FFmpeg's own small speech engine, made more metallic. */
export const voiceArguments = (text) => ["-nostdin", "-hide_banner", "-loglevel", "error",
  "-f", "lavfi", "-i", `flite=voice=kal:text='${spoken(text)}'`,
  "-af", "aresample=22050,tremolo=f=55:d=0.45,aecho=0.8:0.6:14:0.35,loudnorm=I=-14:TP=-1.5,aresample=22050",
  "-ac", "1", "-c:a", "pcm_s16le", "-f", "wav", "pipe:1"];
/** Written to a pipe, a WAV file cannot say how long it is: fill that in. */
function withLength(sound) {
  const data = sound.indexOf("data", 12, "latin1");
  if (data < 0) return null;
  sound.writeUInt32LE(sound.length - 8, 4); sound.writeUInt32LE(sound.length - data - 8, data + 4);
  return sound;
}
/** The line as a WAV file, or null where FFmpeg has no speech engine: the greeting is then shown without sound. */
export function robotVoice(text, { ffmpeg = process.env.FFMPEG_PATH || "ffmpeg", run = execFile } = {}) {
  if (!/[A-Za-z0-9]/.test(spoken(text))) return Promise.resolve(null);
  return new Promise((done) => run(ffmpeg, voiceArguments(text), { encoding: "buffer", timeout: 20000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, sound) => done(error || !(sound?.length > 1000) ? null : withLength(sound))));
}
const pictureType = (bytes) => bytes[0] === 0xff ? "image/jpeg" : bytes[0] === 0x89 ? "image/png" : bytes.toString("latin1", 0, 4) === "RIFF" ? "image/webp" : bytes.toString("latin1", 0, 3) === "GIF" ? "image/gif" : "image/avif";

export function createGreetings(db, { voice = robotVoice } = {}) {
  db.exec("CREATE TABLE IF NOT EXISTS greetings (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL, message TEXT NOT NULL, photo BLOB NOT NULL, voice BLOB)");
  // The first version showed every greeting once, on opening.
  const columns = new Set(db.prepare("PRAGMA table_info(greetings)").all().map((column) => column.name));
  if (!columns.has("moment")) db.exec("ALTER TABLE greetings ADD COLUMN moment TEXT NOT NULL DEFAULT 'open'");
  if (!columns.has("times")) db.exec("ALTER TABLE greetings ADD COLUMN times INTEGER NOT NULL DEFAULT 1");
  const ABOUT = "SELECT user_id,id,message,moment,times,voice IS NOT NULL AS spoken FROM greetings", about = db.prepare(`${ABOUT} WHERE user_id=?`);
  const shape = (row) => ({ id: row.id, message: row.message, spoken: !!row.spoken, moment: row.moment, left: row.times });
  const find = (userId) => { const row = about.get(userId); return row ? shape(row) : null; };
  const part = { photo: db.prepare("SELECT photo AS bytes FROM greetings WHERE user_id=?"), voice: db.prepare("SELECT voice AS bytes FROM greetings WHERE user_id=?") };
  return {
    find,
    list: () => Object.fromEntries(db.prepare(ABOUT).all().map((row) => [row.user_id, shape(row)])),
    async save(userId, body) {
      const message = cleanText(body?.message, "Message", 200);
      const moment = body?.moment ?? "open", times = body?.times ?? 1;
      if (moment !== "open" && moment !== "play") throw httpError(400, "Choose when to show the greeting.");
      if (!Number.isInteger(times) || times < 1 || times > MAX_TIMES) throw httpError(400, `Choose between 1 and ${MAX_TIMES} times.`);
      const photo = Buffer.from(String(body?.photo || "").replace(/^data:[\w/+.-]+;base64,/, ""), "base64");
      if (photo.length > MAX_PHOTO_BYTES) throw httpError(413, "Choose a photo smaller than 3 MB.");
      if (photo.length < 16 || !startsLikePicture(photo)) throw httpError(400, "Choose a photo.");
      if (!db.prepare("SELECT 1 FROM users WHERE id=?").get(userId)) throw httpError(404, "Account not found.");
      db.prepare("INSERT OR REPLACE INTO greetings(user_id,id,message,photo,voice,moment,times) VALUES(?,?,?,?,?,?,?)").run(userId, randomBytes(9).toString("base64url"), message, photo, await voice(message), moment, times);
      return find(userId);
    },
    remove: (userId) => { db.prepare("DELETE FROM greetings WHERE user_id=?").run(userId); },
    /** Shown once more; after the last time nothing is kept. */
    seen(userId, id) {
      db.prepare("UPDATE greetings SET times=times-1 WHERE user_id=? AND id=?").run(userId, id);
      db.prepare("DELETE FROM greetings WHERE user_id=? AND times<1").run(userId);
    },
    /** Sends the photo or the voice. */
    send(res, userId, name) {
      const row = part[name]?.get(userId);
      if (!row?.bytes) throw httpError(404, "There is no greeting.");
      const bytes = Buffer.from(row.bytes);
      res.set("Cache-Control", "private, no-store").type(name === "voice" ? "audio/wav" : pictureType(bytes)).send(bytes);
    },
  };
}

export function registerGreetingRoutes(app, { greetings, requireOwner }) {
  // For the person it is meant for.
  app.get("/api/greeting", (req, res) => res.json({ greeting: greetings.find(req.user.id) }));
  app.post("/api/greeting/seen", (req, res) => { greetings.seen(req.user.id, String(req.body?.id || "")); res.json({ ok: true }); });
  // For the server owner.
  app.get("/api/greetings", requireOwner, (_req, res) => res.json({ greetings: greetings.list() }));
  app.get("/api/accounts/:id/greeting", requireOwner, (req, res) => res.json({ greeting: greetings.find(req.params.id) }));
  app.put("/api/accounts/:id/greeting", requireOwner, async (req, res) => res.json({ greeting: await greetings.save(req.params.id, req.body) }));
  app.delete("/api/accounts/:id/greeting", requireOwner, (req, res) => { greetings.remove(req.params.id); res.json({ ok: true }); });
  for (const name of ["photo", "voice"]) {
    app.get(`/api/greeting/${name}`, (req, res) => greetings.send(res, req.user.id, name));
    app.get(`/api/accounts/:id/greeting/${name}`, requireOwner, (req, res) => greetings.send(res, req.params.id, name));
  }
}
