// The voice controls on the production project page, over a controller the check drives.
import { clearFlowPage, mountProjectFlow, projectFlowModules } from "./projectWorkspaceFlowFixture.mjs";

export const voiceModules = {
  ...projectFlowModules, toolbar: "src/core/toolbar.js", layout: "src/core/layoutController.js",
  voice: "src/core/voiceAgent/controls.js", runtime: "src/core/voiceAgent/runtime.js",
  controller: "src/core/voiceAgent/controller.js", preference: "src/core/voiceAgent/settings.js", settingsAccount: "src/core/settingsAccount.js",
  http: "src/core/httpConnections.js", tasks: "src/core/trackerCache.js",
  notify: "src/core/notify.js", toolFrames: "src/core/voiceAgent/toolFrames.js",
};
function mountVoiceFixture() {
  const { voice } = window.__layoutModules;
  const listeners = new Set();
  const events = [];
  let state = {
    enabled: true, canStart: true, canTakeOver: false, connection: "off", mic: "released",
    playback: "idle", mode: "open", hold: false, muted: false, pressed: false, inputLevel: 0,
    outputLevel: 0, error: null, shortcut: null, destination: null, ignored: false,
  };
  const update = (patch) => {
    state = { ...state, ...patch };
    for (const listen of listeners) listen(state);
  };
  const controller = {
    state: () => state,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    start(options) {
      events.push(["start", options]);
      update({ connection: "live", mic: "ready", error: null, canTakeOver: false });
    },
    stop() { events.push(["stop"]); update({ connection: "off", hold: false, mic: "released" }); },
    setMode(mode) { update({ mode, mic: mode === "ptt" ? "muted" : "ready" }); },
    setShortcut(shortcut) { update({ shortcut }); },
    setMuted(muted) { update({ muted, mic: muted || state.mode === "ptt" ? "muted" : "ready" }); },
    answerIgnored() { events.push(["answer"]); update({ ignored: false }); },
    setHold(hold) { update({ hold, playback: "idle", outputLevel: 0 }); },
    press(owner) { events.push(["press", owner]); update({ pressed: true, mic: "ready" }); return true; },
    release(owner) {
      if (!state.pressed) return;
      events.push(["release", owner]);
      update({ pressed: false, mic: state.mode === "ptt" ? "muted" : "ready" });
    },
  };
  window.__voiceFixture = { update, events, dispose: voice.mountVoiceControls(controller) };
}

export async function voiceFixture(page, basePath, modules = voiceModules) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountProjectFlow(page, basePath, { modules, greeting: false });
  await page.evaluate(() => window.__layoutModules.toolbar.initToolbar());
  await clearFlowPage(page);
  await page.evaluate(mountVoiceFixture);
}

export const update = (page, state) => page.evaluate(state => window.__voiceFixture.update(state), state);
export const action = (panel, name) => panel.locator(`[data-voice-action="${name}"]`);

/** The selectors whose control is missing, or is covered at its middle or near its corners.
 *  The machine chip is a pill, so its ends are tried at mid-height. */
export function coveredControls(bar, selectors) {
  return selectors.filter((selector) => {
    const control = bar.querySelector(selector);
    const { left, top, width, height } = control?.getBoundingClientRect() ?? {};
    if (!width || !height) return true;
    const inset = control.matches(".chat-head-device") ? height / 2 : 3;
    const points = [[left + width / 2, top + height / 2], [left + 2, top + inset], [left + width - 2, top + height - inset]];
    return points.some(([x, y]) => !control.contains(document.elementFromPoint(x, y)));
  });
}
