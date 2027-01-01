// The dynamic extension names a harness and its upstream providers separately.
const LABELS = Object.freeze({ opencode: "OpenCode", pi_rpc: "Pi" });
export const DYNAMIC_MODEL_UPDATE = "This device does not offer this harness. Update or reconnect the bridge, or choose another harness.";
const DYNAMIC_CATALOG_CAPABILITY = "models.dynamicCatalog";

export const isDynamicHarness = (id) => Object.hasOwn(LABELS, id);
export const dynamicHarnessLabel = (id) => isDynamicHarness(id) ? LABELS[id] : "";
export const dynamicCatalogAdvertised = (capabilities) => capabilities?.models?.dynamicCatalog === true;
export const advertisesDynamicModels = (greeting) =>
  Array.isArray(greeting?.capabilities) && greeting.capabilities.includes(DYNAMIC_CATALOG_CAPABILITY);

// Explicit selections can survive a reconnect in form drafts or a durable
// creation request. Read the harness from their wire placement.
export function requestUsesDynamicModel(params) {
  if (!params) return false;
  const { provider, default_harness, assignee, reviewer, project_agent, project, role_models } = params;
  return [provider, default_harness, assignee?.provider, reviewer?.provider,
    project_agent?.provider, project?.project_agent?.provider].some(isDynamicHarness)
    || Array.isArray(role_models) && role_models.some((row) => isDynamicHarness(row.provider));
}

export function dynamicModelProviderId(modelId) {
  const slash = modelId.indexOf("/");
  return slash > 0 ? modelId.slice(0, slash) : "";
}

export function dynamicHarnesses(catalog, deviceId) {
  if (catalog?.dynamic_catalog_supported !== true) return [];
  const aware = catalog.dynamic_harnesses_with_completeness;
  const legacy = catalog.dynamic_harnesses;
  const offers = [...(Array.isArray(aware) ? aware : []), ...(Array.isArray(legacy) ? legacy : [])];
  const seen = new Set();
  return offers.flatMap((offer) => {
    if (!isDynamicHarness(offer?.id) || seen.has(offer.id)) return [];
    seen.add(offer.id);
    return [projectHarness(offer, deviceId, catalog.dynamic_catalog_stale === true)];
  });
}

function projectHarness(offer, deviceId, stale) {
  const upstream = Array.isArray(offer.providers) ? offer.providers : [];
  return {
    id: offer.id, label: dynamicHarnessLabel(offer.id), installed: true, deviceId,
    dynamic: { discovery: offer.discovery, upstream, complete: offer.complete !== false,
      dropped: offer.dropped_models > 0, stale },
    models: upstream.flatMap((provider) => (provider.models || []).map((model) => ({
      ...model, supports_effort: model.efforts?.length > 0,
    }))),
    efforts: [],
  };
}

const DISCOVERY_MESSAGES = {
  unavailable: {
    pi_rpc: "Check that Pi can run. If you installed Pi with npm, use Node.js 22.19.0 or newer.",
    opencode: "Check that the native OpenCode executable is installed and can run.",
  },
  unsupported_version: {
    pi_rpc: "Update Pi to a stable 1.x release (1.4.0 or newer).",
    opencode: "Update OpenCode to a stable 2.x release (2.6.7 or newer).",
  },
  timed_out: "Model discovery timed out.",
  failed: "Model discovery failed.",
  catalog_too_large: "The catalog is too large to load.",
};

function discoveryError(id, code) {
  if (!Object.hasOwn(DISCOVERY_MESSAGES, code)) return DISCOVERY_MESSAGES.failed;
  const message = DISCOVERY_MESSAGES[code];
  if (typeof message === "string") return message;
  return Object.hasOwn(message, id) ? message[id] : DISCOVERY_MESSAGES.failed;
}

export function dynamicDiscoveryNote(offer) {
  const { discovery, stale, dropped, complete } = offer.dynamic;
  if (discovery?.state === "error") return discoveryError(offer.id, discovery.code);
  if (discovery?.state !== "ready") return "Loading models…";
  if (stale) return "Showing cached models. Refresh to check for changes.";
  if (!complete || dropped) return "This model list is incomplete.";
  if (!offer.models.length) return "No models were found on this device.";
  return "";
}

export function dynamicProviderRemedy(harness, provider) {
  if (provider?.auth === "signed_out") {
    return harness === "opencode"
      ? `Sign in on this device with opencode auth login ${provider.id}.`
      : `Sign in on this device with /login ${provider.id} in Pi.`;
  }
  if (provider?.availability === "unavailable") return "This provider is unavailable on the device. Check its configuration, then refresh.";
  return "";
}

export function dynamicModelIssue(offer, modelId) {
  if (!modelId) return "";
  const provider = offer.dynamic.upstream.find(({ id }) => id === dynamicModelProviderId(modelId));
  const remedy = dynamicProviderRemedy(offer.id, provider);
  if (remedy) return remedy;
  if (offer.dynamic.discovery?.state !== "ready") return dynamicDiscoveryNote(offer);
  if (offer.models.some(({ id }) => id === modelId)) return "";
  if (!offer.dynamic.complete || offer.dynamic.dropped || offer.dynamic.stale) return "Model could not be confirmed in this list.";
  return "Model is missing from the device catalog.";
}
