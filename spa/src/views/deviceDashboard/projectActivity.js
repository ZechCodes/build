// One project's page on its device's dashboard: the work on it now, when its
// commits were made, and the room its files take.

import { mountActivityCalendar } from "./activityCalendar.js";
import { mountProjectDisk } from "./projectDisk.js";
import { mountProjectWork } from "./projectWork.js";
import "../../styles/projectActivity.css";

/** `day` is the open day as its local date, or nothing. `onDayChange(day)`
 *  hears a reader open another, or `undefined` when they close it. */
export function mountProjectActivity(host, { deviceId, projectId, day = null, onDayChange = () => {} }) {
  const place = { deviceId, projectId };
  const page = host.appendChild(document.createElement("div"));
  page.className = "project-activity";
  const part = () => page.appendChild(document.createElement("section"));
  const parts = [
    mountProjectWork(part(), place),
    mountActivityCalendar(part(), place, { day, onDayChange }),
    mountProjectDisk(part(), place),
  ];
  return {
    dispose() {
      for (const mounted of parts.splice(0)) mounted.dispose();
      page.remove();
    },
  };
}
