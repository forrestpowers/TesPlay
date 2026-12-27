import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHomeClient, describeEntity, entityIds, homeAddress } from "../server/home-assistant.js";
import { createApp } from "../server/index.js";
import { createTranscoder } from "../server/transcoder.js";
import { createTranscoderHandler } from "../server/transcoder-service.js";
import { requestHome, startHome } from "./home-assistant.js";

const TOKEN = "t".repeat(32), HOUSE = "secret-home-token";
const listen = async (handler) => { const server = http.createServer(handler); await new Promise((done) => server.listen(0, "127.0.0.1", done)); return { port: server.address().port, close: () => { server.closeAllConnections(); return new Promise((done) => server.close(done)); } }; };
const DOOR = { "cover.garage_door": { state: "closed", friendly_name: "Garage door", device_class: "garage", supported_features: 11 } };

test("Home Assistant's address and entities are taken as people write them", () => {
  assert.deepEqual(homeAddress(" 192.168.1.10:8123 "), { origin: "http://192.168.1.10:8123", host: "192.168.1.10:8123", name: "192.168.1.10" });
  assert.equal(homeAddress("http://homeassistant.local:8123/lovelace/0?x=1").origin, "http://homeassistant.local:8123");
  for (const address of ["", "ftp://192.168.1.10", "http://localhost:8123", "127.0.0.1:8123", "http://169.254.169.254", "http://[::1]:8123"]) assert.throws(() => homeAddress(address), { status: 400 });
  assert.deepEqual(entityIds([" Cover.Garage_Door ", "cover.garage_door", "light.yard"]), ["cover.garage_door", "light.yard"]);
  for (const id of ["garage", "cover.", "cover.a/../../x", "cover.a?b", "", null]) assert.throws(() => entityIds([id]), /is no entity/);
});

test("each kind of entity says in words how it is, and offers only what makes sense now", () => {
  const shown = (id, state, more = {}) => { const { text, actions } = describeEntity({ id, state, name: "x", ...more }); return [text, ...actions.map(({ label, ask }) => ask ? `${label}?` : label)]; };
  const garage = { deviceClass: "garage", features: 11 };
  assert.deepEqual(shown("cover.a", "closed", garage), ["Closed", "Open?"]);
  assert.deepEqual(shown("cover.a", "open", garage), ["Open", "Close?"]);
  assert.deepEqual(shown("cover.a", "opening", garage), ["Opening", "Stop"]);
  assert.deepEqual(shown("cover.a", "opening", { ...garage, features: 3 }), ["Opening", "Close?"]);
  assert.deepEqual(shown("cover.a", "unknown"), ["Unknown", "Open?", "Close?"]);
  assert.deepEqual(shown("cover.a", "closed", { deviceClass: "blind" }), ["Closed", "Open?"]);
  assert.deepEqual(shown("cover.a", "unavailable", garage), ["Unavailable"]);
  assert.deepEqual(shown("lock.a", "locked"), ["Locked", "Unlock?"]);
  assert.deepEqual(shown("lock.a", "unlocked"), ["Unlocked", "Lock?"]);
  assert.deepEqual(shown("light.a", "off"), ["Off", "Turn on"]);
  assert.deepEqual(shown("script.a", "off"), ["", "Run"]);
  assert.deepEqual(shown("binary_sensor.a", "on", { deviceClass: "garage_door" }), ["Open"]);
  assert.deepEqual(shown("binary_sensor.a", "off", { deviceClass: "motion" }), ["Clear"]);
  assert.deepEqual(shown("sensor.a", "21.4567", { unit: "°C" }), ["21.46 °C"]);
  assert.deepEqual(shown("alarm_control_panel.a", "armed_away"), ["Armed away"]);
});

