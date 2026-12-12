// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readCached, wipeCache, writeCached } from "../src/core/localCache.js";
import { retainMarkup } from "../src/core/retainedMarkup.js";
import { projectSettingsAddress, watchSettingsRecord } from "../src/core/settingsRecords.js";
import { mountProjectLifecycle } from "../src/views/projectLifecycle.js";

const deviceId = "stall-setting-device";
const projectId = "proj-1";
const address = projectSettingsAddress(deviceId, projectId);
const supported = {
  project_id: projectId,
  task_stall_thresholds: { in_progress_secs: 7200, in_review_secs: 86400 },
};
let lifecycle;
let record;

beforeEach(async () => {
  await wipeCache();
  document.body.innerHTML = '<main id="lifecycle"></main><div id="overlay"></div>';
});

afterEach(() => {
  lifecycle?.dispose();
  record?.dispose();
  document.body.replaceChildren();
});

function open(project, rpc) {
  const host = document.querySelector("#lifecycle");
  const render = retainMarkup(host);
  const support = { archive: true };
  let currentProject = project;
  const paint = () => render(lifecycle.html(currentProject, support));
  lifecycle = mountProjectLifecycle(host, document.querySelector("#overlay"), {
    context: { deviceId, rpc }, project: () => currentProject, support: () => support, current: () => true, paint,
  });
  record = watchSettingsRecord(address, cached => {
    currentProject = cached ?? project;
    paint();
  });
  paint();
  return host;
}

describe("project stall thresholds", () => {
  it("paints cached intervals and saves just the changed threshold", async () => {
    await writeCached(address, supported);
    const changed = { ...supported, task_stall_thresholds: { in_progress_secs: 5400, in_review_secs: 86400 } };
    const rpc = vi.fn(async () => changed);
    const page = open(supported, rpc);
    const progress = page.querySelector("#psstallprogress");
    const review = page.querySelector("#psstallreview");
    expect(progress.value).toBe("2");
    expect(review.value).toBe("24");
    expect(page.textContent).toContain("hours");
    expect(rpc).not.toHaveBeenCalled();

    progress.value = "1.5";
    progress.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(async () => expect((await readCached(address)).value).toEqual(changed));
    await vi.waitFor(() => expect(progress.value).toBe("90"));
    expect(progress.dataset.unit).toBe("minutes");
    expect(rpc).toHaveBeenCalledExactlyOnceWith("project.set_task_stall_thresholds", {
      project_id: projectId, in_progress_secs: 5400,
    });
  });

  it("does not offer controls on an older bridge or edits on an archived project", () => {
    const rpc = vi.fn();
    const page = open({ project_id: projectId }, rpc);
    expect(page.querySelector("#psstallprogress")).toBeNull();
    lifecycle.dispose();
    record.dispose();
    open({ ...supported, archived_at: 1 }, rpc);
    const review = page.querySelector("#psstallreview");
    expect(review.readOnly).toBe(true);
    review.value = "12";
    review.dispatchEvent(new Event("change", { bubbles: true }));
    expect(rpc).not.toHaveBeenCalled();
  });
});
