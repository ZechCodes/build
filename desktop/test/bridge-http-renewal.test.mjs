// A routine access-token refresh keeps the app's bridge connections. Every
// other end of a sign-in still ends them at once.
import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";
import { createBridgeHttp } from "../src/bridge-http.mjs";
import { controlRefreshTimer } from "./helpers/bridge-peer.mjs";
import { BRIDGE, CREDENTIALS, hostedSignIns, HOSTED, LOGOUT } from "./helpers/hosted-sign-ins.mjs";

const T1 = "fixture-access-one";
const T2 = "fixture-access-two";
const T3 = "fixture-access-three";
const manifest = { version: 1, operations: [{
  method: "tasks.list", operationId: "listTasks", verb: "POST", path: "/v1/projects/{project_id}/task-queries",
  pathParams: ["project_id"], queryParams: [], body: "remaining", responseMaxBytes: 1024, scope: "bridge:read",
}] };
const settled = async () => { for (let turn = 0; turn < 20; turn++) await new Promise(setImmediate); };
const isMove = ({ body }) => Boolean(body?.previous_token);
const isDelete = ({ origin, method }) => origin === HOSTED && method === "DELETE";
const offline = () => { throw new TypeError("fetch failed"); };

function app(t, options) {
  const server = hostedSignIns(options);
  const owner = {};
  let auth = { accessToken: T1, generation: 1 };
  const bridge = createBridgeHttp({
    fetch: server.fetch, getAuth: () => auth, isOwnerCurrent: () => true, send() {}, manifest,
  });
  t.after(() => bridge.clear());
  const nextRenewal = controlRefreshTimer(t);
  return {
    server, bridge,
    refreshToken(accessToken = T2, previousToken = auth.accessToken) { auth = { ...auth, accessToken, previousToken }; },
    reject() { auth = null; },
    signOut() {
      const tokens = [auth.accessToken, auth.previousToken].filter(Boolean);
      auth = null;
      return bridge.revoke(tokens);
    },
    discover: () => bridge.discover(owner, BRIDGE),
    async connect() {
      const identity = await bridge.discover(owner, BRIDGE);
      await bridge.open(owner, identity.handle, "1");
      const renewal = await nextRenewal();
      return {
        ...identity,
        family: server.families.get(identity.familyId),
        renew: async () => { renewal(); await settled(); },
        renewed: () => nextRenewal(),
        use: () => bridge.request(owner, identity.handle, "listTasks", { project_id: "p" }),
      };
    },
    open: (identity) => bridge.open(owner, identity.handle, "1"),
  };
}
const closed = { code: "invalid_handle" };

test("a 503 then 404 keeps a live Opening usable past bearer expiry until the issuer recovers", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(performance, "now", () => now);
  const outage = [503, 404, 404];
  const h = app(t, { intercept(request, answer) {
    if (isMove(request) && outage.length) return new Response(null, { status: outage.shift() });
    return answer();
  } });
  const connection = await h.connect();
  const unopened = await h.discover();
  const [original] = h.server.credentials();
  h.refreshToken();
  let renew = connection.renew;
  for (let attempt = 1; attempt <= 4; attempt++) {
    now += 20_000;
    await renew();
    await settled();
    assert.ok(await connection.use());
    assert.equal(h.server.sent(CREDENTIALS).length, attempt);
    if (attempt < 4) renew = await connection.renewed();
  }
  await assert.rejects(h.open(unopened), { code: "unauthorized" });
  const [, , rotated] = h.server.credentials();
  assert.ok(rotated);
  assert.deepEqual(h.server.requests.filter(({ method }) => method === "PATCH")
    .map(({ token }) => token), [original, original, original, rotated]);
  assert.equal(connection.family.token, T2);
  assert.equal(connection.family.revoked, false);
});

test("only the rotation PATCH sees the candidate until the bridge verifies it", async (t) => {
  const pending = Promise.withResolvers();
  let first = true;
  const h = app(t, { intercept(request, answer) {
    if (request.method === "PATCH" && first) {
      first = false;
      return pending.promise;
    }
    return answer();
  } });
  const connection = await h.connect();
  await connection.renew();
  const [original, candidate] = h.server.credentials();
  assert.ok(await connection.use());
  assert.equal(h.server.requests.at(-1).token, original);
  pending.resolve(Response.json({ error: "unavailable", error_code: "unavailable", retryable: true }, { status: 503 }));
  await settled();
  assert.deepEqual(h.server.requests.filter(({ method }) => method === "PATCH")
    .map(({ token }) => token), [candidate, original]);
  assert.ok(await connection.use());
  assert.equal(h.server.requests.at(-1).token, original);
});

