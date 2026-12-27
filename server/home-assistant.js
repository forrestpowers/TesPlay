import { isIP } from "node:net";
import { addressClass, readBody, requestRemote } from "./media.js";
import { cleanText, httpError } from "./security.js";

// Home Assistant beside the cameras: what is assigned to a camera is shown with it, and a garage door, a lock or a
// light can be used there. Like the cameras it is in reach of the transcoder only, which asks it over its REST API
// (`createHomeClient`, behind /home). The address and the access token belong to one profile of the server's owner,
// are stored encrypted and never told again. A token opens everything in the house, so TesPlay asks for nothing but
// the states, and for the services below, each under its own name: an "open" that comes twice does not close again.

const fault = (message, status = 400) => Object.assign(new Error(message), { status });
const ENTITY = /^[a-z0-9_]{1,64}\.[a-z0-9_]{1,190}$/;
export const MAX_ENTITIES = 12, MAX_TOKEN = 4096;

/** What can be done with each kind of entity, and the service it is. Every other kind is only shown. */
const SERVICES = {
  cover: { open: "open_cover", close: "close_cover", stop: "stop_cover" },
  valve: { open: "open_valve", close: "close_valve", stop: "stop_valve" },
  lock: { lock: "lock", unlock: "unlock" },
  ...Object.fromEntries(["light", "switch", "fan", "siren", "input_boolean", "humidifier"].map((kind) => [kind, { on: "turn_on", off: "turn_off" }])),
  button: { press: "press" }, input_button: { press: "press" },
  scene: { run: "turn_on" }, script: { run: "turn_on" },
};
const kindOf = (entity) => entity.slice(0, entity.indexOf("."));
const serviceOf = (entity, action) => { const services = SERVICES[kindOf(entity)]; return services && Object.hasOwn(services, action) ? services[action] : null; };

export function entityId(value) {
  const id = String(value ?? "").trim().toLowerCase();
  if (!ENTITY.test(id)) throw fault(`“${String(value ?? "").trim().slice(0, 60)}” is no entity. Use its ID from Home Assistant, such as cover.garage_door.`);
  return id;
}
export function entityIds(given) {
  if (!Array.isArray(given) || given.length > MAX_ENTITIES) throw fault(`Assign up to ${MAX_ENTITIES} entities to a camera.`);
  return [...new Set(given.map(entityId))];
}

