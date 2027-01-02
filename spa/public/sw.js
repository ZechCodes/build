// Build push worker — deliberately tiny and cache-free, and self-contained: a
// service worker cannot import the app's modules, so the few helpers it shares
// with src/pushKeys.js (the IndexedDB layout, the subscription id) are written
// out again here and held together by test/pushSealed.test.js.
//
// Sealed push content (#200, planning/v2/Push Content Security Checklist.md).
// A push carries cleartext metadata (`task_id`, `kind`, `url`) and may carry a
// `sealed` blob encrypted to this subscription's notification key. The API and
// push service forward the sealed content as ciphertext. The worker opens it
// with the non-extractable private key kept in this browser's IndexedDB.
//
// The ECIES seal uses an ephemeral sender key. Anyone with the notification
// public key can seal a blob that opens. The browser registers the public key
// over an authenticated bridge connection (`push.registerKey`). On an HTTPS
// path, a TLS terminator can see the registered public key. The worker accepts
// a sealed URL only if it starts with /app/#/, keeping navigation in the app.
//
// Anything that does not open cleanly shows the #191 generic copy for the
// kind: no subscription, no key, a bad tag, a stale or future `iat`, a nonce
// already seen, malformed plaintext, or a payload with no `sealed` at all (an
// old bridge). Failures log a reason code at debug level and never content.
// A push fires only for what adds to the unread counter (#191): an agent's
// conversation (`agent`) or a watched task (`task`).
//
// The only fetch handler serves a single-use, local streamed download and the
// videos the page plays from its bridge. All application resources continue
// straight to the network, and nothing is cached.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

// Kind → the generic line shown on the notification. Unknown kinds fall back to
// the agent copy, so a new bridge kind never renders blank.
const KIND_BODY = {
  agent: "An agent needs you",
  task: "New activity on a task",
};

const NOTIFICATION_ICON = "/app/static/icon-192.png";

// The TTL the api sets on every push: skriftapp/buildapp/web_push.py
// PUSH_TTL_SECONDS. test/pushSealed.test.js holds the two equal.
const PUSH_TTL_SECONDS = 0;
const CLOCK_SKEW_SECONDS = 300;
// Nonces are remembered for as long as a blob carrying one could still pass
// the freshness check: its iat may be up to one skew ahead of the clock that
// saw it, and it stays acceptable one TTL and one skew after its iat.
const SEEN_WINDOW_MS = (PUSH_TTL_SECONDS + 2 * CLOCK_SKEW_SECONDS) * 1000;
const SEEN_CAP = 256;

const SEAL_INFO = "build-push-v1";
const SEAL_VERSION = 0x01;
const POINT_BYTES = 65;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const APP_LINK_PREFIX = "/app/#/";
const OPEN_MESSAGE = "build.push.open";

// The IndexedDB the app writes the notification key into (src/pushKeys.js).
const PUSH_DB_NAME = "build-push";
const PUSH_DB_VERSION = 1;
const KEYS_STORE = "keys";
const SEEN_STORE = "seen";

function bodyForKind(kind) {
  return KIND_BODY[kind] || KIND_BODY.agent;
}

// ---- encoding ------------------------------------------------------------------

