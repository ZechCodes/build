// Build-time configuration. Set VITE_RELAY_URL when building for an environment
// where the relay is not the local dev one (production: wss://relay.getbuild.ing).
export const RELAY_URL = import.meta.env?.VITE_RELAY_URL || "ws://localhost:18090";

// An explicit channel marks the deployed dev stack; local Vite mode is separate.
export const BUILD_CHANNEL = import.meta.env?.VITE_BUILD_CHANNEL || "prod";

export const VOICE_PROOF_ENABLED = BUILD_CHANNEL === "dev" || import.meta.env?.DEV;

export function voiceProofBrowser() {
  const windowRef = globalThis.window;
  const browser = globalThis.navigator?.userAgent ?? "";
  return VOICE_PROOF_ENABLED && (!windowRef || windowRef.top === windowRef) && !windowRef?.buildBridgeHttp
    && /\b(?:Chrome|Chromium|HeadlessChrome)\//u.test(browser) && !/\bElectron\//u.test(browser);
}
