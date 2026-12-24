// Electron entry for the sign-in renewal qualification. Voice runs while the
// app refreshes its short-lived sign-in, until one way of ending it is used.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { app, Menu } from "electron";
import {
  bridgeOrigin, bridgeRequests, deviceId, evaluate, fixture, hostedOrigin, hostedRequests, openApp, provider, run,
  runDir, startVoice, wait,
} from "./electron-app.mjs";

const RENEWALS = 2;
// The bridge asks the server about a credential again after 30 seconds.
const END_LIMIT_MS = 45_000;
const bearer = ({ options }) => options.headers.Authorization;
const credentials = () => hostedRequests.filter(({ method, pathname, status }) =>
  method === "POST" && pathname === `/api/devices/${deviceId}/http-credentials` && status < 300);
const moves = () => credentials().filter(({ options }) => JSON.parse(options.body).previous_token);
const openings = () => bridgeRequests.filter(({ method, pathname, status }) =>
  method === "POST" && pathname === "/v1/sessions" && status < 300).length;
const logouts = () => hostedRequests.filter(({ pathname }) => pathname === "/api/bridge-http/logout");

const endings = {
  "sign-out": () => {
    const account = Menu.getApplicationMenu().items.find(({ label }) => label === "Account");
    account.submenu.items.find(({ label }) => label === "Sign Out").click();
  },
  device: async () => {
    const revoke = `fetch("/api/devices/${deviceId}/revoke", { method: "POST" }).then(({ ok }) => ok)`;
    assert.ok(await evaluate(revoke));
  },
  account: () => {
    const database = new DatabaseSync(runDir + "/app.db");
    const { changes } = database.prepare("UPDATE users SET is_active = 0 WHERE email = ?").run(fixture.email);
    database.close();
    assert.equal(changes, 1);
  },
};

run(async () => {
  const ending = process.env.BUILD_HTTP_QUALIFICATION_ENDING;
  assert.ok(ending in endings, "unknown ending: " + ending);
  await openApp();
  await startVoice();
  await wait(async () => (await provider(0))?.playedMs.length > 0, "the first reply to play");
  const opened = openings();
  const audio = watchAudio();
  await wait(() => new Set(moves().map(bearer)).size === RENEWALS, `${RENEWALS} token refreshes to reach the bridge sign-in`,
    fixture.tokens.expires_in * 1000 * RENEWALS);
  const { heardBlocks, playedMs } = await provider(0);
  await wait(async () => {
    const now = await provider(0);
    return process.uptime() > fixture.tokens.expires_in &&
      now.heardBlocks > heardBlocks + 40 && now.playedMs.length > playedMs.length;
  }, "speech both ways after the first token expired and the last refresh", fixture.tokens.expires_in * 1000);
  const longestGapMs = audio.stop();
  await assertSameConnection(opened, longestGapMs);

  // Sign Out quits the app, which would end these checks too.
  if (ending === "sign-out") app.on("will-quit", (event) => event.preventDefault());
  const last = bearer(bridgeRequests.at(-1));
  assert.notEqual(await bridgeStatus(last), 401, "the bridge must still accept the credential");
  const started = performance.now();
  await endings[ending]();
  await wait(async () => (await provider(0)).open === false, "voice to end", END_LIMIT_MS);
  console.log(`PASS ${ending} ended voice after ${Math.round(performance.now() - started)} ms`);
  await assertEnded(ending, last);
  console.log("Renewal qualification passed on Electron " + process.versions.electron);
});

/** Voice audio reaches the provider every 40 ms, speech or not. */
function watchAudio() {
  let seen = 0;
  let since = performance.now();
  let longest = 0;
  const timer = setInterval(async () => {
    const { blocks } = await provider(0);
    longest = Math.max(longest, performance.now() - since);
    if (blocks > seen) [seen, since] = [blocks, performance.now()];
  }, 100);
  return { stop: () => { clearInterval(timer); return Math.round(longest); } };
}

async function assertSameConnection(opened, longestGapMs) {
  const families = credentials().map(({ options }) => JSON.parse(options.body).family_id);
  assert.equal(new Set(families).size, 1);
  assert.equal(moves().length, RENEWALS, "each refresh must move the bridge sign-in once");
  assert.equal(openings(), opened, "the device connection must not reopen");
  assert.equal((await provider(0)).open, true);
  assert.equal(await provider(1), undefined, "voice must not reconnect");
  assert.ok(longestGapMs < 1000, `audio stood still for ${longestGapMs} ms`);
  console.log(`PASS one voice connection carried audio through ${RENEWALS} token refreshes; longest gap ${longestGapMs} ms`);
}

async function assertEnded(ending, credential) {
  await wait(async () => await bridgeStatus(credential) === 401, "the bridge to refuse the credential", END_LIMIT_MS);
  const { options, pathname } = credentials().at(-1);
  const { previous_token: _previous, ...body } = JSON.parse(options.body);
  const renewal = await fetch(hostedOrigin + pathname, { ...options, signal: undefined, body: JSON.stringify(body) });
  assert.ok([400, 401, 403, 404, 409].includes(renewal.status), "the server must refuse to renew: " + renewal.status);
  if (ending === "sign-out") {
    assert.ok(logouts().length > 0);
    assert.ok(logouts().every(({ status }) => status === 204));
  }
  assert.equal(await provider(1), undefined, "voice must not come back");
  console.log(`PASS after ${ending} the bridge and the server refuse the sign-in (401, ${renewal.status})`);
}

/** Opens nothing: the body is not JSON, so an accepted credential gets no further. */
async function bridgeStatus(authorization) {
  const headers = { Authorization: authorization, "Content-Type": "application/json" };
  const { status } = await fetch(bridgeOrigin + "/v1/sessions", { method: "POST", headers, body: "{" });
  return status;
}
