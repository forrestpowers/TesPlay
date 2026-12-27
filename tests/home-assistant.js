import http from "node:http";

/** Stands in for Home Assistant: the parts of its REST API that TesPlay uses. A cover takes `moveMs` to open or close. */
export async function startHome({ token = "secret-home-token", moveMs = 300, states = {} } = {}) {
  const calls = [], all = new Map(Object.entries(states).map(([id, { state, ...attributes }]) => [id, { entity_id: id, state, attributes }]));
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const json = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end("401: Unauthorized");
    if (req.url === "/api/states") return json(200, [...all.values()]);
    const one = /^\/api\/states\/(.+)$/.exec(req.url)?.[1];
    if (one) return all.has(one) ? json(200, all.get(one)) : json(404, { message: "Entity not found." });
    const [, kind, service] = /^\/api\/services\/(\w+)\/(\w+)$/.exec(req.url) || [];
    if (!kind || req.method !== "POST") return json(404, {});
    const { entity_id: id } = JSON.parse(body), entity = all.get(id);
    calls.push(`${kind}.${service} ${id}`);
    if (!entity) return json(400, {});
    const to = { open_cover: ["opening", "open"], close_cover: ["closing", "closed"], stop_cover: ["open"], turn_on: ["on"], turn_off: ["off"], lock: ["locked"], unlock: ["unlocked"] }[service] || [entity.state];
    entity.state = to[0];
    if (to[1]) setTimeout(() => { entity.state = to[1]; }, moveMs);
    json(200, [entity]);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { port: server.address().port, calls, states: all, close: () => { server.closeAllConnections(); return new Promise((done) => server.close(done)); } };
}
/** `requestRemote` for `createHomeClient`, with this machine in the place of the house. */
export const requestHome = (port, seen = []) => async (url, options) => {
  seen.push({ url, ...options });
  const at = new URL(url);
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path: at.pathname, method: options.method, headers: options.headers, agent: false }, resolve);
    request.once("error", (error) => reject(Object.assign(new Error("Cannot reach the provider."), { networkCode: error.code })));
    request.end(options.body);
  });
};
