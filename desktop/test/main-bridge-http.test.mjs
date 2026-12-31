import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  launch,
  response,
  tokens,
  flush,
} from "./helpers/main-auth-harness.mjs";
import manifest from "../src/bridge-http-resources.json" with { type: "json" };
import { BRIDGE, CREDENTIALS, hostedSignIns, LOGOUT } from "./helpers/hosted-sign-ins.mjs";

function bridgeFetch(requests, offline = false) {
  return async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("/api/bridge-http/logout")) {
      if (offline) throw new Error("offline");
      return new Response(null, { status: 204 });
    }
    return new Response(
      JSON.stringify({
        issuer: "https://getbuild.ing",
        account_id: "account",
        device_id: "device",
        origin: "https://bridge.test",
        endpoint_epoch: "epoch",
        family_id: "family",
        access_token: "fixture-device-token",
        expires_at: Math.floor(Date.now() / 1000) + 300,
        scope: "bridge:read bridge:write",
      }),
    );
  };
}
const resume = {
  deviceId: "device",
  origin: "https://bridge.test",
  endpointEpoch: "epoch",
  familyId: "family",
};
function invoke(h, method, args) {
  const contents = h.calls.windows.at(-1).webContents;
  return h.calls.ipc.get("build:bridge-http")(
    { sender: contents, senderFrame: contents.mainFrame },
    method,
    args,
  );
}

function guardWindowContents(window) {
  const contents = window.webContents;
  Object.defineProperty(window, "webContents", {
    get() {
      if (window.isDestroyed()) throw new TypeError("Object has been destroyed");
      return contents;
    },
  });
  return contents;
}

test("main installs only the sandboxed typed preload", async (t) => {
  const h = await launch(t, { bridgeFetch: bridgeFetch([]) });
  assert.equal(
    h.calls.windows[0].options.webPreferences.preload,
    fileURLToPath(new URL("../src/preload.cjs", import.meta.url)),
  );
});

const issued = ["initial", "replacement", "third"];
/** The app signed in with one bridge connection, against the hosted server's rules. */
async function connected(t, options = {}) {
  const server = hostedSignIns({ transport: manifest.transport });
  const h = await launch(t, {
    bridgeFetch: server.fetch,
    fetch: (count) => response(tokens(issued[count - 1])),
    ...options,
  });
  const connect = async () => {
    const { value } = await invoke(h, "discover", [BRIDGE]);
    return {
      family: server.families.get(value.familyId),
      open: async () => (await invoke(h, "open", [value.handle, "1"])).ok,
    };
  };
  return { ...h, server, connect, connection: await connect() };
}
const rejectSignIn = (h) => h.calls.responseHeaders({
  url: "https://getbuild.ing/app/desktop", statusCode: 401, resourceType: "mainFrame",
  webContentsId: h.calls.windows[0].webContents.id,
}, () => {});

test("a routine refresh keeps the bridge connections", async (t) => {
  const h = await connected(t);
  await h.refreshTokens();
  await flush();
  assert.equal(h.header(), "Bearer fixture-access-replacement");
  assert.equal(await h.connection.open(), true);
  assert.deepEqual(h.server.sent(LOGOUT), []);
});

test("a connection renewed after a routine refresh moves to the new token", async (t) => {
  const h = await connected(t);
  assert.equal(await h.connection.open(), true);
  await h.refreshTokens();
  // The 30 s Opening renews ten seconds before it ends.
  t.mock.timers.tick(20_000);
  await flush();
  assert.equal(h.connection.family.token, "fixture-access-replacement");
  assert.equal(h.connection.family.revoked, false);
  assert.deepEqual(h.server.sent(CREDENTIALS), [
    "POST fixture-access-replacement fixture-access-initial",
  ]);
});

test("WebRTC-only sign-out logs out both live tokens without any HTTP bridge use", async (t) => {
  const server = hostedSignIns();
  const markers = [];
  const h = await launch(t, {
    bridgeFetch: (url, options) => {
      markers.push(options.headers["X-Build-Sign-Out"]);
      return server.fetch(url, options);
    },
    fetch: (count) => response(tokens(issued[count - 1])),
  });
  await h.refreshTokens();
  assert.deepEqual(server.requests, []);
  await h.signOut().click();
  assert.deepEqual(markers, ["1", "1"]);
  assert.deepEqual(server.sent(/^\/api\/bridge-http\/logout$/u), [
    "POST fixture-access-replacement", "POST fixture-access-initial",
  ]);
  assert.equal(h.calls.quit, 1);
});

test("signing out after a refresh logs out both tokens", async (t) => {
  const h = await connected(t);
  await h.refreshTokens();
  await h.signOut().click();
  await flush();
  assert.deepEqual(h.server.sent(LOGOUT), [
    "POST fixture-access-replacement", "POST fixture-access-initial",
  ]);
  assert.equal(h.connection.family.revoked, true);
});

test("a second refresh while the first token is still live closes the connections", async (t) => {
  const h = await connected(t);
  await h.refreshTokens();
  await h.refreshTokens();
  await flush();
  assert.equal(h.header(), "Bearer fixture-access-third");
  assert.equal(await h.connection.open(), false);
  assert.deepEqual(h.server.sent(LOGOUT), [
    "POST fixture-access-replacement", "POST fixture-access-initial",
  ]);
  assert.equal(await (await h.connect()).open(), true);
});

