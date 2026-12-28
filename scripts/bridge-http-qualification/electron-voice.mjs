// Electron entry for the voice qualification.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import {
  appUrl, bridgeOrigin, bridgeRequests, click, evaluate, loaded, openApp, pageRequests, provider, run, startVoice,
  wait, window,
} from "./electron-app.mjs";

run(qualify);

async function qualify() {
  await openApp();

  await startVoice();
  await wait(async () => (await provider(0))?.heardBlocks > 20, "synthetic speech at the provider");
  console.log("PASS the provider heard the page's microphone through the main process");
  await wait(async () => (await provider(0)).playedMs.some((played) => played > 0), "the page to play the reply");
  console.log("PASS the page played the provider's reply and reported how much it played");
  await assertSubframeRefused();
  await assertLeaseRenewalKeepsAudio();
  await assertUpdateIsSpoken();
  await stopVoice();

  await startVoice();
  await wait(async () => (await provider(1))?.heardBlocks > 5, "speech on a second voice session");
  await killRenderer();
  await wait(async () => (await provider(1)).open === false, "voice to end with its page");
  console.log("PASS killing the page ended voice");
  await window().loadURL(appUrl);
  await loaded();
  await wait(() => evaluate("Boolean(document.querySelector('[data-voice-action=start]:not([hidden]):not([disabled])'))"),
    "voice to be offered again");
  console.log("PASS the reloaded page reached the same bridge and offered voice again");
  assert.equal(pageRequests.includes(bridgeOrigin), false);
  assert.equal(pageRequests.includes(bridgeOrigin.replace("https:", "wss:")), false);
  console.log("PASS the page itself never contacted the bridge");
  console.log("Voice qualification passed on Electron " + process.versions.electron);
}

async function stopVoice() {
  const sessions = () => bridgeRequests.filter(({ method, pathname }) => method === "POST" && pathname === "/v1/sessions").length;
  const before = sessions();
  await click("[data-voice-action=stop]");
  await wait(async () => (await provider(0)).open === false, "Stop to end voice");
  await sleep(1000);
  assert.equal(sessions(), before, "the device connection must survive Stop");
  console.log("PASS Stop ended voice and left the device connection alone");
}

async function assertSubframeRefused() {
  const outcome = await evaluate(`new Promise((resolve) => {
    const frame = document.createElement("iframe");
    frame.allow = "microphone";
    frame.srcdoc = "<p>Qualification subframe</p>";
    frame.onload = async () => {
      const child = frame.contentWindow;
      const mic = await child.navigator.mediaDevices.getUserMedia({ audio: true }).then(() => "granted", (error) => error.name);
      resolve({ mic, bridge: typeof child.buildBridgeHttp });
      frame.remove();
    };
    document.body.append(frame);
  })`);
  assert.deepEqual(outcome, { mic: "NotAllowedError", bridge: "undefined" });
  console.log("PASS a subframe gets neither the microphone nor the voice connection");
}

async function assertLeaseRenewalKeepsAudio() {
  const renewals = () => bridgeRequests.filter(({ method, pathname, status }) =>
    method === "PATCH" && pathname.startsWith("/v1/sessions/") && status === 200).length;
  const before = renewals();
  await wait(() => renewals() > before, "a session renewal", 45_000);
  const { heardBlocks } = await provider(0);
  await wait(async () => (await provider(0)).heardBlocks > heardBlocks + 40, "speech after the renewal");
  assert.equal((await provider(0)).open, true);
  console.log("PASS audio kept flowing on one connection through a session renewal");
}

// Muting leaves a quiet moment, which the looping speech never does. The words
// come from here because the fixture has no agent whose work could prompt them.
async function assertUpdateIsSpoken() {
  const update = "Synthetic task 7 is finished.";
  await click("[data-voice-action=mute]");
  await sleep(500);
  await wait(async () => (await provider(0)).replying === false, "the reply to end");
  const { playedMs } = await provider(0);
  assert.equal(await announce(update), true, "the page must offer to speak updates");
  await wait(async () => (await provider(0)).playedMs.length > playedMs.length, "the update to be spoken");
  await wait(async () => (await provider(0)).toolOutputs.length > 0, "an answer to the call after the update");
  const spoken = await provider(0);
  assert.deepEqual(spoken.updates, [update]);
  assert.ok(spoken.playedMs.at(-1) > 0, "the page must play the update");
  assert.deepEqual(spoken.toolOutputs.map((output) => JSON.parse(output)), [{ error: "user_must_ask" }]);
  console.log("PASS the provider spoke an update, and the page refused the change it then tried to make");

  await click("[data-voice-action=mute]");
  // The looping speech was already going on as the microphone opened, so what is
  // said in the first second may lack its beginning, and the page refuses it.
  const answers = async () => (await provider(0)).toolOutputs.slice(1).map((output) => JSON.parse(output).error);
  const isHalfHeard = (error) => error === "part_not_heard";
  await wait(async () => !(await answers()).every(isHalfHeard), "an answer to a call after later speech");
  assert.equal((await answers()).find((error) => !isHalfHeard(error)), "invalid_arguments");
  console.log("PASS the page considered changes again once it heard speech");
}

// The app exports its one voice controller under a name the build picks.
function announce(text) {
  return evaluate(`(async () => {
    const chunk = performance.getEntriesByType("resource").find(({ name }) => /\\/assets\\/app-[^/]+\\.js$/u.test(name));
    const controller = Object.values(await import(chunk.name)).find((value) => typeof value?.canAnnounce === "function");
    return controller.announce(${JSON.stringify(text)});
  })()`);
}

async function killRenderer() {
  const { webContents } = window();
  const renderer = webContents.getOSProcessId();
  assert.ok(renderer > 0 && renderer !== process.pid);
  const gone = new Promise((resolve) => webContents.once("render-process-gone", resolve));
  // Kill only this fixture's renderer. SIGKILL leaves no core dump.
  process.kill(renderer, "SIGKILL");
  await gone;
}
