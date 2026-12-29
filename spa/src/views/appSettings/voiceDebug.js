import { BUILD_VOICE_ADAPTER } from "../../core/voiceAgent/serviceIdentity.js";

export const voiceDebugPanel = (writeStatus) => `
  <section class="panel">
    <h2>Private voice logs</h2>
    <p id="voice-agent-debug-warning" class="settings-intro">Build saves tool names, brief outcomes, permission decisions and session events on the bridge device. The logs may include words you dictated in tool arguments. Mute stops microphone input. Tool details for a request you finished saying before muting may be saved afterward if Build can tie them to that request. Text reported by supported voice services, such as what they heard and said, may be saved in their own logs, including a later reply to that request. Secrets in unusual formats may be saved. Anyone who can access the bridge’s operating-system account may read the logs on that device.</p>
    <label class="voice-settings-toggle">
      <input id="voice-agent-local-debug" type="checkbox" aria-describedby="voice-agent-debug-warning voice-agent-debug-effect voice-agent-debug-service voice-agent-local-debug-status"> Save private voice logs
    </label>
    ${writeStatus("voice-agent-local-debug")}
    <p id="voice-agent-debug-effect" class="settings-intro">Off by default. Turning it on applies the next time you press Start for this service. Turning it off ends the session and discards Build records still waiting to be written.</p>
    <dl class="voice-debug-locations">
      <dt>Bridge log directory</dt>
      <dd id="voice-agent-debug-bridge-path"></dd>
      <dt>Voice service log directory</dt>
      <dd id="voice-agent-debug-service-path">Unavailable</dd>
    </dl>
    <p id="voice-agent-debug-service" class="settings-intro"></p>
  </section>`;

export function voiceDebugFields(root) {
  return {
    localDebug: root.querySelector("#voice-agent-local-debug"),
    debugBridgePath: root.querySelector("#voice-agent-debug-bridge-path"),
    debugService: root.querySelector("#voice-agent-debug-service"),
  };
}

function serviceDetails(row, offered) {
  if (!row?.id) return "Choose a registered service to check for private voice logs.";
  if (offered) return "This service can save its own diagnostics, which may include what it heard and said.";
  if (row.adapter === BUILD_VOICE_ADAPTER && !row.features) return "Refresh to check whether this service can save its own diagnostics.";
  return "Speech recognition, spoken replies, model mode and service version are unavailable from this service.";
}

function debugDetails(inventory, row) {
  if (!inventory?.localDebug) return {};
  return { bridgePath: inventory.debug_log_path, serviceOffersDebug: row?.features?.includes("local_debug") === true };
}

const debugAvailable = (row, path) => Boolean(path && row?.id && row.state !== "incompatible");

export function paintVoiceDebug(controls, { row, inventory, editingService, debugEnabled }) {
  const { bridgePath, serviceOffersDebug } = debugDetails(inventory, row);
  controls.localDebug.checked = editingService && debugEnabled;
  controls.localDebug.disabled = !(editingService && (debugEnabled || debugAvailable(row, bridgePath)));
  controls.debugBridgePath.textContent = bridgePath ?? "Unavailable";
  controls.debugService.textContent = serviceDetails(row, serviceOffersDebug);
}
