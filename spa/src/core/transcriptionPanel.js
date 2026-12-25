// Settings → Transcription for one machine: when recordings become text, which
// transcriber does it, and a test that says whether it works.
//
// Painted from the cached settings (core/transcriptionSettings.js) and saved
// as a whole form. The server key goes one way: the machine answers only
// whether it holds one.

import { fieldTraits } from "./fieldTraits.js";
import { ICON_MIC } from "./icons.js";
import { watchSheetLifetime } from "./sheetLifetime.js";
import { esc } from "./text.js";
import { mountTranscriptionEngine, transcriptionEngineHtml } from "./transcriptionEngine.js";
import { runTranscription } from "./transcriptionJob.js";
import { servesTranscription, TRANSCRIPTION_MODES, watchTranscription } from "./transcriptionSettings.js";

const LOOPBACK = /^(localhost|.+\.localhost|127(\.\d+){3}|\[::1\])$/;

/** Who hears the recordings, said about the address as it is typed. */
export function serverNote(address, machine) {
  let url;
  try {
    url = new URL(address.trim());
  } catch {
    return "";
  }
  if (!url.hostname) return "";
  return LOOPBACK.test(url.hostname)
    ? `This address is on ${machine} itself.`
    : `${url.host} receives the audio of every recording that is transcribed.`;
}

const lines = (text) => text.split("\n").map((line) => line.trim()).filter(Boolean);
const field = (id, label, control, help = "") => `<div class="field"><label for="transcription-${id}">${label}</label>${control}${help && `<p class="dim">${help}</p>`}</div>`;
const input = (id, placeholder) => `<input id="transcription-${id}" type="text" ${fieldTraits("identifier")} placeholder="${esc(placeholder)}" />`;

/** Every transcriber there is to choose. Each states its own fields, shows the
 *  saved settings in them, and answers its part of a `transcription.configure`,
 *  or undefined when it has none. */
export const TRANSCRIBERS = [
  {
    id: "server",
    label: "Server",
    fieldsHtml: () => `<p class="dim">Any server with OpenAI’s <code>/v1/audio/transcriptions</code>. A server on another machine receives the audio.</p>
      ${field("url", "Server address", input("url", "http://127.0.0.1:8000"))}
      <p data-transcription="note"></p>
      ${field("model", "Model", input("model", "whisper-1"))}
      ${field("key", "Key (optional)", `<div class="transcription-key"><input id="transcription-key" type="password" ${fieldTraits("identifier")} />
        <button type="button" class="btn mini" data-transcription="forget">Remove</button></div>`,
      "Kept on this machine and never shown again. Changing to another server removes it.")}`,
    mount(find, { machine, touched }) {
      const [url, model, key] = ["url", "model", "key"].map((name) => find(`#transcription-${name}`));
      const forget = find("[data-transcription=forget]");
      const note = find("[data-transcription=note]");
      let removing = false;
      const say = () => { note.textContent = serverNote(url.value, machine()); };
      url.addEventListener("input", say);
      forget.onclick = () => {
        removing = true;
        key.value = "";
        key.placeholder = "Removed when you save";
        forget.hidden = true;
        touched();
      };
      return {
        paint({ server }) {
          removing = false;
          url.value = server.url;
          model.value = server.model;
          key.value = "";
          key.placeholder = server.key_set ? "Saved" : "";
          forget.hidden = !server.key_set;
          say();
        },
        read() {
          const given = key.value.trim();
          return { url: url.value.trim(), model: model.value.trim(), ...(given || removing ? { key: given } : {}) };
        },
      };
    },
  },
  {
    id: "command",
    label: "Command",
    fieldsHtml: () => `<p class="dim">A program on this machine that is given a WAV file and prints its text.</p>
      ${field("program", "Program", input("program", "/usr/local/bin/transcribe"), "The full path. It runs directly, not through a shell.")}
      ${field("args", "Arguments, one per line", `<textarea id="transcription-args" rows="3" ${fieldTraits("identifier", "enter")} placeholder="{audio}"></textarea>`,
      "<code>{audio}</code> is the WAV file’s path. Without it, the path comes last.")}`,
    mount(find) {
      const program = find("#transcription-program");
      const args = find("#transcription-args");
      return {
        paint({ command }) {
          program.value = command.program;
          args.value = command.args.join("\n");
        },
        read: () => ({ program: program.value.trim(), args: lines(args.value) }),
      };
    },
  },
  {
    id: "built_in",
    label: "Built in",
    fieldsHtml: transcriptionEngineHtml,
    mount: mountTranscriptionEngine,
  },
];

const options = (choices) => choices.map(({ id, label }) => `<option value="${id}">${label}</option>`).join("");

