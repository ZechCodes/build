// Child of the ignored chromium_turn_renewal_soak Rust test. Use a local
// coturn config with successive user=NAME:PASSWORD lines in TURN_SOAK_CONFIG.
// Chromium and the bridge must both select relay candidates on every round.
// No network service except the test TURN server is needed.
import { chromium } from "playwright";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { resolve } from "node:path";

const input = createInterface({ input: process.stdin });
const [line] = await once(input, "line");
const bootstrap = JSON.parse(line);
const duration = Number(process.env.TURN_SOAK_SECONDS ?? 3600);
const legacy = process.env.TURN_SOAK_LEGACY === "1";
const accelerate = !legacy && process.env.TURN_SOAK_FAST === "1" && duration < 120;
const config = readFileSync(process.env.TURN_SOAK_CONFIG, "utf8");
const port = Number(config.match(/^listening-port=(\d+)$/m)[1]);
const logins = [...config.matchAll(/^user=([^:]+):([^\r\n]+)$/gm)].map(([, username, credential]) =>
  ({ urls: [`turn:127.0.0.1:${port}?transport=udp`], username, credential }));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
  args: ["--disable-background-timer-throttling", "--disable-renderer-backgrounding"] });
try {
  const page = await browser.newPage();
  await page.exposeFunction("nominated", (login) => {
    process.stdout.write(JSON.stringify({ login }) + "\n");
  });
  const waiting = new Map();
  let seq = 0;
  await page.exposeFunction("signal", (method, params) => new Promise((resolve) => {
    const id = ++seq;
    waiting.set(id, resolve);
    process.stdout.write(JSON.stringify({ id, method, params }) + "\n");
  }));
  input.on("line", (line) => {
    const { id, candidate, answer, done } = JSON.parse(line);
    if (done) return;
    if (candidate) return void page.evaluate((candidate) => window.push({ type: "rtc.ice", candidate }), candidate);
    waiting.get(id)(answer);
    waiting.delete(id);
  });
  page.on("console", (event) => {
    if (event.text().startsWith("metrics ")) console.error(event.text());
  });
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body: '<script type="importmap">{"imports":{"libsodium-wrappers":"/sodium.js"}}</script>' });
    if (path === "/sodium.js") return route.fulfill({ contentType: "text/javascript", body: "export default window.sodium" });
    if (path === "/transport.js") return route.fulfill({ path: resolve("../transport/js/src/index.js") });
    if (/^\/core\/[a-zA-Z0-9]+\.js$/.test(path)) return route.fulfill({ path: resolve("../spa/src" + path) });
    return route.abort();
  });
  await page.goto("http://localhost/");
  for (const lib of ["libsodium", "libsodium-wrappers"]) {
    await page.addScriptTag({ path: resolve(`../spa/node_modules/${lib}/dist/modules/${lib}.js`) });
  }
  const finished = await page.evaluate(soak, { bootstrap, logins, duration, accelerate, legacy });
  const done = once(input, "line");
  process.stdout.write(JSON.stringify({ finished }) + "\n");
  await done;
} finally {
  await browser.close();
  input.close();
}

