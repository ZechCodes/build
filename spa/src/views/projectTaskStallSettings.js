import { projectIsArchived } from "../core/archivedProjectModel.js";
import { captureCachedRecord, recordWriteOf } from "../core/localCache.js";
import { pushFence, pushedSince } from "../core/pushFence.js";
import { projectSettingsAddress, writeProjectSetting } from "../core/settingsRecords.js";
import { esc } from "../core/text.js";
import { idleReading, idleSecondsOf } from "../core/workspaceLifecycleSetting.js";

const thresholds = [
  { id: "psstallprogress", label: "In progress", key: "in_progress_secs" },
  { id: "psstallreview", label: "In review", key: "in_review_secs" },
];

function fieldHtml({ id, label, key }, seconds, editable) {
  const { amount, unit } = idleReading(seconds);
  return `<label for="${id}" class="field-row project-stall-threshold">
    <span>${label}</span>
    <input id="${id}" type="text" inputmode="decimal" autocomplete="off" autocapitalize="off"
      value="${amount}" data-stall-threshold="${key}" data-unit="${unit}"${editable ? "" : " readonly"}>
    <span>${amount === 1 ? unit.slice(0, -1) : unit}</span>
  </label>`;
}

function projectStallThresholds(row) {
  const value = row?.task_stall_thresholds;
  return thresholds.every(({ key }) => Number.isSafeInteger(value?.[key]) && value[key] > 0) ? value : null;
}

/** The page owns the cached project read and repaints after a cache write. */
export function mountProjectTaskStallSettings(host, { context, project, current, paint }) {
  const { deviceId, rpc } = context;
  const draftUnits = new WeakMap();
  let pending = false;
  let status = "";

  function html(row) {
    const observed = projectStallThresholds(row);
    if (!observed) return "";
    const editable = !pending && !projectIsArchived(row);
    return `<section class="ps-section" data-patch-key="stalled-tasks" aria-labelledby="ps-stalled-tasks">
      <h2 id="ps-stalled-tasks">Stalled tasks</h2>
      <p class="sub">Build marks idle tasks and nudges the Project Builder after this long.</p>
      ${thresholds.map(field => fieldHtml(field, observed[field.key], editable)).join("")}
      <p class="sub" role="status">${esc(status)}</p>
    </section>`;
  }

  async function save(row, key, seconds) {
    if (!current() || seconds === projectStallThresholds(row)[key]) return;
    pending = true;
    status = "Saving…";
    paint();
    try {
      await writeThreshold(row.project_id, key, seconds, { deviceId, rpc, current });
      status = "Saved";
    } catch (error) {
      status = error.message;
    } finally {
      pending = false;
      if (current()) paint();
    }
  }

  function onChange(event) {
    const field = event.target.closest("[data-stall-threshold]");
    if (!field || !current() || pending) return;
    const row = project();
    if (!projectStallThresholds(row) || projectIsArchived(row)) return;
    const value = field.value.trim();
    const unit = draftUnits.get(field) ?? field.dataset.unit;
    draftUnits.delete(field);
    field.value = field.defaultValue;
    if (unit !== field.dataset.unit) {
      status = "The saved unit changed while you were editing. Enter the new duration.";
      paint();
      return;
    }
    const seconds = decimalSeconds(value, unit);
    if (!Number.isSafeInteger(seconds)) {
      status = "Enter a duration between 1 and 9,007,199,254,740,991 seconds.";
      paint();
      return;
    }
    void save(row, field.dataset.stallThreshold, seconds);
  }

  function onInput(event) {
    const field = event.target.closest("[data-stall-threshold]");
    if (field && !draftUnits.has(field)) draftUnits.set(field, field.dataset.unit);
  }

  host.addEventListener("change", onChange);
  host.addEventListener("input", onInput);
  return { html, dispose() {
    host.removeEventListener("change", onChange);
    host.removeEventListener("input", onInput);
  } };
}

function decimalSeconds(value, unit) {
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(value)) return null;
  return idleSecondsOf(value, unit);
}

async function writeThreshold(projectId, key, seconds, { deviceId, rpc, current }) {
  const address = projectSettingsAddress(deviceId, projectId);
  const fence = pushFence();
  const before = await captureCachedRecord(address);
  if (!current()) return;
  const answer = await rpc("project.set_task_stall_thresholds", { project_id: projectId, [key]: seconds });
  const observed = projectStallThresholds(answer);
  if (answer?.project_id !== projectId || !observed) throw new Error("Invalid stalled task settings response.");
  await writeProjectSetting(deviceId, { project_id: projectId, task_stall_thresholds: observed }, {
    accept: held => !pushedSince(address, fence) && recordWriteOf(held) === recordWriteOf(before),
  });
}
