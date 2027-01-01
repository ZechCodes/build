import { compare, parse } from "./bridgeApi/semver.js";
import { dynamicHarnesses, dynamicHarnessLabel, isDynamicHarness } from "./dynamicModelCatalog.js";

// Existing conversations keep their exact carrier and catalog. Only new work
// resolves old preferences to a native provider, even on a pre-launch bridge.
export const STARTABLE_PROVIDERS = [
  { id: "claude_adk", label: "Claude Code" },
  { id: "codex_app_server", label: "Codex" },
];

export function creationProviderId(id) {
  if (id === "claude") return "claude_adk";
  if (id === "pi") return "pi_rpc";
  return id === "codex" ? "codex_app_server" : id;
}

export function creationChoice(choice) {
  const provider = creationProviderId(choice.provider);
  return provider === choice.provider ? choice : { ...choice, provider };
}

export function providerLabel(providerId) {
  if (!providerId) return "Agent";
  const id = creationProviderId(providerId);
  return STARTABLE_PROVIDERS.find(provider => provider.id === id)?.label
    || dynamicHarnessLabel(id) || String(id);
}

export function providerShortName(providerId) {
  return providerFamilyKey(providerId) === "claude" ? "Claude" : providerLabel(providerId);
}

export function providerFamilyKey(providerId) {
  if (providerId === "claude_adk") return "claude";
  if (providerId === "codex_app_server") return "codex";
  return String(providerId || "");
}

export function providerInSameFamily(providers, providerId) {
  const id = creationProviderId(providerId);
  return providers.some(provider => provider.id === id) ? id : "";
}

// A flat list has no evidence that the device serves the Codex app server.
function flatCatalogProviderId(id) {
  if (!id || isDynamicHarness(id)) return "claude_adk";
  return id === "codex_app_server" ? "codex" : id;
}

export function normalizeModelCatalog(catalog, deviceId = "") {
  if (catalog?.providers?.length) {
    const legacy = catalog.providers.filter(({ id }) => !isDynamicHarness(id));
    const providers = [
      ...legacy.map(provider => ({ ...provider, label: providerLabel(provider.id) })),
      ...dynamicHarnesses(catalog, deviceId),
    ];
    return { ...catalog, providers };
  }
  const id = flatCatalogProviderId(catalog?.default_provider);
  return {
    default_provider: id,
    providers: [{
      id,
      label: providerLabel(id),
      models: catalog?.models || [],
      efforts: catalog?.efforts || [],
    }],
  };
}

export function catalogForProvider(catalog, providerId) {
  const providers = catalog.providers || [];
  const offer = providers.find((provider) => provider.id === providerId);
  if (offer) return offer;
  if (isDynamicHarness(providerId)) {
    const missing = { id: providerId, label: providerLabel(providerId), models: [], efforts: [] };
    if (providerId === "pi_rpc") missing.unavailableReason = "Pi is unavailable on this device.";
    return missing;
  }
  return providers[0] || { models: [], efforts: [] };
}

// The app server checks this same floor in codex_app_server/state.rs.
// A missing version means discovery has not finished yet.
const CODEX_MINIMUM = "0.153.0";

function codexUnavailable(row) {
  if (!row || row.installed === false) return "Codex is unavailable. This device needs the Codex app server.";
  if (parse(row.cli_version) && compare(row.cli_version, CODEX_MINIMUM) < 0) {
    return `Codex is unavailable. Update Codex to ${CODEX_MINIMUM} or newer to run the app server.`;
  }
  return "";
}

export function creatableCatalog(catalog) {
  const served = catalog?.providers || [];
  const providers = STARTABLE_PROVIDERS.map(({ id, label }) => {
    const row = served.find(provider => provider.id === id);
    const offer = { models: [], efforts: [], unavailable: [], ...row, id, label };
    if (id === "codex_app_server" && served.length) {
      const reason = row?.unavailableReason || codexUnavailable(row);
      if (reason) return { ...offer, unavailableReason: reason, installed: false };
    }
    return offer;
  });
  providers.push(...served.filter(({ dynamic }) => dynamic));
  return { ...catalog, default_provider: creationProviderId(catalog?.default_provider), providers };
}
