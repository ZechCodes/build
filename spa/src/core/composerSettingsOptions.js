// The options inside the composer's model settings: the models, the reasoning
// levels and the note under them, patched in place so an option that is still
// offered keeps its row, its focus and where it stands.
//
// A refreshed catalog can add and take away models under a reader. Rows that
// go close up and rows that come open out; one that would move what the reader
// has scrolled to does so at once, and the scroll makes up for it. A model
// somebody chose stays listed when its catalog drops it: the choice is theirs.

import { modelMenuNote, modelSelectorOptions, reasoningSelectorOptions } from "./agentChoice.js";
import { KEYED_LIST_ATTRIBUTE } from "./domPatch.js";
import { isNewModel } from "./modelArrivals.js";
import { EMPTY_CATALOG } from "./modelCatalog.js";
import { offCatalogLabel } from "./modelPicker.js";
import { motionTiming } from "./motionTokens.js";
import { patchList } from "./patchList.js";
import { catalogForProvider } from "./providerCatalog.js";
import { esc } from "./text.js";

const ROW = ".composer-option";
const LIST = ".composer-options-list";
const FOLLOWING = 4; // Node.DOCUMENT_POSITION_FOLLOWING

const valueOf = (option) => option.id.slice(option.id.indexOf(":") + 1);

const radioHtml = (field, { value, label, selected, fresh }) => `<label class="composer-option">
  <input type="radio" name="composer-${field}" value="${esc(value)}"${selected ? " checked" : ""}>
  <span>${esc(label)}</span>${fresh ? '<span class="composer-option-new">New</span>' : ""}
</label>`;

const groupHtml = ({ key, title }) => `<fieldset class="composer-options" data-settings-field="${key}">
  <legend>${title}</legend>
  <div class="composer-options-list" ${KEYED_LIST_ATTRIBUTE}></div>
</fieldset>`;

// A machine that has not answered yet, on a browser that never held its list.
const NO_MODELS = { key: "no-models", html: '<p class="model-update-note">The models haven’t loaded yet.</p>' };

/** Pure: `rows` with each chosen model the catalog no longer lists, after the
 *  row it stood behind in `shown`, or last. */
export function withPinnedModels(rows, pins, shown) {
  const next = [...rows];
  for (const pin of pins) {
    if (next.some((row) => row.value === pin.value)) continue;
    const stood = shown.indexOf(pin.value);
    const before = shown.slice(0, Math.max(stood, 0)).findLast((value) => next.some((row) => row.value === value));
    const at = stood < 0 ? next.length : next.findIndex((row) => row.value === before) + 1;
    next.splice(at, 0, pin);
  }
  return next;
}

/** One row per value: a list naming a model twice still opens. */
const distinct = (rows) => rows.filter((row, index) => rows.findIndex((other) => other.value === row.value) === index);

/** Whether the machine has said what `provider` runs, even if that is nothing.
 *  The empty catalog stands for an ask that got no answer. */
const hasAnswered = (catalog, provider) =>
  catalog !== EMPTY_CATALOG && Boolean(catalog?.providers?.some(({ id }) => id === provider));

function modelRows({ catalog, provider, choice, activeModel }, draft, shown) {
  const chosen = draft.model || activeModel;
  const offer = catalogForProvider(catalog || {}, provider);
  const fresh = new Set((offer.models || []).filter((model) => isNewModel(model)).map((model) => model.id));
  const rows = distinct(modelSelectorOptions(catalog, provider, { ...draft, model: chosen })
    .map((option) => ({ value: valueOf(option), label: option.label, selected: option.selected, fresh: fresh.has(valueOf(option)) })));
  if (!rows.length && !hasAnswered(catalog, provider)) return rows;
  const pins = [choice.model, draft.model].filter(Boolean)
    .map((id) => ({ value: id, label: offCatalogLabel(id, offer), selected: id === chosen }));
  return withPinnedModels(rows, pins, shown);
}

const effortRows = ({ catalog, provider, activeModel, activeEffort }, draft) =>
  distinct(reasoningSelectorOptions(catalog, provider, draft, activeModel, activeEffort)
    .map((option) => ({ value: valueOf(option), label: option.label, selected: option.selected })));

function sectionsOf(standing, draft, shown) {
  const models = modelRows(standing, draft, shown);
  const efforts = effortRows(standing, draft);
  const note = modelMenuNote(standing.catalog, standing.provider);
  return [
    models.length ? { key: "model", title: "Model", rows: models } : NO_MODELS,
    efforts.length > 0 && { key: "effort", title: "Reasoning", rows: efforts },
    note && { key: "note", html: `<p class="model-update-note">${esc(note)}</p>` },
  ].filter(Boolean);
}

// ---- rows that come and go -------------------------------------------------

const travels = new WeakMap(); // a row → the animation it is on

