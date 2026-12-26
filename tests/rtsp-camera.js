import { spawn } from "node:child_process";
import dgram from "node:dgram";
import net from "node:net";

/**
 * A camera for tests: FFmpeg makes the picture (and the sound), and this hands it out over RTSP within the TCP
 * connection, as Scrypted's rebroadcaster does. `login` ("user:password") is asked for in the Basic way.
 * With `burst` it sends that many seconds at once when it is opened, as Scrypted does with what it has kept.
 */
export async function startCamera({ codec = "libx264", size = "640x360", fps = 15, audio = "pcm_mulaw", login = null, path = "/yard", burst = 0, keyEvery = 1, rate = 8000 } = {}) {
  const reading = burst ? ["-readrate", "1", "-readrate_initial_burst", String(burst)] : ["-re"];
  const connections = new Set(), asked = [];
  const server = net.createServer((socket) => {
    connections.add(socket);
    let rest = "", child = null, sdp = "";
    const ports = [], channels = [], answer = (cseq, status, headers = "", body = "") => socket.write(`RTSP/1.0 ${status}\r\nCSeq: ${cseq}\r\n${headers}\r\n${body}`);
    const inputs = [dgram.createSocket("udp4"), dgram.createSocket("udp4")];
    inputs.forEach((input, index) => input.on("message", (packet) => {
      if (channels[index] === undefined || !socket.writable || !playing) return;
      const head = Buffer.from([0x24, channels[index], packet.length >> 8, packet.length & 255]);
      socket.write(Buffer.concat([head, packet]));
    }));
    let playing = false;
    const describe = async () => {
      for (const [index, input] of inputs.entries()) { await new Promise((done) => input.bind(0, "127.0.0.1", done)); ports[index] = input.address().port; }
      child = spawn("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", ...reading, "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=${fps}`,
        ...(audio ? [...reading, "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=${rate}`] : []),
        "-map", "0:v", "-c:v", codec, "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", String(fps * keyEvery), "-bf", "0", "-flags", "+global_header", ...(codec === "libx265" ? ["-x265-params", "log-level=error"] : []),
        "-f", "rtp", `rtp://127.0.0.1:${ports[0]}`,
        ...(audio ? ["-map", "1:a", "-c:a", audio, "-ac", "1", "-f", "rtp", `rtp://127.0.0.1:${ports[1]}`] : []), "-sdp_file", "pipe:1"], { stdio: ["ignore", "pipe", "ignore"] });
      for await (const chunk of child.stdout) { sdp += chunk; if ((sdp.match(/^m=/gm) || []).length === (audio ? 2 : 1) && sdp.endsWith("\n") && /a=fmtp:96[^\n]*sprop/.test(sdp)) break; }
      let track = 0;
      return sdp.replace(/^SDP:\s*/, "").split(/\r?\n/).filter(Boolean).flatMap((line) => line.startsWith("m=") ? [line.replace(/^(m=\w+) \d+/, "$1 0"), `a=control:track${track++}`] : [line]).join("\r\n") + "\r\n";
    };
    socket.on("data", async (data) => {
      rest += data.toString("latin1");
      for (let end; (end = rest.indexOf("\r\n\r\n")) >= 0;) {
        const request = rest.slice(0, end); rest = rest.slice(end + 4);
        const [, method, url] = /(OPTIONS|DESCRIBE|SETUP|PLAY|TEARDOWN|GET_PARAMETER) (\S+)/.exec(request) || [], cseq = /CSeq: *(\d+)/i.exec(request)?.[1];
        asked.push(method);
        if (method === "OPTIONS") { answer(cseq, "200 OK", "Public: OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN\r\n"); continue; }
        if (login && !request.includes(`Basic ${Buffer.from(login).toString("base64")}`)) { answer(cseq, "401 Unauthorized", 'WWW-Authenticate: Basic realm="camera"\r\n'); continue; }
        if (!new URL(url).pathname.startsWith(path)) { answer(cseq, "404 Not Found"); continue; }
        if (method === "DESCRIBE") { const body = await describe(); answer(cseq, "200 OK", `Content-Base: ${url}/\r\nContent-Type: application/sdp\r\nContent-Length: ${body.length}\r\n`, body); }
        else if (method === "SETUP") {
          const [first] = /interleaved=(\d+)/.exec(request)?.slice(1).map(Number) || [0];
          channels[Number(/track(\d)/.exec(url)[1])] = first;
          answer(cseq, "200 OK", `Transport: RTP/AVP/TCP;unicast;interleaved=${first}-${first + 1}\r\nSession: 1\r\n`);
        } else { answer(cseq, "200 OK", "Session: 1\r\n"); playing ||= method === "PLAY"; }
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => { connections.delete(socket); child?.kill("SIGKILL"); for (const input of inputs) try { input.close(); } catch { /* Never opened. */ } });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `rtsp://${login ? `${login}@` : ""}127.0.0.1:${server.address().port}${path}`, port: server.address().port, asked,
    get viewers() { return connections.size; },
    close: () => new Promise((done) => { for (const socket of connections) socket.destroy(); server.close(done); }),
  };
}
