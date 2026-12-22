import { App } from "../../app.js";
import { buildVersionLineHtml, mountBuildVersionLine } from "../../core/buildVersionLine.js";
import { cacheHealthLineHtml, mountCacheHealthLine } from "../../core/cacheHealthLine.js";
import {
  clearConnectionDiagnosticHistory, connectionDiagnosticHistory, connectionDiagnosticReport,
} from "../../core/connectionDiagnostics.js";
import { connectionDiagnosticsPanelHtml, mountConnectionDiagnostics } from "../../core/connectionDiagnosticsPanel.js";

/** The sha this bundle was built at. `dev` for a bundle CI never stamped, which
 *  is what a dev server serves and what the suites see. */
const BUNDLE_VERSION = import.meta.env.VITE_BUILD_VERSION || "dev";

export function mountDiagnosticsSettings({ root, registerDispose }) {
  root.innerHTML = connectionDiagnosticsPanelHtml() + buildVersionLineHtml(BUNDLE_VERSION) + cacheHealthLineHtml();
  mountBuildVersionLine(root, { version: BUNDLE_VERSION, clipboard: navigator.clipboard });
  // Whether the cache every surface paints from is answering (#169): a blank
  // screen with a working cache is the bridge's story, and one without is not.
  registerDispose(mountCacheHealthLine(root));
  registerDispose(mountConnectionDiagnostics(root, {
    history: connectionDiagnosticHistory,
    // The copy and the share carry the whole record — when this tab started and
    // how many events the ring dropped — because a paste that cannot say it is
    // incomplete is what sent #60 looking in the bridge log instead.
    report: connectionDiagnosticReport,
    clear: clearConnectionDiagnosticHistory,
    devices: () => App.devices,
  }));
}
