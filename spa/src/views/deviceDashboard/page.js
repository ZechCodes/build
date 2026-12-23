// A device's dashboard: the whole machine on one page, and one of its projects
// on another, both in the dialog that asks for them (dialog.js). Both paint
// from the cache, and while either is open the machine's readings are asked for
// again every few seconds (core/deviceMetricsRefresh.js).
//
// What a feature adds stands in a host of its own and is mounted once: this page
// repaints around it. A feature that moves its own place (a range, a day) tells
// the page, which writes the link as a new history entry and leaves the feature
// standing. Back, Forward and a pasted link mount it again at the place named.

import { connectionLabelOf, onConnectionsChanged } from "../../core/deviceConnections.js";
import { knownDeviceContext } from "../../core/deviceContexts.js";
import { deviceOverviewRoute, deviceProjectRoute } from "../../core/deviceDashboardRoute.js";
import { deviceMethodSupport, onDeviceMethodSupportChanged, readDeviceMethodSupport } from "../../core/deviceMethodSupport.js";
import { deviceMetricsOf, onDeviceMetricsChanged, readDeviceMetrics } from "../../core/deviceMetrics.js";
import { keepDeviceMetricsFresh } from "../../core/deviceMetricsRefresh.js";
import { deviceReadings } from "../../core/deviceReadings.js";
import { deviceWork } from "../../core/deviceWork.js";
import { retainMarkup } from "../../core/retainedMarkup.js";
import { hashFromRoute } from "../../core/router.js";
import { refreshFeed, subscribeFeed } from "../../core/taskFeed.js";
import { esc } from "../../core/text.js";
import { deviceFor, onDevicesChanged, readCachedDevices } from "../../devices.js";
import { deviceProjectsPanelHtml, mountDeviceProjects } from "../deviceProjects.js";
import { connectionHtml, projectWork, readingsHtml, workHtml } from "./overview.js";
import { DASHBOARD_FEATURES } from "./sections.js";

/** The age beside a reading moves even when no new reading arrives. */
const AGE_TICK_MS = 1000;

const deviceName = (deviceId) => deviceFor(deviceId)?.name || "Device";
const href = (route) => esc(hashFromRoute(route));

const frameHtml = (nav) => `<div class="device-dashboard">
  <header class="device-dashboard-head">
    <nav class="device-dashboard-nav" aria-label="Device">${nav}</nav>
    <h1 id="device-dialog-title" tabindex="-1" data-dashboard-title></h1>
  </header>
  <p data-dashboard-unpaired hidden>This device isn’t paired with your account. <a href="#/account/settings/devices">See your devices</a></p>
  <div data-dashboard-body></div>
</div>`;

/** The parts every dashboard page has: somewhere to put what must stop when
 *  the page goes, and a line in place of it all for a device the account does
 *  not have. */
function standPage(root, nav, deviceId) {
  root.innerHTML = frameHtml(nav);
  const stops = [];
  let listed = false;
  let standing = true;
  const showPresence = () => {
    const unpaired = listed && !deviceFor(deviceId);
    root.querySelector("[data-dashboard-unpaired]").hidden = !unpaired;
    for (const part of root.querySelectorAll(".device-dashboard-nav, [data-dashboard-body]")) part.hidden = unpaired;
  };
  void readCachedDevices().then(() => {
    if (!standing) return;
    listed = true;
    showPresence();
  });
  stops.push(onDevicesChanged(showPresence));
  return {
    title: root.querySelector("[data-dashboard-title]"),
    body: root.querySelector("[data-dashboard-body]"),
    until: (...added) => stops.push(...added),
    dispose() {
      standing = false;
      for (const stop of stops.splice(0).reverse()) stop?.();
    },
  };
}

function mountFeature(page, mount, options) {
  if (!mount) return;
  const host = page.body.appendChild(document.createElement("section"));
  const mounted = mount(host, options);
  page.until(() => mounted?.dispose());
}