test("a refused rotation PATCH ends the Opening without retrying the previous token", async (t) => {
  const h = app(t, { intercept(request, answer) {
    return request.method === "PATCH" ? new Response(null, { status: 401 }) : answer();
  } });
  const connection = await h.connect();
  await connection.renew();
  await assert.rejects(connection.use(), closed);
  assert.equal(h.server.requests.filter(({ method }) => method === "PATCH").length, 1);
});

test("an outage on the retry cannot undo an explicit credential refusal", async (t) => {
  const statuses = [401, 503];
  const h = app(t, { intercept(request, answer) {
    return isMove(request) ? new Response(null, { status: statuses.shift() }) : answer();
  } });
  const connection = await h.connect();
  h.refreshToken();
  await connection.renew();
  await assert.rejects(connection.use(), closed);
  assert.equal(connection.family.revoked, true);
});

test("a refresh moves the connection to the new token and it stays usable", async (t) => {
  const h = app(t);
  const connection = await h.connect();
  h.refreshToken();
  await connection.renew();
  assert.ok(await connection.use());
  assert.equal(connection.family.token, T2);
  assert.deepEqual(h.server.sent(CREDENTIALS), [`POST ${T2} ${T1}`]);
  assert.deepEqual(h.server.sent(LOGOUT), []);
});

test("without a replaced token the request is the one older servers know", async (t) => {
  const h = app(t, { previousTokens: false });
  const connection = await h.connect();
  await connection.renew();
  assert.ok(await connection.use());
  const { body } = h.server.requests.find(({ path }) => CREDENTIALS.test(path));
  assert.deepEqual(Object.keys(body).sort(), ["endpoint_epoch", "family_id"]);
});

test("a server that cannot move sign-ins ends the connection, and a new one works", async (t) => {
  const h = app(t, { previousTokens: false });
  const connection = await h.connect();
  h.refreshToken();
  await connection.renew();
  await assert.rejects(connection.use(), closed);
  assert.equal(connection.family.revoked, true);
  assert.equal(h.server.sent(CREDENTIALS).filter((sent) => sent.startsWith("POST")).length, 1);
  await h.open(await h.discover());
});

test("two connections that renew together both stay up", async (t) => {
  const h = app(t);
  const [first, second] = [await h.connect(), await h.connect()];
  h.refreshToken();
  await Promise.all([first.renew(), second.renew()]);
  assert.ok(await first.use());
  assert.ok(await second.use());
});

test("two connections on one sign-in both stay up, whichever token each request names", async (t) => {
  const held = Promise.withResolvers();
  let holding = true;
  const h = app(t, { async intercept({ path, method }, answer) {
    if (holding && CREDENTIALS.test(path) && method === "POST") { holding = false; await held.promise; }
    return answer();
  } });
  const first = await h.connect();
  // The second connection resumes the same sign-in.
  holding = false;
  const owner = {};
  const shared = await h.bridge.resume(owner, {
    deviceId: "device", origin: BRIDGE, endpointEpoch: "epoch", familyId: first.familyId,
  });
  await h.bridge.open(owner, shared.handle, "1");
  const renewShared = await first.renewed();
  holding = true;
  // The first asks while the app still has the old token, and is overtaken.
  await first.renew();
  h.refreshToken();
  renewShared();
  await settled();
  assert.equal(first.family.token, T2);
  held.resolve();
  await settled();
  assert.ok(await first.use());
  assert.ok(await h.bridge.request(owner, shared.handle, "listTasks", { project_id: "p" }));
  assert.deepEqual(h.server.sent(CREDENTIALS).slice(-3), [`POST ${T1}`, `POST ${T2} ${T1}`, `POST ${T2} ${T1}`]);
});

test("a move whose answer was lost is asked again and keeps the connection", async (t) => {
  let lost = 0;
  const h = app(t, { async intercept(request, answer) {
    const result = answer();
    return isMove(request) && !lost++ ? offline() : result;
  } });
  const connection = await h.connect();
  h.refreshToken();
  await connection.renew();
  assert.ok(await connection.use());
  assert.deepEqual(h.server.sent(CREDENTIALS), [`POST ${T2} ${T1}`, `POST ${T2} ${T1}`]);
});

