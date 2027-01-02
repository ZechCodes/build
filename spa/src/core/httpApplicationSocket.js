import { httpFailure } from "./httpEndpoint.js";

export const APPLICATION_PROTOCOL = "build.events.v2";
const MAX_QUEUED_BYTES = 1024 * 1024;
const MAX_QUEUED_FRAMES = 128;
const PROBE_TIMEOUT_MS = 5000;
const HEARTBEAT_TIMEOUT_MS = 20000;
const handle = (value) => typeof value === "string" && value.length > 0 && value.length <= 128;

export function openApplicationSocket({ url, ticket, createWebSocket, signal, accept, lost, current, onHello = () => {} }) {
  try {
    return new ApplicationSocket(createWebSocket(url, [APPLICATION_PROTOCOL, `ticket.${ticket}`]), {
      signal, accept, lost, current, onHello,
    }).ready;
  } catch {
    return Promise.reject(httpFailure("upgrade_unavailable"));
  }
}

class ApplicationSocket {
  constructor(wire, { signal, accept, lost, current, onHello }) {
    this.wire = wire;
    this.signal = signal;
    this.accept = accept;
    this.lost = lost;
    this.onHello = onHello;
    this.current = current;
    this.page = globalThis.document;
    this.window = globalThis.window;
    this.queued = Promise.resolve();
    this.bytes = 0;
    this.count = 0;
    this.ready = new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject; });
    this.listen();
  }

  listen() {
    const open = () => {
      this.opened = true;
      if (this.wire.protocol !== APPLICATION_PROTOCOL) this.end(httpFailure("protocol"));
    };
    const close = () => this.end(httpFailure(this.opened ? "stream_reset" : "upgrade_unavailable"));
    const abort = () => this.end(this.signal.reason || httpFailure("scope_ended"), false);
    const message = (event) => this.enqueue(event.data);
    const wake = () => this.probe();
    this.detach = () => {
      this.wire.removeEventListener("open", open);
      this.wire.removeEventListener("error", close);
      this.wire.removeEventListener("close", close);
      this.wire.removeEventListener("message", message);
      this.signal.removeEventListener("abort", abort);
      this.page?.removeEventListener("visibilitychange", wake);
      this.window?.removeEventListener("online", wake);
      this.window?.removeEventListener("pageshow", wake);
    };
    this.wire.addEventListener("open", open);
    this.wire.addEventListener("error", close);
    this.wire.addEventListener("close", close);
    this.wire.addEventListener("message", message);
    this.signal.addEventListener("abort", abort, { once: true });
    this.page?.addEventListener("visibilitychange", wake);
    this.window?.addEventListener("online", wake);
    this.window?.addEventListener("pageshow", wake);
    if (this.signal.aborted) abort();
  }

  enqueue(text) {
    if (typeof text !== "string" || text.length > MAX_QUEUED_BYTES) return this.end(httpFailure("protocol"));
    const size = new TextEncoder().encode(text).byteLength;
    this.bytes += size;
    this.count += 1;
    if (this.count > MAX_QUEUED_FRAMES || this.bytes > MAX_QUEUED_BYTES) return this.end(httpFailure("stream_reset"));
    this.queued = this.queued.then(() => this.take(JSON.parse(text)))
      .catch(() => this.end(httpFailure("protocol"))).finally(() => { this.bytes -= size; this.count -= 1; });
  }

  async take(frame) {
    if (this.closed || !this.current()) return;
    if (!this.hello) return this.start(frame);
    this.armIdle();
    switch (frame?.type) {
      case "hello": return this.end(httpFailure("protocol"));
      case "reset": return this.end(httpFailure("stream_reset"));
      case "ping": return this.reply(frame);
      case "pong": return this.pong(frame);
      default: return this.accept(frame);
    }
  }

  async start(frame) {
    if (frame?.type !== "hello" || !handle(frame.binding) || !handle(frame.database_id)) return this.end(httpFailure("protocol"));
    await this.onHello(frame);
    if (this.closed) return;
    this.hello = frame;
    this.armIdle();
    this.resolve({ binding: frame.binding, databaseId: frame.database_id, carriedData: frame.changed_data === true,
      kind: "websocket", close: () => this.end(httpFailure("scope_ended"), false) });
  }

  reply(frame) {
    if (!handle(frame.nonce)) return this.end(httpFailure("protocol"));
    this.wire.send(JSON.stringify({ type: "pong", nonce: frame.nonce }));
  }

  pong(frame) {
    if (frame.nonce !== this.pendingProbe) return;
    this.pendingProbe = null;
    clearTimeout(this.probeTimer);
  }

  probe() {
    if (this.page?.visibilityState === "hidden" || !this.hello || this.closed || this.pendingProbe) return;
    this.pendingProbe = crypto.randomUUID();
    try {
      this.wire.send(JSON.stringify({ type: "ping", nonce: this.pendingProbe }));
      this.probeTimer = setTimeout(() => this.end(httpFailure("stream_reset")), PROBE_TIMEOUT_MS);
    } catch { this.end(httpFailure("stream_reset")); }
  }

  armIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.end(httpFailure("stream_reset")), HEARTBEAT_TIMEOUT_MS);
  }

  end(error, report = true) {
    if (this.closed) return;
    this.closed = true;
    this.detach();
    clearTimeout(this.idleTimer);
    clearTimeout(this.probeTimer);
    this.wire.close();
    if (!this.hello) this.reject(error);
    else if (report && this.current()) this.lost(error);
  }
}
