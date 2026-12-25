// The icon an agent wears: the project's own agent wears the project's, every
// other one its provider's logo. Harness artwork is trusted, bundled source;
// unknown provider ids receive the app's neutral agent mark rather than
// borrowing a known provider's identity.

import codexIcon from "../assets/harnesses/codex.svg?raw";
import claudeIcon from "../assets/harnesses/claude.svg?raw";
import opencodeIcon from "../assets/harnesses/opencode.svg?raw";
import opencodeDarkIcon from "../assets/harnesses/opencode-dark.svg?raw";
import piIcon from "../assets/harnesses/pi.svg?raw";
import { ICON_AGENT, ICON_PROJECT } from "./icons.js";
import { providerLabel } from "./providerCatalog.js";
import { esc } from "./text.js";

const ICONS_BY_PROVIDER = new Map([
  ["claude", claudeIcon],
  ["claude_adk", claudeIcon],
  ["codex", codexIcon],
  ["codex_app_server", codexIcon],
  ["opencode", opencodeIcon],
  ["pi", piIcon],
]);

/** Bundled icon markup for a wire provider id, neutral when it is unknown. */
export function harnessIcon(providerId) {
  return ICONS_BY_PROVIDER.get(providerId) || ICON_AGENT;
}

const openCodeIconHtml = () =>
  `<span class="rail-harness-icon-variant rail-harness-icon-light">${opencodeIcon}</span>`
  + `<span class="rail-harness-icon-variant rail-harness-icon-dark">${opencodeDarkIcon}</span>`;

/** A provider's logo as a decorative mark. For an agent, use `agentIconHtml`. */
export function harnessIconHtml(providerId) {
  const knownProvider = ICONS_BY_PROVIDER.has(providerId);
  const icon = providerId === "opencode" ? openCodeIconHtml() : harnessIcon(providerId);
  return `<span class="rail-harness-icon" data-harness-icon="${knownProvider ? providerId : "unknown"}" aria-hidden="true">${icon}</span>`;
}

/**
 * The mark of one agent, and the one place that chooses between the project's
 * icon and a provider's logo. `isProjectAgent` is what the cached roster says
 * (core/projectPin.js); a caller that cannot tell leaves it out, and the logo
 * stands. The tooltip names the provider the logo would have shown.
 */
export function agentIconHtml({ provider = "", isProjectAgent = false } = {}) {
  if (!isProjectAgent) return harnessIconHtml(provider);
  const title = provider ? ` title="Project agent · ${esc(providerLabel(provider))}"` : "";
  return `<span class="rail-harness-icon" data-harness-icon="project"${title} aria-hidden="true">${ICON_PROJECT}</span>`;
}

/** The same choice where agents wear the robot, not their provider's logo. */
export const agentGlyph = (isProjectAgent) => (isProjectAgent ? ICON_PROJECT : ICON_AGENT);