test("a discovery that spans a refresh keeps its own token and moves later", async (t) => {
  const held = Promise.withResolvers();
  const reached = Promise.withResolvers();
  const h = app(t, { async intercept({ path }, answer) {
    if (path === "/.well-known/build-bridge") { reached.resolve(); await held.promise; }
    return answer();
  } });
  const connecting = h.connect();
  await reached.promise;
  h.refreshToken();
  held.resolve();
  const connection = await connecting;
  assert.deepEqual(h.server.sent(/bridge-discovery/u), [`POST ${T1}`, `POST ${T1}`]);
  assert.equal(connection.family.token, T1);
  await connection.renew();
  assert.ok(await connection.use());
  assert.equal(connection.family.token, T2);
});

test("a silent server gets eight seconds in all, inside the bridge's deadline", async (t) => {
  const h = app(t, { intercept: (request, answer) => (isMove(request) ? new Promise(() => {}) : answer()) });
  const connection = await h.connect();
  h.refreshToken();
  const budgets = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (delay > 2000 && delay < 10_000) {
      budgets.push(delay);
      return schedule(callback, 0, ...args);
    }
    return schedule(callback, delay, ...args);
  });
  await connection.renew();
  await new Promise((resolve) => schedule(resolve, 20));
  await assert.rejects(connection.use(), closed);
  assert.equal(budgets.length, 1, "a timed out request is not sent again");
  assert.ok(budgets[0] <= 8000 && budgets[0] > 7000, String(budgets[0]));
  assert.equal(h.server.sent(CREDENTIALS).filter((sent) => sent.startsWith("POST")).length, 1);
});

test("the second request only gets what the first left of the eight seconds", async (t) => {
  const h = app(t, { intercept: (request, answer) => (isMove(request) ? offline() : answer()) });
  const connection = await h.connect();
  h.refreshToken();
  const budgets = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (delay > 2000 && delay < 10_000) budgets.push(delay);
    return schedule(callback, delay, ...args);
  });
  let time = performance.now();
  t.mock.method(performance, "now", () => (time += 100));
  await connection.renew();
  assert.equal(budgets.length, 2);
  assert.ok(budgets[1] <= budgets[0] - 100, String(budgets));
});

for (const [name, moved] of [["before", false], ["after", true]])
  test(`a move that fails for good ${name} the server made it closes at once, then ends the sign-in with each token`, async (t) => {
    const held = Promise.withResolvers();
    const h = app(t, { async intercept(request, answer) {
      if (isMove(request)) { if (moved) answer(); return offline(); }
      if (isDelete(request)) await held.promise;
      return answer();
    } });
    const connection = await h.connect();
    h.refreshToken();
    await connection.renew();
    // Neither delete has been answered yet.
    await assert.rejects(connection.use(), closed);
    assert.deepEqual(h.server.sent(CREDENTIALS).slice(2), [`DELETE ${T1}`]);
    held.resolve();
    await settled();
    assert.deepEqual(h.server.sent(CREDENTIALS).slice(2), [`DELETE ${T1}`, `DELETE ${T2}`]);
    assert.equal(connection.family.token, moved ? T2 : T1);
    assert.equal(connection.family.revoked, true);
  });

test("an unanswered delete with the old token is retried once, and the new token's is sent regardless", async (t) => {
  const h = app(t, { intercept(request, answer) {
    if (isMove(request)) { answer(); return offline(); }
    return isDelete(request) && request.token === T1 ? offline() : answer();
  } });
  const connection = await h.connect();
  h.refreshToken();
  await connection.renew();
  assert.deepEqual(h.server.sent(CREDENTIALS).slice(2), [`DELETE ${T1}`, `DELETE ${T1}`, `DELETE ${T2}`]);
  assert.equal(connection.family.revoked, true);
});

test("a lost delete and a move that lands late still end at sign-out", async (t) => {
  let land;
  const h = app(t, { intercept(request, answer) {
    if (isMove(request)) { land = answer; return offline(); }
    return isDelete(request) && request.token === T1 ? offline() : answer();
  } });
  const connection = await h.connect();
  h.refreshToken();
  await connection.renew();
  land();
  const credential = h.server.credentials().at(-1);
  assert.equal(connection.family.token, T2);
  assert.equal(h.server.active(credential), true);
  assert.deepEqual(await h.signOut(), { failed: 0 });
  assert.equal(h.server.active(credential), false);
});

