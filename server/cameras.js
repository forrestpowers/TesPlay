import { randomUUID } from "node:crypto";
import { cameraStill, cameraStream } from "./camera-input.js";
import { entityIds } from "./home-assistant.js";
import { cleanText, httpError } from "./security.js";

// Home security: the cameras of one profile of the server's owner. They are part of no connection, so they can be
// neither shared nor found by another account, or by another profile of the same one. What an address holds, often a
// login, is stored encrypted and never told again: the form gets the host only. Pictures and streams come through the
// transcoder, which stands in the cameras' network (see camera-input.js).

const MAX_CAMERAS = 24, MAX_ADDRESS = 2000;
/** A page that shows the cameras gets no picture older than this. */
const STILL_MS = 30_000;

const hostOf = (address) => { try { return new URL(address).host; } catch { return ""; } };

export function createCameras(db, { seal, open }) {
  db.exec("CREATE TABLE IF NOT EXISTS cameras (id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE, position INTEGER NOT NULL, title TEXT NOT NULL, addresses TEXT NOT NULL)");
  const all = db.prepare("SELECT id,title,addresses FROM cameras WHERE profile_id=? ORDER BY position");
  const one = db.prepare("SELECT id,title,addresses FROM cameras WHERE profile_id=? AND id=?");
  const shape = (row) => ({ id: row.id, title: row.title, ...open(row.addresses) });
  const list = (profileId) => all.all(profileId).map(shape);
  return {
    list,
    get(profileId, id) {
      const row = one.get(profileId, String(id));
      if (!row) throw httpError(404, "That camera was not found.");
      return shape(row);
    },
    /**
     * Saves the whole list in its order. For a camera there already is, an address that is left out stays as it was;
     * `still: null` takes its screenshot address away. `entities` are what belongs to it in Home Assistant.
     */
    save(profileId, given) {
      if (!Array.isArray(given) || given.length > MAX_CAMERAS) throw httpError(400, `Save up to ${MAX_CAMERAS} cameras.`);
      const before = new Map(list(profileId).map((camera) => [camera.id, camera])), used = new Set();
      const address = (value, check, name) => {
        if (typeof value !== "string" || value.length > MAX_ADDRESS) throw httpError(400, `${name}: enter a valid address.`);
        try { check(value); } catch (error) { throw httpError(400, `${name}: ${error.message}`); }
        return value.trim();
      };
      const cameras = given.map((camera, index) => {
        const title = cleanText(camera?.title, `Title of camera ${index + 1}`, 60), known = before.get(camera.id);
        if (camera.id != null && (!known || used.has(camera.id))) throw httpError(409, "Your cameras changed on another screen. Open this page again.");
        used.add(camera.id);
        const stream = camera.stream ? address(camera.stream, cameraStream, title) : known?.stream;
        if (!stream) throw httpError(400, `${title}: enter the rebroadcast address.`);
        const still = camera.still ? address(camera.still, cameraStill, title) : camera.still === null ? undefined : known?.still;
        const entities = camera.entities === undefined ? known?.entities : entityIds(camera.entities);
        return { id: known?.id ?? randomUUID(), title, addresses: seal({ stream, ...(still ? { still } : {}), ...(entities?.length ? { entities } : {}) }) };
      });
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("DELETE FROM cameras WHERE profile_id=?").run(profileId);
        const add = db.prepare("INSERT INTO cameras(id,profile_id,position,title,addresses) VALUES(?,?,?,?,?)");
        cameras.forEach(({ id, title, addresses }, position) => add.run(id, profileId, position, title, addresses));
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      return list(profileId);
    },
  };
}

export function registerCameraRoutes(app, { cameras, media, requireOwner, getProfileId, now = Date.now }) {
  const stills = new Map();
  const answer = (req) => ({
    available: media.carModeAvailable,
    cameras: cameras.list(getProfileId(req)).map(({ id, title, stream, still, entities }) => ({ id, title, host: hostOf(stream), ...(still ? { stillHost: hostOf(still) } : {}), ...(entities ? { entities } : {}) })),
  });
  app.use("/api/cameras", requireOwner);
  app.get("/api/cameras", (req, res) => res.json(answer(req)));
  app.put("/api/cameras", (req, res) => { cameras.save(getProfileId(req), req.body?.cameras); stills.clear(); res.json(answer(req)); });
  /** A picture from a moment ago, asked for once however many screens want it. */
  app.get("/api/cameras/:id/still", async (req, res) => {
    const camera = cameras.get(getProfileId(req), req.params.id);
    let taken = stills.get(camera.id);
    if (!taken || taken.until < now()) {
      stills.set(camera.id, taken = { until: Infinity });
      taken.picture = media.cameraStill(camera.still ? { url: camera.still } : { stream: camera.stream })
        .then((picture) => { taken.until = now() + STILL_MS; return picture; }, (error) => { if (stills.get(camera.id) === taken) stills.delete(camera.id); throw error; });
    }
    const picture = await taken.picture;
    res.set("Cache-Control", "private, no-store").type("image/jpeg").send(picture);
  });
  app.get("/api/cameras/:id/playback", async (req, res) => {
    const camera = cameras.get(getProfileId(req), req.params.id);
    if (!media.carModeAvailable) throw httpError(503, "Cameras need the transcoder, which is not configured on the server.");
    // One from before there were cameras would only say that it does not know the address.
    const { up, cameras: able } = await media.transcoderState();
    if (up && !able) throw httpError(503, "The transcoder is from before TesPlay showed cameras. Rebuild it from the newest version.");
    const height = { 480: 480, 720: 720 }[req.query.carHeight];
    res.json({
      url: media.register(req, null, { url: camera.stream, kind: "video", remux: "video", camera: true, ...(height ? { transcodeHeight: height } : {}) }),
      type: "video", streamKind: "continuous-ts", isLive: true, carMode: true,
      ...(height ? { compatibility: "video", carModeHeight: height } : {}),
    });
  });
}