test("the transcoder asks Home Assistant for states and for the services TesPlay knows, and for nothing else", async (t) => {
  const house = await startHome({ states: { ...DOOR, "light.yard": { state: "off", friendly_name: "Yard light" } } }), seen = [];
  const transcoder = await listen(createTranscoderHandler({ token: TOKEN, transcoder: createTranscoder(), home: createHomeClient({ request: requestHome(house.port, seen) }) }));
  t.after(() => Promise.all([transcoder.close(), house.close()]));
  const ask = async (body, token = TOKEN) => { const response = await fetch(`http://127.0.0.1:${transcoder.port}/home`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  const home = { url: "http://192.168.1.10:8123", token: HOUSE };
  assert.equal((await ask(home, "wrong")).status, 401);
  assert.deepEqual((await ask(home)).body.entities, [{ id: "cover.garage_door", name: "Garage door" }, { id: "light.yard", name: "Yard light" }]);
  assert.deepEqual((await ask({ ...home, entities: ["cover.garage_door", "light.gone"] })).body.entities,
    [{ id: "cover.garage_door", state: "closed", name: "Garage door", deviceClass: "garage", features: 11 }, { id: "light.gone", missing: true }]);
  assert.deepEqual((await ask({ ...home, entity: "cover.garage_door", action: "open" })).body, { done: true });
  for (const [entity, action] of [["cover.garage_door", "toggle"], ["cover.garage_door", "constructor"], ["homeassistant.x", "restart"], ["shell_command.x", "run"], ["light.yard", "open"]])
    assert.equal((await ask({ ...home, entity, action })).status, 400);
  assert.deepEqual(house.calls, ["cover.open_cover cover.garage_door"]);
  const wrong = await ask({ ...home, token: "guess" });
  assert.equal(wrong.status, 502); assert.match(wrong.body.error, /refuses the access token/);
  assert.ok(seen.every(({ url, ownCertificate, allowedPrivateHosts }) => url.startsWith("http://192.168.1.10:8123/api/") && ownCertificate && allowedPrivateHosts[0] === "192.168.1.10"));
  await house.close();
  assert.match((await ask({ ...home, entities: ["light.yard"] })).body.error, /does not answer/);
  // Asked for, but without an answer: it may have been done all the same.
  const silent = createHomeClient({ request: async () => { throw Object.assign(new Error(), { networkCode: "ECONNRESET" }); } });
  await assert.rejects(silent({ ...home, entity: "cover.garage_door", action: "open" }), /Look at the camera/);
});

test("entities belong to a camera of the owner's profile, and the token stays on the server", { timeout: 30000 }, async (t) => {
  const house = await startHome({ states: DOOR });
  let old = false;
  const transcoder = await listen((req, res) => createTranscoderHandler({ token: TOKEN, transcoder: createTranscoder(), home: old ? null : createHomeClient({ request: requestHome(house.port) }) })(req, res));
  const original = http.request;
  http.request = (url, options, callback) => url?.hostname === "203.0.113.40" ? original(new URL(`http://127.0.0.1:${transcoder.port}${url.pathname}`), { ...options, agent: false, lookup: undefined }, callback) : original(url, options, callback);
  const dataDir = await mkdtemp(join(tmpdir(), "tesplay-home-"));
  process.env.TRANSCODER_URL = "http://203.0.113.40:4190"; process.env.TRANSCODER_TOKEN = TOKEN;
  const instance = await createApp({ dataDir, setupToken: "fixture-owner-setup", quiet: true });
  delete process.env.TRANSCODER_URL; delete process.env.TRANSCODER_TOKEN;
  const server = await listen(instance.app), base = `http://127.0.0.1:${server.port}`;
  t.after(async () => { http.request = original; await server.close(); instance.close(); await transcoder.close(); await house.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = () => { let cookie = ""; return async (path, body, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(`${base}/api${path}`, { method, headers: { origin: base, cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (response.headers.get("set-cookie")) cookie = response.headers.get("set-cookie").split(";", 1)[0];
    return { status: response.status, body: await response.json() };
  }; };
  const owner = client(), guest = client();
  await owner("/auth/setup", { username: "owner", name: "Owner", password: "a long password 1", setupToken: "fixture-owner-setup" });
  assert.deepEqual((await owner("/home-assistant")).body, { connected: false });
  // A token that does not work is not kept.
  assert.equal((await owner("/home-assistant", { url: "192.168.1.10:8123", token: "guess" }, "PUT")).status, 502);
  assert.deepEqual((await owner("/home-assistant")).body, { connected: false });
  assert.deepEqual((await owner("/home-assistant", { url: "192.168.1.10:8123", token: HOUSE }, "PUT")).body, { connected: true, host: "192.168.1.10:8123" });
  assert.equal((await owner("/home-assistant", { url: "", token: "" }, "PUT")).status, 200);
  assert.match((await owner("/home-assistant", { url: "http://192.168.1.66:8123", token: "" }, "PUT")).body.error, /token again/, "the token goes to no other address");
  assert.deepEqual((await owner("/home-assistant/entities")).body.entities, [{ id: "cover.garage_door", name: "Garage door" }]);
  const stream = "rtsp://192.168.1.20:8554/x";
  const save = (cameras) => owner("/cameras", { cameras }, "PUT");
  assert.equal((await save([{ title: "Garage", stream, entities: ["garage"] }])).status, 400);
  let [garage, yard] = (await save([{ title: "Garage", stream, entities: ["cover.garage_door"] }, { title: "Yard", stream }])).body.cameras;
  assert.deepEqual([garage.entities, yard.entities], [["cover.garage_door"], undefined]);
  // Left out they stay, and an empty list takes them away.
  assert.deepEqual((await save([{ id: garage.id, title: "Garage" }, { id: yard.id, title: "Yard", entities: [] }])).body.cameras[0].entities, ["cover.garage_door"]);
  for (const file of await readdir(dataDir)) if (file.includes("sqlite")) assert.ok(!(await readFile(join(dataDir, file))).includes(HOUSE), file);
  const at = `/cameras/${garage.id}/entities`, door = `${at}/cover.garage_door`;
  assert.deepEqual((await owner(at)).body.entities, [{ id: "cover.garage_door", name: "Garage door", text: "Closed", actions: [{ action: "open", label: "Open", ask: true }] }]);
  assert.deepEqual((await owner(`/cameras/${yard.id}/entities`)).body, { entities: [] });
  assert.equal((await owner(`/cameras/${yard.id}/entities/cover.garage_door`, { action: "open" })).status, 404);
  assert.equal((await owner(door, { action: "toggle" })).status, 400);
  assert.deepEqual(house.calls, []);
  assert.deepEqual((await owner(door, { action: "open" })).body, { done: true });
  assert.deepEqual(house.calls, ["cover.open_cover cover.garage_door"]);
  assert.deepEqual((await owner(at)).body.entities[0].text, "Opening");
  // Nobody else gets at the door.
  assert.equal((await guest(door, { action: "open" })).status, 401);
  await owner("/accounts", { username: "guest", name: "Guest", password: "a long password 2", role: "member" });
  assert.equal((await guest("/auth/login", { username: "guest", password: "a long password 2" })).status, 200);
  for (const [path, body] of [[at], [door, { action: "close" }], ["/home-assistant"], ["/home-assistant/entities"]]) assert.equal((await guest(path, body)).status, 403);
  const kids = (await owner("/profiles", { name: "Kids" })).body.profiles.find(({ name }) => name === "Kids");
  await owner(`/profiles/${kids.id}/select`, {});
  assert.deepEqual((await owner("/home-assistant")).body, { connected: false });
  assert.equal((await owner(door, { action: "close" })).status, 404);
  const mine = (await owner("/profiles", { name: "Third" })).body.profiles.find(({ name }) => !["Kids", "Third"].includes(name));
  await owner(`/profiles/${mine.id}/select`, {});
  assert.equal(house.calls.length, 1);
  old = true;
  assert.match((await owner(at)).body.error, /Rebuild it/);
  assert.deepEqual((await owner("/home-assistant", {}, "DELETE")).body, { connected: false });
  assert.equal((await owner(at)).status, 409);
});