test("a refresh that finishes after the old token expired closes the connections", async (t) => {
  const h = await connected(t);
  const later = Date.now() + 900_000;
  t.mock.method(Date, "now", () => later);
  await h.refreshTokens();
  await flush();
  assert.equal(await h.connection.open(), false);
  assert.deepEqual(h.server.sent(LOGOUT), ["POST fixture-access-initial"]);
});

test("a rejected sign-in that joins a scheduled refresh closes the connections", async (t) => {
  const answer = Promise.withResolvers();
  const h = await connected(t, {
    fetch: (count) => (count === 1 ? response(tokens("initial")) : answer.promise),
  });
  const scheduled = h.refreshTokens();
  rejectSignIn(h);
  answer.resolve(response(tokens("replacement")));
  await scheduled;
  await flush();
  assert.equal(h.calls.fetch.length, 2, "both share one refresh");
  assert.equal(await h.connection.open(), false);
  assert.deepEqual(h.server.sent(LOGOUT), ["POST fixture-access-initial"]);
});

test("a refresh the server refuses closes the connections", async (t) => {
  const h = await connected(t, {
    fetch: (count) => (count === 1 ? response(tokens("initial")) : response({ error: "invalid_grant" }, false)),
  });
  await h.refreshTokens();
  await flush();
  assert.equal(h.header(), undefined);
  assert.equal(h.connection.family.revoked, true);
});

test("signing in again closes the connections even while the old token is live", async (t) => {
  const h = await connected(t);
  await h.beginAuthentication();
  h.callback();
  await flush();
  assert.equal(h.header(), "Bearer fixture-access-replacement");
  assert.equal(await h.connection.open(), false);
  assert.deepEqual(h.server.sent(LOGOUT), ["POST fixture-access-initial"]);
});

test("offline native signout clears local credentials and retires IPC even when the bridge logout fails", async (t) => {
  const requests = [];
  const h = await launch(t, { bridgeFetch: bridgeFetch(requests, true) });
  assert.equal((await invoke(h, "resume", [resume])).ok, true);
  await h.signOut().click();
  await flush();
  assert.equal(h.header(), undefined);
  assert.equal(h.calls.windows[0].destroyed, true);
  assert.equal(requests.filter((r) => r.url.endsWith("/logout")).length, 1);
  assert.ok(h.calls.quit);
});

test("native sign-out completes when closed fires after Electron destroys the window", async (t) => {
  const requests = [];
  const h = await launch(t, { bridgeFetch: bridgeFetch(requests) });
  const [window] = h.calls.windows;
  const contents = guardWindowContents(window);
  assert.equal((await invoke(h, "resume", [resume])).ok, true);
  window.prependOnceListener("closed", () => contents.emit("destroyed"));

  await h.signOut().click();

  assert.equal(window.destroyed, true);
  assert.equal(requests.filter((r) => r.url.endsWith("/logout")).length, 1);
  assert.deepEqual(h.calls.cleanup, ["storage", "cache"]);
  assert.equal(h.calls.quit, 1);
});

test("late document and IPC callbacks ignore the destroyed window during close", async (t) => {
  const requests = [];
  const h = await launch(t, { bridgeFetch: bridgeFetch(requests) });
  const [window] = h.calls.windows;
  const contents = guardWindowContents(window);
  const { id, mainFrame } = contents;
  const ipc = h.calls.ipc.get("build:bridge-http");
  let lateResponse;
  let lateCall;
  window.prependOnceListener("closed", () => {
    h.calls.responseHeaders({
      url: mainFrame.url, statusCode: 401, resourceType: "mainFrame", webContentsId: id,
    }, (decision) => { lateResponse = decision; });
    lateCall = ipc({ sender: contents, senderFrame: mainFrame }, "resume", [resume]);
  });

  window.destroy();

  assert.deepEqual(lateResponse, {});
  assert.equal((await lateCall).error.code, "untrusted_caller");
  assert.deepEqual(requests, []);
  h.app.emit("activate");
  assert.equal(h.calls.windows.length, 2);
});

test("main IPC uses the actual packaged manifest for a body-free GET resource", async (t) => {
  const requests = [];
  const hosted = bridgeFetch(requests);
  const h = await launch(t, {
    bridgeFetch: async (url, options) => {
      if (url === "https://bridge.test/v1/sessions")
        return new Response(
          JSON.stringify({
            session_id: "session",
            opening_generation: "generation",
            grant_expires_at: new Date(Date.now() + 30000).toISOString(),
            greeting: { bridge_epoch: "epoch" },
            transport: manifest.transport,
          }),
        );
      if (url === "https://bridge.test/v1/projects") {
        assert.equal(options.method, "GET");
        assert.equal(options.body, undefined);
        return new Response(
          JSON.stringify({
            id: "request",
            ok: true,
            result: { projects: [] },
            bridge_epoch: "epoch",
          }),
        );
      }
      return hosted(url, options);
    },
  });
  const identity = await invoke(h, "resume", [resume]);
  assert.equal(identity.ok, true);
  assert.equal(
    (await invoke(h, "open", [identity.value.handle, "1"])).ok,
    true,
  );
  const result = await invoke(h, "request", [
    identity.value.handle,
    "project_list",
    {},
    { requestId: "request" },
  ]);
  assert.deepEqual(result, {
    ok: true,
    value: {
      id: "request",
      ok: true,
      result: { projects: [] },
      bridge_epoch: "epoch",
    },
  });
});
