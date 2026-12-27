// Point this at a small JSON object in the project.
const path = "settings.json";
document.querySelector("#path").textContent = path;
const fields = document.querySelector("#fields");
const statusLine = document.querySelector("#status");
const errorBox = document.querySelector("#error");
let settings;
let busy = false;
let dirty = false;
let changed = false;

function showStatus(text) {
  statusLine.textContent = text;
  statusLine.className = text === "Saved" ? "saved" : "";
}

function failed(error) {
  fields.disabled = true;
  errorBox.hidden = false;
  errorBox.querySelector("p").textContent = error.message;
  showStatus("Failed");
}

// Serialize saves. Keep typing while one is in flight and save the newest
// draft next. Never refresh the revision under an unsaved draft.
async function sync() {
  if (busy || !errorBox.hidden) return;
  busy = true;
  try {
    while (dirty || changed) {
      if (dirty) {
        if (fields.querySelector(":invalid")) return showStatus("Check number");
        dirty = false;
        showStatus("Saving…");
        await build.files.writeJson(path, settings);
      } else {
        changed = false;
        const previous = JSON.stringify(settings);
        const latest = await build.files.readJson(path);
        if (!latest || Array.isArray(latest) || typeof latest !== "object") {
          throw new Error("This editor needs a JSON object.");
        }
        if (JSON.stringify(latest) !== previous) {
          if (dirty) throw new Error("The file changed while you were editing. Reload to see the new values.");
          settings = latest;
          render();
        }
      }
    }
    showStatus("Saved");
  } catch (error) {
    failed(error);
  } finally {
    busy = false;
  }
}

function edit() {
  dirty = true;
  sync();
}

function element(tag, text = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function control(name, value, update) {
  if (value === null || typeof value === "object") return element("code", JSON.stringify(value));
  const input = element("input");
  input.setAttribute("aria-label", name);
  if (typeof value === "boolean") {
    input.type = "checkbox";
    input.setAttribute("role", "switch");
    input.checked = value;
    input.oninput = () => update(input.checked);
    return input;
  }
  if (typeof value === "number") {
    input.type = "number";
    input.step = "any";
    input.required = true;
    input.oninput = () => input.validity.valid ? update(input.valueAsNumber) : edit();
  } else {
    input.oninput = () => update(input.value);
  }
  input.value = value;
  if (!/^#[0-9a-f]{6}$/i.test(value)) return input;
  input.type = "color";
  const swatch = element("div");
  swatch.className = "swatch";
  const hex = element("code", value);
  input.oninput = () => {
    hex.textContent = input.value;
    update(input.value);
  };
  swatch.append(input, hex);
  return swatch;
}

function list(name, values) {
  const group = element("div");
  group.className = "list";
  const initial = typeof values[0] === "number" ? 0 : typeof values[0] === "boolean" ? false : "";
  const add = element("button", "+ Add item");
  add.setAttribute("aria-label", `Add item to ${name}`);
  add.onclick = () => {
    values.push(initial);
    draw();
    group.querySelector(".item:last-of-type input").focus();
    edit();
  };
  function draw() {
    group.replaceChildren();
    values.forEach((value, index) => {
      const label = `${name} ${index + 1}`;
      const row = element("div");
      row.className = "item";
      const remove = element("button", "×");
      remove.setAttribute("aria-label", `Remove ${label}`);
      remove.onclick = () => {
        values.splice(index, 1);
        draw();
        add.focus();
        edit();
      };
      row.append(control(label, value, next => { values[index] = next; edit(); }), remove);
      group.append(row);
    });
    group.append(add);
  }
  draw();
  return group;
}

function render() {
  fields.replaceChildren();
  fields.disabled = false;
  for (const [key, value] of Object.entries(settings)) {
    const words = key.replace(/([a-z])([A-Z])/g, (_, left, right) => left + " " + right.toLowerCase()).replace(/[_-]/g, " ");
    const name = words.charAt(0).toUpperCase() + words.slice(1);
    const row = element("div");
    row.className = "field";
    const editor = Array.isArray(value) ? list(name, value)
      : control(name, value, next => { settings[key] = next; edit(); });
    row.append(element("span", name), editor);
    fields.append(row);
  }
  if (!fields.children.length) fields.append(element("p", "This file has no settings yet."));
}

function refresh() {
  changed = true;
  sync();
}

errorBox.querySelector("button").onclick = () => {
  settings = undefined;
  dirty = false;
  errorBox.hidden = true;
  showStatus("Loading…");
  refresh();
};
build.files.onChange(path, refresh);
refresh();
