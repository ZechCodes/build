// What stands on a device's dashboard besides its own facts. A feature sets its
// entry once its view exists; without one nothing on the page mentions it, and
// a project row links to the ordinary project page.

import { mountMetricHistory } from "./metricHistory.js";
import { mountProjectActivity } from "./projectActivity.js";

export const DASHBOARD_FEATURES = Object.freeze({
  /** `(host, { deviceId, range, onRangeChange }) => { dispose() }` */
  metricHistory: mountMetricHistory,
  /** `(host, { deviceId, projectId, day, onDayChange }) => { dispose() }` */
  projectActivity: mountProjectActivity,
});