for (const [name, order] of [["commits first", ["move", "sign-out"]], ["commits last", ["sign-out", "move"]]])
  test(`signing out during a move ends everything when the move ${name}`, async (t) => {
    let land;
    const h = app(t, { intercept(request, answer) {
      if (!isMove(request)) return answer();
      land = answer;
      return new Promise(() => {});
    } });
    const connection = await h.connect();
    h.refreshToken();
    await connection.renew();
    for (const step of order) {
      if (step === "move") land();
      else await h.signOut();
    }
    await settled();
    await assert.rejects(connection.use(), closed);
    assert.deepEqual(h.server.sent(LOGOUT), [`POST ${T2}`, `POST ${T1}`]);
    assert.ok(h.server.credentials().every((credential) => !h.server.active(credential)));
    assert.equal(h.server.sent(CREDENTIALS).some((sent) => sent.startsWith("DELETE")), false);
  });

test("signing out during a discovery leaves its late sign-in dead", async (t) => {
  const held = Promise.withResolvers();
  const h = app(t, { async intercept({ path }, answer) {
    if (path.endsWith("/complete")) await held.promise;
    return answer();
  } });
  const refused = assert.rejects(h.discover());
  await settled();
  await h.signOut();
  held.resolve();
  await refused;
  await settled();
  assert.deepEqual(h.server.sent(LOGOUT), [`POST ${T1}`]);
  assert.ok(h.server.credentials().every((credential) => !h.server.active(credential)));
});

test("a third token during a move closes everything, even if the second move answers", async (t) => {
  let land;
  const held = Promise.withResolvers();
  const h = app(t, { async intercept(request, answer) {
    if (!isMove(request)) return answer();
    land = answer();
    await held.promise;
    return land;
  } });
  const connection = await h.connect();
  h.refreshToken();
  await connection.renew();
  // The app's rule for a third token: abandon both older ones.
  const ended = h.bridge.revoke([T2, T1]);
  h.refreshToken(T3, undefined);
  held.resolve();
  await ended;
  await settled();
  await assert.rejects(connection.use(), closed);
  assert.equal(connection.family.revoked, true);
  await h.open(await h.discover());
});

test("a sign-in the server rejected cannot be moved", async (t) => {
  const h = app(t);
  const connection = await h.connect();
  h.refreshToken();
  h.reject();
  await connection.renew();
  assert.deepEqual(h.server.sent(CREDENTIALS), []);
  await assert.rejects(connection.use());
});

test("a refused renewal closes the connection after one more try", async (t) => {
  const h = app(t);
  const connection = await h.connect();
  connection.family.revoked = true;
  h.refreshToken();
  await connection.renew();
  await assert.rejects(connection.use(), closed);
  assert.equal(h.server.sent(CREDENTIALS).filter((sent) => sent.startsWith("POST")).length, 2);
});

test("an answer for another sign-in is refused and closes the connection", async (t) => {
  const h = app(t, { async intercept(request, answer) {
    const result = answer();
    if (!isMove(request)) return result;
    return Response.json({ ...await result.json(), family_id: "another" }, { status: 201 });
  } });
  const connection = await h.connect();
  h.refreshToken();
  await connection.renew();
  await assert.rejects(connection.use(), closed);
  assert.equal(connection.family.revoked, true);
});

test("neither access token reaches a bridge, a log or an error", async (t) => {
  const logs = [];
  for (const level of ["log", "info", "warn", "error", "debug"])
    t.mock.method(console, level, (...args) => logs.push(args));
  const unhandled = (error) => logs.push(error);
  process.on("unhandledRejection", unhandled);
  t.after(() => process.off("unhandledRejection", unhandled));
  const failures = [
    () => { throw new TypeError(`failed for ${T1} ${T2}`); },
    () => Response.json({ error: `bad ${T1} ${T2}`, error_code: "refused", retryable: false }, { status: 400 }),
    () => Response.json({ family_id: T1, access_token: T2 }, { status: 201 }),
  ];
  for (const fail of failures) {
    const h = app(t, { intercept: (request, answer) => (request.origin === HOSTED && request.method !== "POST" || isMove(request) ? fail() : answer()) });
    const connection = await h.connect();
    h.refreshToken();
    await connection.renew();
    await connection.use().catch((error) => logs.push(error));
    logs.push(await h.signOut());
    for (const request of h.server.requests.filter(({ origin }) => origin === BRIDGE))
      logs.push(request.token, request.body);
  }
  const written = inspect(logs, { depth: 9 });
  for (const token of [T1, T2]) assert.ok(!written.includes(token));
});