function b64uEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64uDecode(text) {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new SealFailure("malformed");
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function concatBytes(...parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const utf8 = (text) => new TextEncoder().encode(text);

/** sid = b64u(SHA-256(push endpoint)), the only name the api and bridges use. */
async function subscriptionId(endpoint) {
  return b64uEncode(new Uint8Array(await self.crypto.subtle.digest("SHA-256", utf8(endpoint))));
}

/** A failure with a reason code — the only thing ever logged about it. */
class SealFailure extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

// ---- IndexedDB -----------------------------------------------------------------

function upgradePushDb(db) {
  if (!db.objectStoreNames.contains(KEYS_STORE)) db.createObjectStore(KEYS_STORE, { keyPath: "sid" });
  if (!db.objectStoreNames.contains(SEEN_STORE)) db.createObjectStore(SEEN_STORE, { keyPath: "nonce" });
}

function openPushDb() {
  return new Promise((resolve, reject) => {
    const request = self.indexedDB.open(PUSH_DB_NAME, PUSH_DB_VERSION);
    request.onupgradeneeded = () => upgradePushDb(request.result);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function readKey(db, sid) {
  return new Promise((resolve, reject) => {
    const request = db.transaction(KEYS_STORE, "readonly").objectStore(KEYS_STORE).get(sid);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
}

/** Drop what is older than the window, then the oldest past the cap. */
function pruneSeen(store, rows, nowMs) {
  const kept = [];
  for (const row of rows) {
    if (nowMs - row.seenAt > SEEN_WINDOW_MS) store.delete(row.nonce);
    else kept.push(row);
  }
  kept.sort((a, b) => a.seenAt - b.seenAt);
  while (kept.length > SEEN_CAP) store.delete(kept.shift().nonce);
  return kept;
}

/** Record a nonce in one transaction; false if it was already seen. No
 *  ordering check: several bridges with skewed clocks share one sid. */
function admitNonce(db, nonce, nowMs) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SEEN_STORE, "readwrite");
    const store = tx.objectStore(SEEN_STORE);
    let admitted = false;
    const all = store.getAll();
    all.onsuccess = () => {
      if (all.result.some((row) => row.nonce === nonce)) return;
      admitted = true;
      pruneSeen(store, [...all.result, { nonce, seenAt: nowMs }], nowMs);
      store.put({ nonce, seenAt: nowMs });
    };
    tx.oncomplete = () => resolve(admitted);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

// ---- opening a sealed blob -------------------------------------------------------

function splitBlob(bytes) {
  if (bytes.length < 1 + POINT_BYTES + NONCE_BYTES + TAG_BYTES || bytes[0] !== SEAL_VERSION) {
    throw new SealFailure("malformed");
  }
  return {
    epk: bytes.slice(1, 1 + POINT_BYTES),
    nonce: bytes.slice(1 + POINT_BYTES, 1 + POINT_BYTES + NONCE_BYTES),
    ciphertext: bytes.slice(1 + POINT_BYTES + NONCE_BYTES),
  };
}

const aadFor = (sid, kind, entityId) => utf8(`${SEAL_INFO}\0${sid}\0${kind}\0${entityId}`);

async function decryptBlob(key, blob, aad) {
  const subtle = self.crypto.subtle;
  const ecdh = { name: "ECDH", namedCurve: "P-256" };
  const ephemeral = await subtle.importKey("raw", blob.epk, ecdh, false, []);
  const shared = await subtle.deriveBits({ name: "ECDH", public: ephemeral }, key.privateKey, 256);
  const ikm = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const info = concatBytes(utf8(SEAL_INFO), blob.epk, new Uint8Array(key.publicKey));
  const aes = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
  try {
    const params = { name: "AES-GCM", iv: blob.nonce, additionalData: aad, tagLength: TAG_BYTES * 8 };
    return new Uint8Array(await subtle.decrypt(params, aes, blob.ciphertext));
  } catch {
    throw new SealFailure("tag");
  }
}

function parseMessage(plaintext) {
  let message;
  try {
    message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
  } catch {
    throw new SealFailure("malformed");
  }
  const valid = message && (message.v === 1 || message.v === 2 && Boolean(message.space_id)) && typeof message.title === "string"
    && typeof message.body === "string" && typeof message.iat === "number" && Number.isFinite(message.iat);
  if (!valid) throw new SealFailure("malformed");
  return message;
}

function checkFresh(iat, nowMs) {
  const now = nowMs / 1000;
  if (iat < now - (PUSH_TTL_SECONDS + CLOCK_SKEW_SECONDS)) throw new SealFailure("stale");
  if (iat > now + CLOCK_SKEW_SECONDS) throw new SealFailure("future");
}

/** The cleartext the AAD binds: never trusted for anything but that. */
function sealedFields(payload) {
  const fields = payload && typeof payload.sealed === "string" ? payload : null;
  if (!fields) throw new SealFailure("unsealed");
  if (typeof fields.kind !== "string" || typeof fields.task_id !== "string") throw new SealFailure("malformed");
  return { blob: fields.sealed, kind: fields.kind, entityId: fields.task_id };
}

/** Open the payload's sealed blob with this browser's own key, or throw. The
 *  sid is computed from this worker's own subscription, never read off the
 *  payload. */
async function openSealed(payload) {
  const fields = sealedFields(payload);
  const subscription = await self.registration.pushManager.getSubscription();
  if (!subscription) throw new SealFailure("no-subscription");
  const sid = await subscriptionId(subscription.endpoint);
  const db = await openPushDb();
  try {
    const key = await readKey(db, sid);
    if (!key) throw new SealFailure("no-key");
    const blob = splitBlob(b64uDecode(fields.blob));
    const message = parseMessage(await decryptBlob(key, blob, aadFor(sid, fields.kind, fields.entityId)));
    checkFresh(message.iat, Date.now());
    if (!(await admitNonce(db, b64uEncode(blob.nonce), Date.now()))) throw new SealFailure("replay");
    return message;
  } finally {
    db.close();
  }
}

function fellBack(error) {
  console.debug("sw: push shown with the generic copy", error instanceof SealFailure ? error.code : "error");
  return null;
}

// ---- the notification ------------------------------------------------------------

function readPayload(event) {
  try {
    return event.data ? event.data.json() : null;
  } catch {
    return null; // Not JSON — render the generic notification anyway.
  }
}

// Only a same-origin absolute path is a safe deep link. Reject a
// protocol-relative "//host/path" (a buggy payload) — it is cross-origin and
// would navigate away from the app; fall back to the app root.
function cleartextUrl(payload) {
  const url = payload && payload.url;
  return typeof url === "string" && url.startsWith("/") && !url.startsWith("//") ? url : "/app/";
}

function cleartextOf(payload) {
  return {
    url: cleartextUrl(payload),
    kind: payload && typeof payload.kind === "string" ? payload.kind : "agent",
    taskId: payload && typeof payload.task_id === "string" ? payload.task_id : "",
  };
}

const silentWindow = Symbol("silent window");

function windowChoice(client) {
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel();
    const finish = choice => {
      clearTimeout(timer);
      port1.close();
      resolve(choice);
    };
    const timer = setTimeout(() => finish(silentWindow), 700);
    port1.onmessage = event => finish(event.data);
    client.postMessage({ type: "build.spaces.query" }, [port2]);
  });
}

function matchesChoice(choice, message) {
  if (!choice?.account || choice.locked) return false;
  if (message.v === 2 && !message.account_id) return false;
  if (message.account_id && choice.account !== message.account_id) return false;
  if (message.space_id) return choice.openId === message.space_id;
  return choice.defaultOnly && choice.openId === "default";
}

async function lastChoice() {
  const db = await openPushDb();
  try { return await readKey(db, "spaces:last"); }
  finally { db.close(); }
}

async function canShowWords(message) {
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const windows = clients.filter(client => new URL(client.url).pathname.startsWith("/app"));
  if (!windows.length) return matchesChoice(await lastChoice(), message);
  let fallback;
  const answers = await Promise.all(windows.map(async client => {
    const choice = await windowChoice(client);
    if (choice !== silentWindow) return choice;
    if (client.visibilityState !== "hidden") return null;
    // A suspended phone can be listed long after it stopped running JS.
    fallback ??= lastChoice();
    return fallback;
  }));
  return answers.every(choice => matchesChoice(choice, message) && choice.account === answers[0].account);
}

async function showPush(event) {
  const payload = readPayload(event);
  const meta = cleartextOf(payload);
  const opened = await openSealed(payload).catch(fellBack);
  const showWords = opened && await canShowWords(opened).catch(() => false);
  const sealedUrl = opened && typeof opened.url === "string" && opened.url.startsWith(APP_LINK_PREFIX);
  // tag=task_id so repeated pushes for the same entity collapse into one
  // notification instead of stacking; a payload without an id falls back to a
  // single shared tag.
  const tag = meta.taskId ? `build-task-${meta.taskId}` : "build-attention";
  return self.registration.showNotification(showWords ? opened.title : "Build", {
    body: showWords ? opened.body : bodyForKind(meta.kind),
    icon: NOTIFICATION_ICON,
    tag,
    renotify: true,
    data: { url: sealedUrl ? opened.url : meta.url },
  });
}

self.addEventListener("push", (event) => {
  event.waitUntil(showPush(event));
});

/** Ask an open app window to route to the link itself (src/push.js), which
 *  opens the chat without a reload. False when the message cannot be sent. */
function tellApp(client, url) {
  try {
    client.postMessage({ type: OPEN_MESSAGE, url });
    return true;
  } catch {
    return false;
  }
}

async function navigateOrOpen(client, url) {
  if (!("navigate" in client)) return client;
  try {
    return await client.navigate(url);
  } catch (err) {
    // navigate() rejects for an uncontrolled window (shift-reload, mid-update)
    // or a malformed deep link. Don't swallow it silently: log it and open a
    // fresh window on the target so the click still lands there.
    console.warn("sw: deep-link navigate failed; opening a new window", err);
    return self.clients.openWindow(url);
  }
}

// A link inside the app is marked as a notification open (#200): the app lands
// that one open on the latest message, then drops the mark from the URL
// (src/core/router.js `takePushOpenMark`), so a reload lands on the unread line.
const PUSH_OPEN_MARK = "from=push";

function markedAsPushOpen(url) {
  if (!url.startsWith(APP_LINK_PREFIX)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${PUSH_OPEN_MARK}`;
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = markedAsPushOpen((event.notification.data && event.notification.data.url) || "/app/");
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      const existing = windows.find((w) => new URL(w.url).pathname.startsWith("/app"));
      // No window: a cold start, where the router reads the hash at boot.
      if (!existing) return self.clients.openWindow(url);
      // Focus the open app and steer it to the deep link so the click always
      // lands on the right place, not just whatever was last open.
      await existing.focus();
      if (tellApp(existing, url)) return existing;
      return navigateOrOpen(existing, url);
    })(),
  );
});

// Stream an explicitly requested save from the app directly to the download
// manager. Each port serves one unguessable, short-lived URL. The page owns
// the authenticated RPCs. The worker never learns their scope or disk paths.
const downloads = new Map();
self.addEventListener("message", ({ data, ports, source }) => {
  if (data?.type !== "build.download" || !ports[0] || !source?.url?.startsWith(self.registration.scope)) return;
  if (!Number.isSafeInteger(data.size) || data.size < 1 || typeof data.name !== "string") return;
  const id = crypto.randomUUID();
  const expiry = setTimeout(() => {
    downloads.delete(id);
    ports[0].close();
  }, 20_000);
  downloads.set(id, { port: ports[0], name: data.name, size: data.size, expiry });
  ports[0].postMessage({ ready: id });
});

function downloadResponse({ port, size, name }) {
  const body = new ReadableStream({
    pull(controller) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          port.close();
          reject(new Error("Download interrupted"));
        }, 120_000);
        port.onmessage = ({ data }) => {
          clearTimeout(timer);
          if (!(data instanceof Uint8Array) || !data.length || data.length > size) {
            port.close();
            reject(new Error("Download incomplete"));
            return;
          }
          size -= data.length;
          controller.enqueue(data);
          if (size === 0) {
            controller.close();
            port.postMessage("done");
            port.close();
          }
          resolve();
        };
        port.postMessage("pull");
      });
    },
    cancel() {
      port.postMessage("cancel");
      port.close();
    },
  });
  const filename = encodeURIComponent(name).replace(/['()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16));
  return new Response(body, { headers: {
    "Content-Type": "application/octet-stream",
    "Content-Length": String(size),
    "Content-Disposition": `attachment; filename*=UTF-8''${filename}`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "same-origin",
  } });
}

// A video the page plays from its bridge (src/core/mediaStream.js). The page
// that asked reads the bytes with its own authority and answers over a port.
// Nothing is kept here, so a restarted worker carries on where it was.
const MEDIA_PREFIX = self.registration.scope + ".media/";
// `bytes=-10` asks for the last ten: its start is counted back from the end.
const MEDIA_RANGE = /^bytes=(-[1-9]\d*$|\d+(?=-))-?(\d*)$/;
const MEDIA_MIME = /^(?:audio|video)\/[\w.+-]+$/;
const PLAYER_DESTINATIONS = new Set(["", "audio", "video"]);

self.addEventListener("message", ({ data, ports }) => {
  if (data?.type === "media") ports[0]?.postMessage("ready");
});

const mediaRefusal = (status, headers) => new Response(null, { status, headers });

function askPage(client, wanted, signal) {
  const { port1, port2 } = new MessageChannel();
  return new Promise((resolve) => {
    port1.onmessage = ({ data }) => resolve(data);
    signal.addEventListener("abort", () => {
      port1.postMessage("cancel");
      resolve({ status: 410 });
    });
    client.postMessage({ type: "media", ...wanted }, [port2]);
  }).finally(() => port1.close());
}

function partResponse({ mime, size, start, bytes }) {
  if (!(bytes instanceof Uint8Array) || !bytes.length) return mediaRefusal(502);
  return new Response(bytes, { status: 206, headers: {
    "Content-Type": MEDIA_MIME.test(mime) ? mime : "application/octet-stream",
    "Content-Length": String(bytes.length),
    "Content-Range": `bytes ${start}-${start + bytes.length - 1}/${size}`,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "same-origin",
  } });
}

async function mediaResponse({ request, clientId }) {
  const [, start, last] = MEDIA_RANGE.exec(request.headers.get("Range") || "") || [];
  const client = clientId && await self.clients.get(clientId);
  if (!client || start === undefined) return mediaRefusal(410);
  const answer = await askPage(client, {
    id: request.url.slice(MEDIA_PREFIX.length), start: Number(start), end: last ? Number(last) + 1 : undefined,
  }, request.signal);
  if (answer.status === 416) return mediaRefusal(416, { "Content-Range": `bytes */${answer.size}` });
  return answer.status === 206 ? partResponse(answer) : mediaRefusal(answer.status);
}

const isPlayer = ({ method, mode, destination }) => method === "GET" && mode !== "navigate" && PLAYER_DESTINATIONS.has(destination);

self.addEventListener("fetch", (event) => {
  if (!event.request.url.startsWith(MEDIA_PREFIX)) return;
  event.respondWith(isPlayer(event.request) ? mediaResponse(event) : mediaRefusal(event.request.mode === "navigate" ? 204 : 410));
});

self.addEventListener("fetch", (event) => {
  const prefix = self.registration.scope + ".download/";
  const { request } = event;
  if (!request.url.startsWith(prefix)) return;
  const id = request.url.slice(prefix.length);
  const pending = downloads.get(id);
  if (!pending || request.method !== "GET" || request.destination !== "document") {
    event.respondWith(new Response(null, { status: request.mode === "navigate" ? 204 : 410 }));
    return;
  }
  downloads.delete(id);
  clearTimeout(pending.expiry);
  event.respondWith(downloadResponse(pending));
});
