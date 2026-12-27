// The frame never owns its label or the way back to its code. Keep the page
// mounted while the reader inspects it, so a draft or save in flight survives.
import { fileTouchedByHint } from "../directoryPages.js";
import { sourcePreviewHtml } from "../filePreview.js";
import { ICON_FILE_CODE, ICON_FOLDER, ICON_PAGE } from "../icons.js";
import { esc } from "../text.js";

function followSources(files, paths, paint) {
  let generation = 0;
  async function refresh(reading) {
    if (reading !== generation) return;
    const results = await Promise.allSettled(paths.map(file => files.read(file)));
    if (reading === generation) paint(results.map(result => result.value?.text));
  }
  const stop = files.onChange(path => {
    if (path && !paths.some(file => fileTouchedByHint(file, { paths: [path] }))) return;
    // A branch change can report every file in one batch.
    const reading = ++generation;
    queueMicrotask(() => void refresh(reading));
  });
  void refresh(generation);
  return () => { generation++; stop(); };
}

function sourceDescription(changed, missing, published) {
  if (missing) return "Source unavailable · Showing published copy";
  if (!changed) return "Matches published copy";
  return "Changed since publication · " + (published ? "Published copy" : "Current files");
}

const isScript = ({ path }) => /\.[cm]?js$/i.test(path);
const tab = ({ path }) =>
  `<div class="ftab"><button type="button" class="ftab-name" title="${esc(path)}">${esc(path)}</button></div>`;

function openSource(host, { folder, record, files }) {
  // Older pages kept the final HTML document alone. Always show it as code.
  const saved = record.files?.length
    ? [...record.files].sort((a, b) => Number(isScript(b)) - Number(isScript(a)))
    : [{ path: "index.html", text: record.html }];
  const paths = saved.map(file => folder ? folder + "/" + file.path : file.path);
  host.innerHTML = `<div class="ftabs" role="group" aria-label="Page files">${saved.map(tab).join("")}</div>
    <div class="project-page-source-info">
      <span role="status">Published copy · Read-only</span>
      <button type="button" class="project-page-source-version file-mode" hidden></button>
    </div>
    <div class="project-page-source-body"></div>`;
  const tabs = [...host.querySelectorAll(".ftab-name")];
  const status = host.querySelector("[role=status]");
  const version = host.querySelector(".project-page-source-version");
  const body = host.querySelector(".project-page-source-body");
  let selected = 0;
  let published = false;
  let current;
  let shown;

  function paint() {
    const different = saved.map((file, index) => current != null && current[index] !== file.text);
    const missing = current && current[selected] === undefined;
    const changed = different.some(Boolean);
    tabs.forEach((button, index) => {
      button.setAttribute("aria-pressed", String(index === selected));
      button.parentElement.classList.toggle("active", index === selected);
      button.parentElement.classList.toggle("changed", different[index]);
    });
    version.hidden = !changed || missing;
    version.textContent = published ? "View current" : "View published";
    if (current) status.textContent = sourceDescription(changed, missing, published);

    show(saved[selected], published ? null : current?.[selected]);
  }

  function show({ path, text }, live) {
    const source = live ?? text;
    if (shown?.path === path && shown.text === source) return;
    body.innerHTML = sourcePreviewHtml(path, source);
    shown = { path, text: source };
  }

  tabs.forEach((button, index) => {
    button.onclick = () => { selected = index; paint(); };
  });
  version.onclick = () => { published = !published; paint(); };
  paint();
  if (folder == null || !record.files?.length) return () => {};
  return followSources(files, paths, (texts) => { current = texts; paint(); });
}

/** Show the save location and a one-press source browser alongside a page. */
export function mountPageToolbar(host, { page, document: record, scopeName, files }) {
  const folder = record.source?.folder ?? (record.version === page.version ? page.source?.folder : null);
  const bar = host.ownerDocument.createElement("div");
  const source = host.ownerDocument.createElement("div");
  source.className = "project-page-source";
  source.hidden = true;
  bar.className = "project-page-toolbar";
  bar.innerHTML = `${ICON_FOLDER}<span></span>
    <button type="button" class="project-page-view-code" aria-expanded="false">${ICON_FILE_CODE}View code</button>`;
  host.prepend(bar, source);
  const toggle = bar.querySelector("button");
  const location = bar.querySelector("span");
  const setName = name => {
    scopeName = name;
    const label = !source.hidden && folder ? name + " / " + folder : name;
    if (location.textContent === label) return;
    location.textContent = label;
    location.title = label;
  };
  setName(scopeName);
  let close;
  toggle.onclick = () => {
    if (source.hidden) {
      close = openSource(source, { folder, record, files });
      toggle.innerHTML = ICON_PAGE + "Back to page";
    } else {
      close();
      close = null;
      source.replaceChildren();
      toggle.innerHTML = ICON_FILE_CODE + "View code";
    }
    source.hidden = !source.hidden;
    setName(scopeName);
    toggle.setAttribute("aria-expanded", String(!source.hidden));
  };
  return { setName, dispose() { close?.(); bar.remove(); source.remove(); } };
}