/** Where Home Assistant is, as entered: a page of it that was copied along is left out. */
export function homeAddress(input) {
  let url;
  const text = String(input ?? "").trim();
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`); } catch { throw fault("Enter Home Assistant's address, such as http://192.168.1.10:8123."); }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!["http:", "https:"].includes(url.protocol)) throw fault("Home Assistant's address begins with http:// or https://.");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host === "metadata.google.internal" || isIP(host) && addressClass(host) === "blocked")
    throw fault("Use Home Assistant's address in your home network, such as 192.168.1.10, not localhost.");
  return { origin: url.origin, host: url.host, name: host };
}

/** Asks Home Assistant, in the transcoder. */
export function createHomeClient({ request = requestRemote } = {}) {
  const ask = async ({ url, token }, path, { body, max = 1024 * 1024, signal } = {}) => {
    const { origin, name } = homeAddress(url);
    if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token) || token.length > MAX_TOKEN) throw fault("Enter an access token from Home Assistant.");
    let response;
    try {
      response = await request(`${origin}/api/${path}`, {
        method: body ? "POST" : "GET", ...(body ? { body: JSON.stringify(body) } : {}),
        headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        // At home a certificate is usually the device's own.
        allowedPrivateHosts: [name], ownCertificate: true, timeout: 12000, signal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      // Whether it was done nobody knows by then, unless there was nobody to hear it.
      if (body && !["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH"].includes(error.networkCode)) throw fault("Home Assistant did not answer. Look at the camera before you try again.", 502);
      throw fault("Home Assistant does not answer. Check its address, and that the transcoder is in the same network.", 502);
    }
    if (response.statusCode === 404) { response.resume(); return null; }
    if (response.statusCode !== 200) {
      response.resume();
      if ([401, 403].includes(response.statusCode)) throw fault("Home Assistant refuses the access token. Make a new one and enter it in Settings.", 502);
      throw fault(body ? "Home Assistant could not do that." : `Home Assistant answered with HTTP ${response.statusCode}.`, 502);
    }
    try { return JSON.parse(await readBody(response, max)); } catch { throw fault("What answers at that address is not Home Assistant.", 502); }
  };
  const shape = (state) => ({
    id: String(state.entity_id), state: String(state.state).slice(0, 120), name: String(state.attributes?.friendly_name ?? state.entity_id).slice(0, 80),
    ...(state.attributes?.device_class ? { deviceClass: String(state.attributes.device_class) } : {}),
    ...(state.attributes?.unit_of_measurement ? { unit: String(state.attributes.unit_of_measurement).slice(0, 12) } : {}),
    ...(Number.isInteger(state.attributes?.supported_features) ? { features: state.attributes.supported_features } : {}),
  });
  return async ({ url, token, entities, entity, action } = {}, signal) => {
    const home = { url, token };
    if (entity !== undefined) {
      const id = entityId(entity), service = serviceOf(id, String(action));
      if (!service) throw fault("That cannot be done with this entity.");
      if (await ask(home, `services/${kindOf(id)}/${service}`, { body: { entity_id: id }, max: 4 * 1024 * 1024, signal }) === null) throw fault("Home Assistant could not do that.", 502);
      return { done: true };
    }
    if (entities !== undefined) {
      const states = await Promise.all(entityIds(entities).map(async (id) => { const state = await ask(home, `states/${id}`, { signal }); return state?.entity_id ? shape(state) : { id, missing: true }; }));
      return { entities: states };
    }
    const all = await ask(home, "states", { max: 48 * 1024 * 1024, signal });
    if (!Array.isArray(all)) throw fault("What answers at that address is not Home Assistant.", 502);
    return { entities: all.filter((state) => ENTITY.test(state?.entity_id)).slice(0, 10_000).map(({ entity_id, attributes }) => ({ id: entity_id, name: String(attributes?.friendly_name ?? entity_id).slice(0, 80) })) };
  };
}

const WORDS = { open: "Open", closed: "Closed", opening: "Opening", closing: "Closing", stopped: "Stopped", locked: "Locked", unlocked: "Unlocked", locking: "Locking", unlocking: "Unlocking", jammed: "Jammed", on: "On", off: "Off", home: "Home", not_home: "Away", unavailable: "Unavailable", unknown: "Unknown" };
/** What on and off mean for the kinds of binary sensors one puts at a door or a camera. */
const SENSES = {
  ...Object.fromEntries(["door", "garage_door", "opening", "window"].map((kind) => [kind, ["Open", "Closed"]])),
  ...Object.fromEntries(["motion", "occupancy", "sound", "vibration", "smoke", "gas", "presence", "moving"].map((kind) => [kind, ["Detected", "Clear"]])),
  lock: ["Unlocked", "Locked"], battery: ["Low", "Normal"], connectivity: ["Connected", "Disconnected"], moisture: ["Wet", "Dry"], problem: ["Problem", "OK"], tamper: ["Tampering", "Clear"],
};
/** These let nobody in and out. */
const HARMLESS_COVERS = ["awning", "blind", "curtain", "damper", "shade", "shutter", "window"];

/** An entity as the player shows it: its state in words, and what can be done with it now. `ask`: only after a second tap. */
export function describeEntity(entity) {
  if (entity.missing) return { id: entity.id, name: entity.id, text: "Not in Home Assistant", actions: [] };
  const { id, state, name, deviceClass, unit, features } = entity, kind = kindOf(id), actions = [];
  const act = (action, label, ask = false) => actions.push({ action, label, ...(ask ? { ask } : {}) });
  const number = state.trim() !== "" && Number.isFinite(Number(state)) ? Math.round(Number(state) * 100) / 100 : null;
  let text = WORDS[state] ?? (number !== null ? String(number) : state.charAt(0).toUpperCase() + state.slice(1).replaceAll("_", " "));
  if (unit && number !== null) text += unit === "%" ? "%" : ` ${unit}`;
  if (kind === "binary_sensor" && SENSES[deviceClass] && ["on", "off"].includes(state)) text = SENSES[deviceClass][state === "on" ? 0 : 1];
  if (state !== "unavailable") {
    if (kind === "cover" || kind === "valve") {
      // Bits of what it supports: 1 opens, 2 closes, 8 stops.
      const can = (bit) => features === undefined || !!(features & bit), ask = kind === "valve" || !HARMLESS_COVERS.includes(deviceClass), moving = ["opening", "closing"].includes(state);
      if (moving && can(8)) act("stop", "Stop");
      else {
        if (state !== "open" && state !== "opening" && can(1)) act("open", "Open", ask);
        if (state !== "closed" && state !== "closing" && can(2)) act("close", "Close", ask);
      }
    } else if (kind === "lock") {
      if (!["unlocked", "unlocking"].includes(state)) act("unlock", "Unlock", true);
      if (!["locked", "locking"].includes(state)) act("lock", "Lock");
    } else if (kind === "button" || kind === "input_button") { text = ""; act("press", "Press", true); }
    else if (kind === "scene") { text = ""; act("run", "Turn on"); }
    else if (kind === "script") { text = state === "on" ? "Running" : ""; act("run", "Run", true); }
    else if (SERVICES[kind]) act(state === "on" ? "off" : "on", state === "on" ? "Turn off" : "Turn on", kind === "siren");
  }
  return { id, name, text, ...(deviceClass === "timestamp" ? { at: state } : {}), ...(["opening", "closing", "locking", "unlocking"].includes(state) ? { moving: true } : {}), actions };
}

export function createHomeAssistant(db, { seal, open }) {
  db.exec("CREATE TABLE IF NOT EXISTS home_assistant (profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE, access TEXT NOT NULL)");
  const read = db.prepare("SELECT access FROM home_assistant WHERE profile_id=?");
  return {
    /** `{url, token}`, or null. */
    get(profileId) { const row = read.get(profileId); return row ? open(row.access) : null; },
    /** What is entered, with the token there already is. That one goes to no other address than it was entered for. */
    entered(profileId, { url, token } = {}) {
      const known = this.get(profileId), { origin } = homeAddress(url || known?.url);
      if (token != null && (typeof token !== "string" || token.length > MAX_TOKEN)) throw httpError(400, "Enter a valid access token.");
      const given = token?.trim() || (known?.url === origin ? known.token : "");
      if (!given) throw httpError(400, known ? "Enter the access token again: this is another address." : "Enter an access token from Home Assistant.");
      return { url: origin, token: given };
    },
    save(profileId, access) { db.prepare("INSERT INTO home_assistant(profile_id,access) VALUES(?,?) ON CONFLICT(profile_id) DO UPDATE SET access=excluded.access").run(profileId, seal(access)); },
    remove(profileId) { db.prepare("DELETE FROM home_assistant WHERE profile_id=?").run(profileId); },
  };
}

export function registerHomeAssistantRoutes(app, { home, cameras, media, requireOwner, getProfileId }) {
  const told = (access) => access ? { connected: true, host: homeAddress(access.url).host } : { connected: false };
  const connected = (req) => { const access = home.get(getProfileId(req)); if (!access) throw httpError(409, "Home Assistant is not set up. Add it in Settings → Home security."); return access; };
  app.use("/api/home-assistant", requireOwner);
  app.get("/api/home-assistant", (req, res) => res.json(told(home.get(getProfileId(req)))));
  /** Saved once it has answered: a token with a letter missing is best found out here. */
  app.put("/api/home-assistant", async (req, res) => {
    const profileId = getProfileId(req), access = home.entered(profileId, req.body);
    await media.homeAssistant(access);
    home.save(profileId, access);
    res.json(told(access));
  });
  app.delete("/api/home-assistant", (req, res) => { home.remove(getProfileId(req)); res.json(told(null)); });
  /** Everything there is, by name, to choose from. */
  app.get("/api/home-assistant/entities", async (req, res) => res.json(await media.homeAssistant(connected(req))));

  const entitiesOf = (req) => { const { entities = [] } = cameras.get(getProfileId(req), req.params.id); return entities; };
  app.get("/api/cameras/:id/entities", async (req, res) => {
    const entities = entitiesOf(req);
    if (!entities.length) return res.json({ entities: [] });
    const states = (await media.homeAssistant({ ...connected(req), entities })).entities;
    res.set("Cache-Control", "no-store").json({ entities: states.map(describeEntity) });
  });
  app.post("/api/cameras/:id/entities/:entity", async (req, res) => {
    const entity = cleanText(req.params.entity, "Entity", 260), action = cleanText(req.body?.action, "Action", 20);
    if (!entitiesOf(req).includes(entity)) throw httpError(404, "That is not assigned to this camera.");
    if (!serviceOf(entity, action)) throw httpError(400, "That cannot be done with this entity.");
    await media.homeAssistant({ ...connected(req), entity, action });
    res.json({ done: true });
  });
}
