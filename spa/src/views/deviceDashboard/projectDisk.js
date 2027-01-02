// The room one project's files take, measured only when the reader asks.

import { deviceMethodSupport, onDeviceMethodSupportChanged, readDeviceMethodSupport } from "../../core/deviceMethodSupport.js";
import { keepFresh } from "../../core/projectDetails/keepFresh.js";
import { diskAddress, isMeasuring, measureDisk, refreshDisk } from "../../core/projectDetails/records.js";
import { visibleProjects } from "../../core/spaceView.js";
import { retainMarkup } from "../../core/retainedMarkup.js";
import { watchSettingsRecord } from "../../core/settingsRecords.js";
import { messageOf } from "../../core/text.js";
import { watchTimeUpdates } from "../../core/timeUpdates.js";
import { diskHtml } from "./diskMarkup.js";

const AWAY = "The device can’t be reached right now, so nothing was measured.";

function visibleMeasurement(deviceId, measurement) {
  if (!measurement) return null;
  const shared = measurement.shared.map(item => ({ ...item, projects: visibleProjects(item.projects, deviceId) }));
  return { ...measurement, shared };
}

export function mountProjectDisk(host, place) {
  host.setAttribute("aria-labelledby", "pa-disk-title");
  const paint = retainMarkup(host);
  let held = null;
  let error = null;
  let starting = false;

  const repaint = () => paint(diskHtml(visibleMeasurement(place.deviceId, held?.measurement), {
    projectId: place.projectId,
    measuring: starting || isMeasuring(held),
    queued: held?.state === "queued",
    supported: deviceMethodSupport(place.deviceId, "project.measure_disk"),
    error,
  }));

  const record = watchSettingsRecord(diskAddress(place), (value) => {
    held = value || null;
    repaint();
  });
  const fresh = keepFresh(() => refreshDisk(place), { soon: () => isMeasuring(held) });

  const measure = async () => {
    if (starting) return;
    starting = true;
    error = null;
    repaint();
    const outcome = await measureDisk(place);
    await record.whenPainted();
    starting = false;
    if (!outcome.answered) error = outcome.error ? messageOf(outcome.error) : AWAY;
    repaint();
  };
  const onClick = (event) => {
    if (event.target.closest("[data-measure]:not([aria-disabled=true])")) void measure();
  };

  host.addEventListener("click", onClick);
  repaint();
  const clock = watchTimeUpdates(repaint, 10_000);
  const support = onDeviceMethodSupportChanged((deviceId) => { if (deviceId === place.deviceId) repaint(); });
  void readDeviceMethodSupport(place.deviceId);
  return {
    dispose() {
      host.removeEventListener("click", onClick);
      record.dispose();
      fresh.dispose();
      clock.dispose();
      support();
    },
  };
}
