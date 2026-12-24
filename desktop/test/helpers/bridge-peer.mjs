import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { after, before } from "node:test";
import { WebSocketServer } from "ws";

function throwawayCertificate() {
  const directory = mkdtempSync(join(tmpdir(), "desktop-bridge-tls-"));
  try {
    const key = join(directory, "key.pem");
    const cert = join(directory, "cert.pem");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key,
      "-out", cert, "-days", "1", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost",
    ], { stdio: "ignore" });
    return { key: readFileSync(key), cert: readFileSync(cert, "utf8") };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function recordHttp(request, response, received, respond) {
  const parts = [];
  for await (const part of request) parts.push(part);
  const recorded = {
    method: request.method, url: request.url, headers: request.headers,
    body: Buffer.concat(parts).toString("utf8"),
  };
  received.push(recorded);
  respond(response, recorded);
}

/** Trusts a throwaway localhost certificate for the whole test file. */
export function useBridgePeers() {
  let tls;
  let originalCAs;
  const trust = () => setDefaultCACertificates([...originalCAs, tls.cert]);
  before(() => {
    tls = throwawayCertificate();
    originalCAs = getCACertificates("default");
    trust();
  });
  after(() => setDefaultCACertificates(originalCAs));

  return {
    async withoutTrust(work) {
      setDefaultCACertificates(originalCAs);
      try { return await work(); } finally { trust(); }
    },
    async peer(t, { respond, upgrade } = {}) {
      const requests = [];
      const upgrades = [];
      const server = createServer(tls, (req, res) => void recordHttp(req, res, requests, respond));
      const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
      const sockets = new Set();
      server.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
      });
      server.on("upgrade", (request, socket, head) => {
        upgrades.push({ url: request.url, headers: request.headers, rawHeaders: request.rawHeaders });
        if (upgrade) upgrade(request, socket);
        else wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => {
        for (const socket of sockets) socket.destroy();
        server.close();
        wss.close();
      });
      return { origin: "https://localhost:" + server.address().port, requests, upgrades, wss };
    },
  };
}

export function answerUpgrade(request, socket, { protocols, headers = {} }) {
  const accept = createHash("sha1")
    .update(request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  const response = {
    Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Accept": accept, ...headers,
  };
  const fields = Object.entries(response).map(([name, value]) => name + ": " + value);
  fields.push(...protocols.map((value) => "Sec-WebSocket-Protocol: " + value));
  socket.write(["HTTP/1.1 101 Switching Protocols", ...fields, "", ""].join("\r\n"));
}

/** Returns a function that waits for the next scheduled Opening renewal and
 * hands back a callback that runs it now. */
export function controlRefreshTimer(t) {
  let scheduled = Promise.withResolvers();
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    const timer = schedule(callback, delay, ...args);
    // The 30 s Opening renews about 20 s in, beyond the network timers.
    if (delay > 10_000 && delay <= 20_000) scheduled.resolve(() => {
      clearTimeout(timer);
      callback(...args);
    });
    return timer;
  });
  return async () => {
    const run = await scheduled.promise;
    scheduled = Promise.withResolvers();
    return run;
  };
}