function mountReadings(page, deviceId) {
  const paint = retainMarkup(page.body.appendChild(document.createElement("section")));
  const repaint = () =>
    paint(connectionHtml(connectionLabelOf(deviceId)) + readingsHtml(deviceReadings(deviceMetricsOf(deviceId), deviceMethodSupport(deviceId, "device.metrics"))));
  const whenOurs = (changed) => { if (changed === deviceId) repaint(); };
  repaint();
  const tick = setInterval(repaint, AGE_TICK_MS);
  page.until(
    onConnectionsChanged(repaint),
    onDeviceMetricsChanged(whenOurs),
    onDeviceMethodSupportChanged(whenOurs),
    keepDeviceMetricsFresh(() => [deviceId]),
    () => clearInterval(tick),
  );
  void readDeviceMetrics(deviceId);
  void readDeviceMethodSupport(deviceId);
}

/** The projects paint from their own record, and each row's work from the feed. */
function mountWork(page, deviceId, options) {
  const paint = retainMarkup(page.body.appendChild(document.createElement("section")));
  const projects = page.body.appendChild(document.createElement("section"));
  projects.innerHTML = deviceProjectsPanelHtml();
  let work = deviceWork(null, deviceId);
  let repaintProjects = () => {};
  const repaint = (feed) => {
    work = deviceWork(feed, deviceId);
    paint(workHtml(work));
    repaintProjects();
  };
  repaint(null);
  page.until(subscribeFeed(repaint));
  void mountDeviceProjects(projects, {
    deviceId,
    callRpc: (...asked) => knownDeviceContext(deviceId).rpc(...asked),
    // The rail is where a new project is looked for next.
    onProjectCreated: (_project, target) => refreshFeed(target.id),
    onReachable: (retry) => page.until(onConnectionsChanged(retry)),
    work: {
      projects: () => work.projects.map(({ id, name }) => ({ project_id: id, name })),
      of: (projectId) => projectWork(work, deviceId, projectId, options),
      watch: (repaintRows) => { repaintProjects = repaintRows; },
    },
  });
}

function mountOverview(root, { id, range }, { move, features }) {
  const page = standPage(root, `<a href="${href({ name: "device", id })}" id="device-dashboard-settings">Device settings</a>`, id);
  const title = () => { page.title.textContent = deviceName(id); };
  title();
  page.until(onDevicesChanged(title));
  mountReadings(page, id);
  mountFeature(page, features.metricHistory, {
    deviceId: id,
    range,
    onRangeChange: (next) => move(deviceOverviewRoute(id, next)),
  });
  mountWork(page, id, { ownPage: Boolean(features.projectActivity) });
  return page;
}

function mountProject(root, { id, project, day }, { move, features }) {
  const page = standPage(root, `<a href="${href(deviceOverviewRoute(id))}" data-dashboard-overview></a>`, id);
  const overview = root.querySelector("[data-dashboard-overview]");
  const nameDevice = () => { overview.textContent = `${deviceName(id)} overview`; };
  nameDevice();
  const nameProject = (feed) => {
    const known = deviceWork(feed, id).projects.find((candidate) => candidate.id === project);
    page.title.textContent = known?.name || project;
  };
  nameProject(null);
  page.until(onDevicesChanged(nameDevice), subscribeFeed(nameProject));
  mountFeature(page, features.projectActivity, {
    deviceId: id,
    projectId: project,
    day,
    onDayChange: (next) => move(deviceProjectRoute(id, project, next)),
  });
  return page;
}

/** Draws the page `route` names in `root`, and answers with its `dispose`.
 *  `move` records a place a feature has moved to itself, and `features` is what
 *  stands on the page beside its own facts (sections.js). */
export function renderDeviceDashboard(root, route, { move, features = DASHBOARD_FEATURES }) {
  if (route.page !== "project") return mountOverview(root, route, { move, features });
  if (features.projectActivity) return mountProject(root, route, { move, features });
  const overview = deviceOverviewRoute(route.id);
  history.replaceState(history.state, "", hashFromRoute(overview));
  return mountOverview(root, overview, { move, features });
}