export const transcriptionPanelHtml = () => `<div class="panel" data-transcription="panel">
      <h3>${ICON_MIC}Transcription</h3>
      <div class="dim" style="font-size:13px;margin-bottom:10px">Turns a recording into text in the message field, for you to edit and send. The recording itself is not sent.</div>
      <p class="dim" data-transcription="unavailable" role="status">Loading…</p>
      <form class="transcription-form" data-transcription="form" hidden>
        ${field("mode", "Turn recordings into text", `<select id="transcription-mode">${options(TRANSCRIPTION_MODES)}</select>`)}
        ${field("transcriber", "Transcriber", `<select id="transcription-transcriber">${options(TRANSCRIBERS)}</select>`)}
        ${TRANSCRIBERS.map(({ id, fieldsHtml }) => `<div class="transcription-fields" data-transcriber="${id}" hidden>${fieldsHtml()}</div>`).join("")}
        <div class="transcription-actions">
          <button type="submit" class="btn primary">Save</button>
          <button type="button" class="btn" data-transcription="test">Save and test</button>
        </div>
        <p class="dim" data-transcription="status" role="status" aria-live="polite"></p>
        <p class="adderr" data-transcription="error" role="alert"></p>
      </form>
    </div>`;

const UNSUPPORTED = "Update Build on this device to use transcription.";

/** The form itself: showing settings, reading them back, and its one line of
 *  what happened. */
function transcriptionForm(panel, context) {
  const find = (selector) => panel.querySelector(selector);
  const [form, unavailable, status, error, test] = ["form", "unavailable", "status", "error", "test"]
    .map((name) => find(`[data-transcription=${name}]`));
  const mode = find("#transcription-mode");
  const chosen = find("#transcription-transcriber");
  const parts = new Map(TRANSCRIBERS.map(({ id, mount }) => [id, mount(find, context)]));
  const showFields = () => {
    for (const fields of panel.querySelectorAll("[data-transcriber]")) fields.hidden = fields.dataset.transcriber !== chosen.value;
  };
  chosen.addEventListener("change", showFields);
  form.addEventListener("input", context.touched);
  return {
    form, test,
    paint(settings) {
      mode.value = settings.mode;
      chosen.value = settings.transcriber;
      for (const part of parts.values()) part.paint(settings);
      showFields();
    },
    read() {
      const part = parts.get(chosen.value).read();
      return { mode: mode.value, transcriber: chosen.value, ...(part && { [chosen.value]: part }) };
    },
    offer(reason) {
      form.hidden = Boolean(reason);
      unavailable.textContent = reason;
    },
    say(message, problem = "") {
      status.textContent = message;
      error.textContent = problem;
    },
    busy(on) {
      for (const button of [find("[type=submit]"), test]) button.disabled = on;
    },
  };
}

/** Wire the panel to one machine. What is being edited is never painted over. */
export function mountTranscription(host, { callRpc, deviceId, deviceName = () => "this machine", pollMs }) {
  const panel = host.querySelector("[data-transcription=panel]");
  if (!panel) return;
  const lifetime = new AbortController();
  let edited = false;
  const ui = transcriptionForm(panel, {
    machine: deviceName, touched: () => { edited = true; ui.say(""); },
    call: callRpc, deviceId, signal: lifetime.signal, pollMs,
    // Whether the built-in transcriber is ready is part of the settings.
    installedChanged: () => void held.refresh(),
  });

  const paint = () => {
    const settings = held.settings();
    if (servesTranscription(deviceId) === false) ui.offer(UNSUPPORTED);
    else if (settings) {
      ui.offer("");
      if (!edited) ui.paint(settings);
    }
  };
  const held = watchTranscription(deviceId, paint, {
    call: callRpc,
    onError: (error) => { if (!held.settings()) ui.offer(error.message || String(error)); },
  });
  paint();

  async function save() {
    ui.say("Saving…");
    // Cleared first: what is typed while this saves is an edit of its own.
    edited = false;
    try {
      await held.write(await callRpc("transcription.configure", ui.read()));
    } catch (error) {
      edited = true;
      throw error;
    }
    paint();
    ui.say("Saved.");
  }
  async function test() {
    await save();
    ui.say("Saved. Testing…");
    // It is sent a second of silence, so what it heard says nothing.
    await runTranscription(callRpc, { signal: lifetime.signal });
    ui.say("The test passed. The transcriber works.");
  }
  const run = async (action) => {
    ui.busy(true);
    try {
      await action();
    } catch (error) {
      if (!lifetime.signal.aborted) ui.say("", error.message || String(error));
    } finally {
      ui.busy(false);
    }
  };
  ui.form.onsubmit = (event) => {
    event.preventDefault();
    void run(save);
  };
  ui.test.onclick = () => void run(test);

  watchSheetLifetime(() => panel.isConnected, () => {
    lifetime.abort();
    held.dispose();
  });
}