async function soak({ bootstrap, logins, duration, accelerate, legacy }) {
  if (accelerate) {
    const timeout = window.setTimeout;
    window.setTimeout = (fn, ms, ...args) => timeout(fn, ms > 350000 && ms < 480000 ? 8000 : ms, ...args);
  }
  const { openPeerLink } = await import("/core/peerLink.js");
  const { openCarrier } = await import("/core/carrier.js");
  const transport = await import("/transport.js");
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let peer, link, failed, requestedAt, login = 0;
  class RelayPeer extends RTCPeerConnection {
    constructor(config) {
      super({ ...config, iceTransportPolicy: "relay" });
      if (peer) throw Error("peer replaced");
      peer = this;
    }
    setConfiguration(config) { super.setConfiguration({ ...config, iceTransportPolicy: "relay" }); }
  }
  const rtc_session_id = crypto.randomUUID();
  const fetchIceServers = async () => {
    if (!logins[login]) throw Error("ran out of local test logins");
    requestedAt = performance.now();
    const iceServers = [logins[login++]];
    if (legacy && login !== 1) throw Error("legacy login renewed");
    return legacy ? iceServers : { iceServers, turn_ttl_s: 600, rtc_session_id };
  };
  let seq = 10000;
  const fail = (error) => { failed ??= error; };
  const senders = new Map();
  function channel(carrier, role, receive) {
    const sessionKeyB64 = bootstrap[role];
    carrier.onClose(() => fail(Error("channel closed")));
    carrier.onEnvelope(async (envelope) => {
      try {
        const { payload } = await transport.decryptEnvelope({ sessionKeyB64, envelope });
        if (receive) return await receive(payload);
        if (Object.hasOwn(payload, "accepted")) return;
        senders.get(payload.id)?.(payload);
        senders.delete(payload.id);
      } catch (error) { fail(error); }
    });
    return async (payload) => carrier.send(await transport.encryptFrame({ sessionKeyB64,
      outerFields: { session_id: "soak-" + role, route_to: "device:dev-1" },
      frameFields: { frame_type: "data", sender: "client", payload } }));
  }
  const rpc = async (send, method = "ping", params = {}) => {
    const id = ++seq;
    const result = new Promise((resolve) => senders.set(id, resolve));
    await send({ id, method, params });
    const reply = await Promise.race([result, sleep(4000).then(() => null)]);
    if (method === "soak.echo" && reply?.ok && reply.result?.data !== params.data) throw Error("corrupt block");
    if (!reply?.ok) throw Error(method + (reply ? " refused" : " stalled"));
    return reply.result;
  };
  let app;
  link = await openPeerLink({ signal: window.signal, fetchIceServers, onPush(fn) { window.push = fn; return () => {}; },
    confirmCarried: async () => { await rpc(app); return true; }, RTCPeerConnectionImpl: RelayPeer });
  link.recovery.subscribe(({ recovering }) => { if (recovering) fail(Error("unexpected recovery")); });
  app = channel(link.app, "app");
  const term = channel(link.term, "term");
  const { createRtcSessionAssets } = await import("/core/rtcSessionAssets.js");
  const downloads = createRtcSessionAssets({ transport, sessionKeyB64: bootstrap.app });
  downloads.carry(link.app);
  downloads.greeted(await rpc(app, "session.hello"));
  for (let i = 0; !downloads.assets && i < 120; i++) await sleep(50);
  if (!downloads.assets) throw Error("asset binding failed");
  const locator = { kind: "file", project_id: bootstrap.project, path: "transfer.bin" };
  let reader, offset = 0, completed = 0, crosses = 0, began;
  const piece = async () => {
    if (!reader) {
      const asset = await downloads.assets.open(locator);
      if (asset.length !== 1600000) throw Error("wrong file size");
      reader = asset.stream.getReader();
      offset = 0;
      began = login;
    }
    const { done, value } = await reader.read();
    if (done) {
      if (offset !== 1600000) throw Error("short asset");
      if (began && rounds > began) crosses++;
      completed++;
      reader = null;
      return;
    }
    for (const byte of value) if (byte !== offset++ % 251) throw Error("corrupt asset at " + offset);
  };
  await rpc(term, "session.hello");
  const voice = link.voiceChannel();
  if (voice.readyState !== "open") await new Promise((resolve) => voice.addEventListener("open", resolve, { once: true }));
  const { attempt } = bootstrap;
  let stream, blocks = 0, written = 0, voiceSeq = 0;
  const sendVoice = (data) => {
    const frame = JSON.stringify({ v: 1, stream, seq: voiceSeq++, ...data });
    return speech({ domain: "voice_frame_v1", attempt, frame }).catch(fail);
  };
  const at = () => Math.round(performance.now());
  const speech = channel(openCarrier({ channel: voice }), "app", async (message) => {
    if (message.domain === "voice_challenge_v1") {
      const { bridge_epoch, challenge, peer } = message;
      await speech({ domain: "voice_proof_v1", role: "voice", device_id: "dev-1", session_id: "soak-app",
        bridge_epoch, attempt, challenge, peer });
    } else if (message.domain === "voice_ping_v1") await speech({ domain: "voice_pong_v1", attempt });
    else if (message.domain === "voice_frame_v1") {
      const frame = JSON.parse(message.frame);
      if (frame.kind === "session.created") {
        stream = frame.stream;
        sendVoice({ kind: "build.clock", id: 0, at: at() });
      } else if (frame.kind === "build.clock") sendVoice({ kind: "build.clock", id: frame.id, at: at() });
    }
    else throw Error("voice ended");
  });
  await speech({ domain: "voice_begin_v1", attempt });
  for (let i = 0; !stream && i < 100; i++) await sleep(50);
  if (!stream) throw failed || Error("voice did not start");
  const heartbeat = setInterval(() => sendVoice({ kind: "heartbeat" }), 2000);
  let lastWrite;
  const timer = setInterval(() => {
    const seq = blocks++;
    // Preserve the marker and embed the absolute ordinal across byte wraps.
    const pcm = new Uint8Array(1920).fill(seq);
    new DataView(pcm.buffer).setUint32(0, seq, true);
    const audio = btoa(String.fromCharCode(...pcm));
    lastWrite = sendVoice({ kind: "input_audio_buffer.append", start: seq * 960, at: at(), audio }).then(() => {
      if (failed) return;
      if (written !== seq) fail(Error("browser write out of order at " + seq));
      written++;
    });
  }, 40);
  const start = performance.now();
  const elapsed = () => (performance.now() - start) / 1000;
  let previous, rounds = 0, worst = 0, calls = 0, sent = 0, report = 0;
  const stats = async () => {
    const reports = [...(await peer.getStats()).values()];
    const selected = reports.find((r) => r.type === "transport" && r.selectedCandidatePairId);
    const pair = reports.find((r) => r.id === selected?.selectedCandidatePairId);
    if (!pair || pair.state !== "succeeded" || !pair.nominated) return;
    const sides = [pair.localCandidateId, pair.remoteCandidateId].map((id) => reports.find((r) => r.id === id));
    if (sides.some((r) => r?.candidateType !== "relay")) throw Error("non-relay path");
    if (!pair.bytesSent || !pair.bytesReceived || pair.id === previous?.id) return;
    const ports = sides.map((r) => r.port);
    // Chromium can briefly nominate old/new before new/new. Count one
    // completed rotation only when both ends have left the previous pair.
    if (rounds === login || ports.some((port) => !port)) return;
    if (previous && ports.some((port, i) => port === previous.ports[i])) return;
    previous = { id: pair.id, ports };
    await window.nominated(++rounds);
    report = 0;
  };
  do {
    if (failed) throw failed;
    const at = performance.now();
    const size = calls % 4 === 0 ? 24 * 1024 : 256;
    await Promise.all([piece(), rpc(app, "soak.echo", { data: calls + "x".repeat(size) }), rpc(term, "soak.echo", { data: calls + "y".repeat(1024) })]);
    worst = Math.max(worst, Math.round(performance.now() - at));
    sent += size;
    calls++;
    await stats();
    if (rounds !== login && performance.now() - requestedAt > 15000) throw Error("missing fresh relay pair");
    if (elapsed() >= report) {
      console.log("metrics " + JSON.stringify({ seconds: Math.round(elapsed()), legacy, login, rounds, blocks, written, completed, crosses, calls, sent, worst }));
      report = elapsed() + 60;
    }
    await sleep(100);
  } while (elapsed() < duration || rounds !== login);
  while (reader) await piece();
  if (login > 1 && !crosses) throw Error("no file crossed a renewal");
  if (!legacy) {
    // Keep this reader alive without granting further credit. Rust will
    // refuse the sign-in and check that the bridge returns its reader slot.
    await piece();
  }
  clearInterval(timer);
  clearInterval(heartbeat);
  await lastWrite;
  if (written !== blocks) throw failed || Error("missing browser writes");
  if (failed) throw failed;
  const minimum = legacy ? 1 : 1 + Math.floor(duration / 460);
  if (rounds < minimum || rounds !== login) throw Error("missing relay pair");
  console.log("metrics " + JSON.stringify({ seconds: Math.round(elapsed()), legacy, login, rounds, blocks, written, completed, crosses, calls, sent, worst }));
  return blocks;
}
