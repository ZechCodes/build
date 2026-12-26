// What stands on a device's dashboard besides its own facts. A feature sets its
// entry once its view exists; without one nothing on the page mentions it, and
// a link to a project's activity opens the device's overview.

import { mountMetricHistory } from "./metricHistory.js";
import { mountProjectActivity } from "./projectActivity.js";

export const DASHBOARD_FEATURES = Object.freeze({
  /** `(host, { deviceId, range, onRangeChange }) => { dispose() }` */
  metricHistory: mountMetricHistory,
  /** `(host, { deviceId, projectId, day, onDayChange }) => { dispose() }` */
  projectActivity: mountProjectActivity,
});