function travel(row, entering) {
  const timing = motionTiming("panel", row.ownerDocument);
  if (!timing.duration || typeof row.animate !== "function") return null;
  const shut = { height: "0px", minHeight: "0px", opacity: 0 };
  const height = `${row.getBoundingClientRect().height}px`;
  const open = { height, minHeight: height, opacity: 1 };
  row.style.overflow = "hidden";
  const animation = row.animate(entering ? [shut, open] : [open, shut], { ...timing, fill: entering ? "none" : "forwards" });
  travels.set(row, animation);
  return animation.finished.catch(() => {}).then(() => {
    if (travels.get(row) !== animation) return;
    travels.delete(row);
    row.style.removeProperty("overflow");
  });
}

/** Out of the choice at once, whatever is still seen of it. */
function retire(row) {
  const input = row.querySelector("input");
  input.removeAttribute("name");
  input.disabled = true;
  row.setAttribute("inert", "");
  row.setAttribute("aria-hidden", "true");
}

/** A row on its way out that is offered again stands where it was. */
function restore(row) {
  const leaving = travels.get(row);
  if (!leaving || leaving.effect.getTiming().fill !== "forwards") return;
  travels.delete(row);
  leaving.cancel();
}

/** Keep the popover standing on its button while its rows change height. */
function placeUntil(settled, list, place) {
  let moving = true;
  void settled.then(() => { moving = false; });
  const view = list.ownerDocument.defaultView;
  const step = () => {
    if (!list.isConnected || list.closest("[inert]")) return;
    place();
    if (moving) view.requestAnimationFrame(step);
  };
  view.requestAnimationFrame(step);
}

// ---- where the reader is ---------------------------------------------------

const rowKey = (row) => `${row.closest("[data-settings-field]").dataset.settingsField}:${row.dataset.key}`;
const liveRows = (list) => [...list.querySelectorAll(`${ROW}:not([inert])`)];

/** The first row in view that is staying, and where it is. A list at its top
 *  needs none: what arrives there is meant to be seen. */
function scrollAnchor(list, sections) {
  if (list.scrollTop <= 0) return null;
  const staying = new Set(sections.flatMap(({ key, rows = [] }) => rows.map(({ value }) => `${key}:${value}`)));
  const { top } = list.getBoundingClientRect();
  const row = liveRows(list).find((candidate) =>
    candidate.getBoundingClientRect().bottom > top && staying.has(rowKey(candidate)));
  return row ? { row, top: row.getBoundingClientRect().top } : null;
}

/** Focus stays with the reader's row, which a browser without `moveBefore`
 *  takes it from when the row moves. If the row went, the choice it belonged
 *  to is where they are now. */
function refocus(list, focused) {
  if (!focused || focused.ownerDocument.activeElement === focused) return;
  const stays = focused.isConnected && !focused.disabled;
  const next = (stays && focused) || list.querySelector("input:checked:enabled") || list.querySelector("input:enabled")
    || list.parentElement.querySelector('[data-settings="apply"]');
  next?.focus({ preventScroll: true });
}

function rowMotion(anchor, moves) {
  const seen = (row) => !anchor || Boolean(anchor.row.compareDocumentPosition(row) & FOLLOWING);
  const go = (row, entering) => {
    const moving = seen(row) ? travel(row, entering) : null;
    if (moving) moves.push(moving);
    return moving;
  };
  return {
    onEnter: (row) => go(row, true),
    onExit: (row) => { retire(row); return go(row, false); },
  };
}

function patchSections(list, sections, motion) {
  patchList(list, sections, {
    keyOf: (section) => section.key,
    render: (section) => section.html || groupHtml(section),
  });
  for (const { key, rows } of sections.filter((section) => section.rows)) {
    patchList(list.querySelector(`[data-settings-field="${key}"] ${LIST}`), rows, {
      keyOf: (row) => row.value,
      render: (row) => radioHtml(key, row),
      ...motion,
    }).forEach(restore);
  }
}

/** Make `list` offer what `standing` and the unapplied `draft` say. With
 *  `animate`, rows that come and go are seen to; `place()` re-stands the
 *  popover, whose height follows them. */
export function paintOptions(list, standing, draft, { place = () => {}, animate = false } = {}) {
  const shown = liveRows(list).filter((row) => row.closest('[data-settings-field="model"]')).map((row) => row.dataset.key);
  const sections = sectionsOf(standing, draft, shown);
  const { activeElement } = list.ownerDocument;
  const focused = list.contains(activeElement) ? activeElement : null;
  const { scrollTop } = list;
  const anchor = scrollAnchor(list, sections);
  const moves = [];
  patchSections(list, sections, animate ? rowMotion(anchor, moves) : {});
  place();
  list.scrollTop = anchor ? list.scrollTop + anchor.row.getBoundingClientRect().top - anchor.top : scrollTop;
  refocus(list, focused);
  if (moves.length) placeUntil(Promise.all(moves), list, place);
}
