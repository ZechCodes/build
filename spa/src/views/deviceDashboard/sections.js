// What stands on a device's dashboard besides its own facts. A feature sets its
// entry once its view exists; until then nothing on the page mentions it, and
// a project row links to the ordinary project page.
//
// One writer at a time: the dashboard shell, then #276, then #277.

import { mountMetricHistory } from "./metricHistory.js";

export const DASHBOARD_FEATURES = Object.freeze({
  /** `(host, { deviceId, range, onRangeChange }) => { dispose() }` */
  metricHistory: mountMetricHistory,
  /** `(host, { deviceId, projectId, day, onDayChange }) => { dispose() }` */
  projectActivity: null,
});
