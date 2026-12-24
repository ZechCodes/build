// Build-time configuration. Set VITE_RELAY_URL when building for an environment
// where the relay is not the local dev one (production: wss://relay.getbuild.ing).
export const RELAY_URL = import.meta.env?.VITE_RELAY_URL || "ws://localhost:18090";

// An explicit channel marks the deployed dev stack; local Vite mode is separate.
export const BUILD_CHANNEL = import.meta.env?.VITE_BUILD_CHANNEL || "prod";

export const VOICE_PROOF_ENABLED = BUILD_CHANNEL === "dev" || import.meta.env?.DEV;

export function voiceProofBrowser() {
  const windowRef = globalThis.window;
  if (!VOICE_PROOF_ENABLED) return false;
  if (!windowRef) return true;
  if (!voiceDocument(windowRef)) return false;
  return Boolean(windowRef.AudioContext && windowRef.AudioWorkletNode
    && windowRef.navigator.mediaDevices?.getUserMedia && windowRef.AbortSignal.any && windowRef.Promise.withResolvers);
}

const NATIVE_VOICE_METHODS = ["voiceOpen", "voiceSend", "voiceConsume", "voiceClose", "onVoiceEvent"];

/** Whether this desktop app can hold a voice connection for the page. */
export const nativeVoiceApi = (api) => NATIVE_VOICE_METHODS.every((name) => typeof api?.[name] === "function");

const isDesktopApp = ({ buildBridgeHttp, navigator }) =>
  Boolean(buildBridgeHttp) || /\bElectron\//u.test(navigator.userAgent);

const voiceDocument = (windowRef) => windowRef.top === windowRef && windowRef.isSecureContext
  && (!isDesktopApp(windowRef) || nativeVoiceApi(windowRef.buildBridgeHttp));
