// Build's own transcriber in a machine's transcription setup: what it costs, then
// downloading, following and removing it.
//
// The bridge decides what is offered and how an install goes. This words its
// cached answer and asks again while an install runs.

import { esc } from "./text.js";
import { transcriptionEngineAddress, watchMachineAnswer } from "./transcriptionSettings.js";

const POLL_MS = 1000;
const ACTIONS = ["install", "cancel", "remove"];
const update = (machine) => `Update Build on ${machine} to use this transcriber.`;
const unsupported = (machine) => `Build has no transcription engine for ${machine}.`;

const megabytes = (bytes) => Math.round(bytes / 1e6);

/** What each state says, and the one thing that can be done about it. */
const STATES = {
  not_installed: () => ({ message: "", action: "install" }),
  downloading: () => ({ message: "Downloading…", action: "cancel" }),
  unpacking: () => ({ message: "Unpacking…", action: "cancel" }),
  checking: ({ machine }) => ({ message: `Checking that it works on ${machine}…`, action: "cancel" }),
  installed: ({ machine, chosen }) => ({ message: `Installed on ${machine}.${chosen ? "" : " Save to use it."}`, action: "remove" }),
};
const isRunning = (status) => STATES[status?.state]?.({}).action === "cancel";

function engineView(status, { served, ...context }) {
  if (served === false) return { message: update(context.machine) };
  if (!status) return { message: "Loading…" };
  if (!status.offer) return { message: unsupported(context.machine) };
  return STATES[status.state](context);
}

const cost = ({ download_bytes: download, installed_bytes: disk, memory_bytes: memory }) =>
  `The download is ${megabytes(download)} MB. It takes ${megabytes(disk)} MB of disk space, and about ${megabytes(memory)} MB of memory while it transcribes.`;

const noticeHtml = ({ name, licence, url }) =>
  `<li><a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(name)}</a>, ${esc(licence)}</li>`;

export const transcriptionEngineHtml = (name) => `<p class="dim">Runs on ${name}, so no recording is sent on from there. English only.</p>
      <p class="dim" data-engine="cost"></p>
      <p data-engine="message" role="status" aria-live="polite"></p>
      <div class="transcription-download" data-engine="download" hidden>
        <progress data-engine="progress" aria-label="Download"></progress><span class="dim" data-engine="received"></span>
      </div>
      <div class="transcription-actions">
        <button type="button" class="btn" data-engine="install" hidden></button>
        <button type="button" class="btn" data-engine="cancel" hidden>Cancel</button>
        <button type="button" class="btn" data-engine="remove" hidden>Remove</button>
      </div>
      <p class="adderr" data-engine="error" role="alert"></p>
      <details data-engine="licences" hidden><summary>Licences</summary><ul data-engine="notices"></ul></details>`;

function enginePainter(find) {
  const at = (name) => find(`[data-engine=${name}]`);
  const say = (name, text) => { if (at(name).textContent !== text) at(name).textContent = text; };
  const paintOffer = (offer) => {
    at("licences").hidden = !offer;
    say("cost", offer ? cost(offer) : "");
    if (!offer) return;
    say("install", `Download (${megabytes(offer.download_bytes)} MB)`);
    const notices = offer.notices.map(noticeHtml).join("");
    if (at("notices").innerHTML !== notices) at("notices").innerHTML = notices;
  };
  const paintDownload = ({ state, downloaded_bytes: received, offer }) => {
    at("download").hidden = state !== "downloading";
    if (state !== "downloading") return;
    at("progress").max = offer.download_bytes;
    at("progress").value = received;
    say("received", `${megabytes(received)} of ${megabytes(offer.download_bytes)} MB`);
  };
  return {
    button: at,
    paint(status, { message, action }, problem) {
      paintOffer(action ? status.offer : null);
      paintDownload(action ? status : {});
      say("message", message);
      say("error", problem);
      for (const name of ACTIONS) at(name).hidden = name !== action;
    },
    busy(on) {
      for (const name of ACTIONS) at(name).disabled = on;
    },
  };
}

/** Wire the engine to one machine until `signal` aborts. `installedChanged()`
 *  hears that it was installed or removed, here or in another open app. */
export function mountTranscriptionEngine(find, { call, deviceId, machine, signal, installedChanged, pollMs = POLL_MS }) {
  const ui = enginePainter(find);
  let chosen = false, installed, problem = "", timer;

  const paint = () => {
    const status = held.value();
    const view = engineView(status, { served: held.served(), machine: machine(), chosen });
    ui.paint(status, view, problem || status?.error?.message || "");
  };
  const follow = () => {
    clearTimeout(timer);
    if (signal.aborted || !isRunning(held.value())) return;
    timer = setTimeout(() => void held.refresh().then(follow), pollMs);
  };
  const noticeInstalled = () => {
    const now = held.value()?.state === "installed";
    if (installed !== undefined && now !== installed) installedChanged();
    if (held.value()) installed = now;
  };
  const held = watchMachineAnswer(deviceId, {
    address: transcriptionEngineAddress(deviceId), method: "transcription.engine_status",
    ask: (asked) => asked("transcription.engine_status", {}),
  }, () => {
    noticeInstalled();
    paint();
    follow();
  }, {
    call,
    onError: (error) => {
      if (held.value()) return;
      problem = error.message || String(error);
      paint();
    },
  });

  const act = async (request) => {
    problem = "";
    ui.busy(true);
    try {
      await held.write(await request());
    } catch (error) {
      problem = error.message || String(error);
      // The machine may have acted all the same, so it says what is true now.
      await held.refresh();
    } finally {
      ui.busy(false);
      if (!signal.aborted) paint();
    }
  };
  ui.button("install").onclick = () => void act(() => call("transcription.engine_install", { release: held.value().offer.release }));
  ui.button("cancel").onclick = () => void act(() => call("transcription.engine_cancel", {}));
  ui.button("remove").onclick = () => void act(() => call("transcription.engine_remove", {}));
  signal.addEventListener("abort", () => {
    clearTimeout(timer);
    held.dispose();
  });
  paint();

  return {
    paint({ transcriber }) {
      chosen = transcriber === "built_in";
      paint();
    },
    // It has no settings of its own.
    read: () => undefined,
  };
}
