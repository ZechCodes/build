import { esc } from './text.js';
import { fieldTraits } from './fieldTraits.js';
import { deviceCall } from './inboxDevices.js';
import { openBrowser } from '../sheets/browser.js';
import { openFolderBrowserDialog } from '../sheets/folderBrowserDialog.js';
import { uniqueSourceName, sourceDraftError } from './sourceDraft.js';
import { addedFolderLabel } from './createWorkspaceWizardModel.js';

export function folderDraftsHtml(sources, { deviceId, snapshot, advanced = false, projectOnly = false } = {}) {
  const add = projectOnly ? `<label class="project-folder-add">
      <span>Extra folders or repositories <span class="sub">(optional)</span></span>
      <select data-project-add>
        <option value="" disabled selected>Add folder or repository…</option>
        <option value="path">Local folder…</option>
        <option value="remote">Git repository…</option>
      </select>
    </label>` : `<div class="row create-row"><button class="btn" type="button" data-folder-add="remote">Add Git remote</button><button class="btn" type="button" data-folder-add="path">Add folder</button></div>`;
  return `<div data-folder-drafts>${sources.map((source, index) => folderHtml(source, index, advanced ? addedFolderLabel(source, deviceId, snapshot) : '', projectOnly)).join('')}</div>${add}`;
}
function localFolderHtml(source, index, projectOnly) {
  const path = esc(source.path || 'No folder selected');
  if (!projectOnly) return `<p>${path}</p><button class="btn" type="button" data-folder-choose="${index}">Choose folder…</button>`;
  return `<div class="project-folder-line"><span title="${path}">${path}</span>
    <button type="button" data-folder-choose="${index}" aria-label="Change folder ${index + 1}">Change</button></div>`;
}

function folderHtml(source, index, label, projectOnly) {
  const title = `Folder ${index + 1}${label ? ` · ${esc(label)}` : ''}`;
  const field = source.kind === 'remote'
    ? `<label for="create-folder-value-${index}">Git remote URL</label><input id="create-folder-value-${index}" data-folder-value="${index}" ${fieldTraits('identifier','next')} value="${esc(source.remote)}">`
    : localFolderHtml(source, index, projectOnly);
  const optional = projectOnly ? '<span class="sub">(optional)</span>' : '(optional)';
  const fields = `${field}
    <label for="create-folder-label-${index}">Folder label</label><input id="create-folder-label-${index}" data-folder-name="${index}" ${fieldTraits('identifier','next')} value="${esc(source.name)}">
    <label for="create-folder-branch-${index}">Base branch ${optional}</label><input id="create-folder-branch-${index}" data-folder-branch="${index}" ${fieldTraits('identifier')} value="${esc(source.base_branch)}">`;
  if (projectOnly) return `<div class="project-folder-card" role="group" aria-labelledby="project-folder-title-${index}">
    <div class="project-folder-line"><span id="project-folder-title-${index}">${title}</span>
      <button type="button" data-folder-remove="${index}" aria-label="Remove folder ${index + 1}">Remove</button></div>
    ${fields}</div>`;
  return `<fieldset class="field"><legend>${title}</legend>${fields}
    <button class="btn" type="button" data-folder-remove="${index}">Remove folder ${index + 1}</button></fieldset>`;
}
export function folderDraftError(sources, required = false) {
  if (required && !sources.length) return 'Add a folder or Git remote.';
  const names = new Set();
  for (const source of sources) {
    const error = sourceDraftError(source, names, { validateRemote: true });
    if (error) return error;
  }
  return '';
}

const activeBrowsers = new WeakMap();

export function closeFolderBrowser(host) {
  const opening = activeBrowsers.get(host);
  activeBrowsers.delete(host);
  opening?.close();
}

// Only fs.list crosses the draft boundary. Selecting a path edits the draft.
async function browseForFolder(host, source, { deviceId, sources, adding, onChoose, fail }) {
  if (!deviceId) return fail('Choose a device.');
  if (activeBrowsers.has(host)) return;
  const current = () => isOpen() && activeBrowsers.get(host) === opening;
  const restoreFocus = () => {
    if (activeBrowsers.get(host) !== opening) return null;
    activeBrowsers.delete(host);
    return host.querySelector(`[data-folder-choose="${sources.indexOf(source)}"]`) || host.querySelector('[data-project-add]');
  };
  const { dialog, close, isOpen } = openFolderBrowserDialog(host.parentElement, {
    title: 'Choose folder', headingId: 'create-folder-browser-title', bodyHtml: '<div data-folder-listing></div>',
    className: 'wizard-folder-browser', dismissOnBackdrop: true, restoreFocus,
  });
  const opening = { deviceId, sources, source, adding, close };
  activeBrowsers.set(host, opening);
  try {
    await openBrowser({
      container: dialog.querySelector('[data-folder-listing]'), deviceId, callRpc: deviceCall(deviceId, 'browse folders'),
      startPath: source.path || undefined, showCancel: true, onCancel: close,
      onChoose: path => {
        if (!current()) return;
        onChoose(path);
        close();
      },
    });
  } catch (error) {
    if (!current()) return;
    fail(error.message);
    close();
  }
}

export function wireFolderDrafts(host, { sources, deviceId, changed, repaint, fail }) {
  const opening = activeBrowsers.get(host);
  if (opening && (opening.deviceId !== deviceId || opening.sources !== sources || (!opening.adding && !sources.includes(opening.source)))) {
    closeFolderBrowser(host);
  }
  const rename = source => { if (source.automaticName) source.name = uniqueSourceName(source[source.kind], sources, source); };
  const browse = (source, adding = false) => {
    void browseForFolder(host, source, { deviceId, sources, adding, fail, onChoose: path => {
      if (adding) sources.push(source);
      source.path = path; rename(source); changed(); repaint();
    } });
  };
  const add = kind => {
    if (!deviceId) return fail('Choose a device.');
    const source = { kind, path: '', remote: '', name: '', base_branch: '', automaticName: true };
    // Cancelling the project menu's chooser must leave no empty draft row.
    if (menu && kind === 'path') return browse(source, true);
    sources.push(source); changed(); repaint();
    if (source.kind === 'path') browse(source);
    else host.querySelector(`[data-folder-value="${sources.length - 1}"]`)?.focus();
  };
  host.querySelectorAll('[data-folder-add]').forEach(button => { button.onclick = () => add(button.dataset.folderAdd); });
  const menu = host.querySelector('[data-project-add]');
  if (menu) menu.onchange = () => {
    const kind = menu.value;
    menu.value = '';
    add(kind);
  };
  wireSourceInputs(host, sources, rename, changed);
  host.querySelectorAll('[data-folder-remove]').forEach(button => { button.onclick = () => { sources.splice(Number(button.dataset.folderRemove), 1); changed(); repaint(); }; });
  host.querySelectorAll('[data-folder-choose]').forEach(button => { button.onclick = () => browse(sources[Number(button.dataset.folderChoose)]); });
}
function wireSourceInputs(host, sources, rename, changed) {
  for (const [attribute, property] of [['value', 'remote'], ['name', 'name'], ['branch', 'base_branch']]) {
    host.querySelectorAll(`[data-folder-${attribute}]`).forEach(input => { input.oninput = () => {
      const index = Number(input.dataset[`folder${attribute[0].toUpperCase()}${attribute.slice(1)}`]);
      const source = sources[index]; source[property] = input.value;
      if (property === 'name') source.automaticName = false;
      if (property === 'remote') { rename(source); host.querySelector(`[data-folder-name="${index}"]`).value = source.name; }
      changed();
    }; });
  }
}
