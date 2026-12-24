import { randomUUID } from "node:crypto";

export const HOSTED = "https://getbuild.ing";
export const BRIDGE = "https://bridge.test";

const seconds = () => Math.floor(Date.now() / 1000);
export const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json" },
});

const listTasks = {
  resource_manifest_version: 1, operation_ids: ["listTasks"], terminal: "webrtc", durable_events: false,
};

/** The hosted server's rules for bridge sign-ins, and a bridge that asks it
 * about every credential. `previousTokens: false` is a server from before the
 * app could prove a replaced token.
 *
 * `intercept(request, answer)` may delay, drop or replace one answer; calling
 * `answer()` is what makes the server act. */
export function hostedSignIns({ previousTokens = true, mintSeconds = 50, transport = listTasks, intercept = (_request, answer) => answer() } = {}) {
  const families = new Map();
  const credentials = new Map();
  const loggedOut = new Set();
  const requests = [];
  const refuse = (status = 401) => new Response(null, { status });

  function issue(family) {
    const access_token = "fixture-device-" + randomUUID();
    credentials.set(access_token, family);
    return json({
      issuer: HOSTED, account_id: "account", device_id: "device", origin: BRIDGE,
      endpoint_epoch: "epoch", family_id: family.id, access_token,
      expires_at: seconds() + mintSeconds, scope: "bridge:read bridge:write",
    }, 201);
  }
  function renew({ token, body }) {
    if (!previousTokens && "previous_token" in body) return refuse(400);
    const family = families.get(body.family_id);
    if (!family || family.revoked || loggedOut.has(token) || loggedOut.has(body.previous_token)) return refuse();
    if (family.token !== token && family.token !== body.previous_token) return refuse();
    family.token = token;
    return issue(family);
  }
  function revoke({ token, path }) {
    const family = families.get(path.split("/").at(-1));
    if (family?.token !== token) return refuse();
    family.revoked = true;
    return new Response(null, { status: 204 });
  }
  function logout({ token }) {
    loggedOut.add(token);
    for (const family of families.values()) if (family.token === token) family.revoked = true;
    return new Response(null, { status: 204 });
  }
  function discover({ token }) {
    if (loggedOut.has(token)) return refuse();
    const family = { id: randomUUID(), token, revoked: false };
    families.set(family.id, family);
    return issue(family);
  }
  function hosted(request) {
    if (request.path.endsWith("/challenges")) return json({
      challenge_id: "challenge", nonce: "n".repeat(32), issuer: HOSTED, expires_at: seconds() + 60,
    });
    if (request.path.endsWith("/complete")) return discover(request);
    if (request.path.endsWith("/logout")) return logout(request);
    return request.method === "DELETE" ? revoke(request) : renew(request);
  }
  const active = (credential) => credentials.has(credential) && !credentials.get(credential).revoked;
  function bridge({ path, method, token }) {
    if (path === "/.well-known/build-bridge") return json({ proof: "fixture-proof" });
    if (!active(token)) return refuse();
    if (path.startsWith("/v1/sessions") && method !== "DELETE") return json({
      session_id: "session", opening_generation: "generation",
      grant_expires_at: new Date(Date.now() + 30_000).toISOString(),
      greeting: { capabilities: [], bridge_epoch: "epoch" },
      transport,
    });
    return method === "DELETE" ? new Response(null, { status: 204 }) : json({ result: { tasks: [] } });
  }

  async function fetch(url, { method, headers, body, signal }) {
    const { origin, pathname: path } = new URL(url);
    const request = {
      origin, path, method, signal, body: body && JSON.parse(body),
      token: headers.Authorization?.replace("Bearer ", ""),
    };
    requests.push(request);
    return intercept(request, () => (origin === HOSTED ? hosted(request) : bridge(request)));
  }
  return {
    fetch, requests, families, active,
    credentials: () => [...credentials.keys()],
    /** What reached one kind of hosted route, as "METHOD token" plus the proof of a replaced token. */
    sent: (match) => requests.filter(({ origin, path }) => origin === HOSTED && match.test(path))
      .map(({ method, token, body }) => [method, token, body?.previous_token].filter(Boolean).join(" ")),
  };
}

export const CREDENTIALS = /\/http-credentials/u;
export const LOGOUT = /\/logout$/u;
