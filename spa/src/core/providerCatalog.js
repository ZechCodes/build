import { dynamicHarnesses, dynamicHarnessLabel, isDynamicHarness } from "./dynamicModelCatalog.js";

const PROVIDER_FAMILIES = [
  {
    key: "claude",
    genericLabel: "Claude Code",
    shortName: "Claude",
    fallbackCarrierId: "claude_adk",
    modeCarrierIds: { headless: "claude_adk", tui: "claude" },
    carriers: [
      { id: "claude_adk", label: "Claude Code" },
      { id: "claude", label: "Claude Code TUI" },
    ],
  },
  {
    key: "codex",
    genericLabel: "Codex",
    shortName: "Codex",
    fallbackCarrierId: "codex",
    modeCarrierIds: { headless: "codex_app_server", tui: "codex" },
    carriers: [
      { id: "codex_app_server", label: "Codex", requiresProviderCatalog: true },
      { id: "codex", label: "Codex TUI" },
    ],
  },
  {
    key: "pi",
    genericLabel: "Pi",
    shortName: "Pi",
    fallbackCarrierId: "pi",
    modeCarrierIds: {},
    requiresInstalled: true,
    carriers: [{ id: "pi", label: "Pi TUI" }],
  },
];

export const STARTABLE_PROVIDERS = PROVIDER_FAMILIES.flatMap((family) =>
  family.carriers.map(({ id, label }) => ({ id, label })),
);

const PROVIDER_LABELS = Object.fromEntries(
  STARTABLE_PROVIDERS.map((provider) => [provider.id, provider.label]),
);

export function providerLabel(providerId) {
  if (!providerId) return "Agent";
  return PROVIDER_LABELS[providerId] || dynamicHarnessLabel(providerId) || String(providerId);
}

function providerFamilyForCarrier(providerId) {
  return PROVIDER_FAMILIES.find((family) =>
    family.carriers.some((carrier) => carrier.id === providerId),
  );
}

/** What a conversation calls the harness on the other side of it: the family's
 *  one-word name, whichever carrier runs it. A carrier's label says how the
 *  agent is run ("Claude Code TUI"); a reader is talking to "Claude". */
export function providerShortName(providerId) {
  return providerFamilyForCarrier(providerId)?.shortName || providerLabel(providerId);
}

/** The family a carrier belongs to — the key a per-harness preference is kept
 *  under — or the carrier's own name when it belongs to none. */
export function providerFamilyKey(providerId) {
  return providerFamilyForCarrier(providerId)?.key || String(providerId || "");
}

export function providerInSameFamily(providers, providerId) {
  const family = providerFamilyForCarrier(providerId);
  return family?.carriers.find((carrier) =>
    providers.some((provider) => provider.id === carrier.id),
  )?.id || "";
}

function carrierForMode(family, mode) {
  const id = family.modeCarrierIds[mode];
  return family.carriers.find((carrier) => carrier.id === id);
}

function explicitCarrierId(family, catalog) {
  const carrier = carrierForMode(family, catalog?.agent_modes?.[family.key]);
  if (!carrier) return "";
  if (!carrier.requiresProviderCatalog) return carrier.id;
  return catalog.providers?.some((provider) => provider.id === carrier.id)
    ? carrier.id
    : family.fallbackCarrierId;
}

function selectedCarrierId(family, catalog) {
  const explicit = explicitCarrierId(family, catalog);
  if (explicit) return explicit;
  const defaultCarrier = family.carriers.find(
    (carrier) => carrier.id === catalog?.default_provider,
  );
  if (!defaultCarrier) return family.fallbackCarrierId;
  if (!defaultCarrier.requiresProviderCatalog) return defaultCarrier.id;
  return catalog.providers?.some((provider) => provider.id === defaultCarrier.id)
    ? defaultCarrier.id
    : family.fallbackCarrierId;
}

function flatCatalogProviderId(defaultProviderId) {
  if (isDynamicHarness(defaultProviderId)) return STARTABLE_PROVIDERS[0].id;
  const family = providerFamilyForCarrier(defaultProviderId);
  const carrier = family?.carriers.find(({ id }) => id === defaultProviderId);
  return carrier?.requiresProviderCatalog
    ? family.fallbackCarrierId
    : defaultProviderId || STARTABLE_PROVIDERS[0].id;
}

export function normalizeModelCatalog(catalog, deviceId = "") {
  if (catalog?.providers?.length) {
    const legacy = catalog.providers.filter(({ id }) => !isDynamicHarness(id));
    const providers = [
      ...legacy.map((provider) => provider.id === "pi" ? { ...provider, label: providerLabel("pi") } : provider),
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
  if (isDynamicHarness(providerId)) return { id: providerId, label: providerLabel(providerId), models: [], efforts: [] };
  return providers[0] || { models: [], efforts: [] };
}

function familyAvailable(family, providers) {
  if (!family.requiresInstalled) return true;
  return providers.some((provider) => provider.id === family.fallbackCarrierId && provider.installed);
}

export function creatableCatalog(catalog) {
  const servedProviders = (catalog && catalog.providers) || [];
  const providers = PROVIDER_FAMILIES.filter((family) => familyAvailable(family, servedProviders)).map((family) => {
    const id = selectedCarrierId(family, catalog);
    const servedProvider = servedProviders.find((provider) => provider.id === id) || {};
    return {
      id,
      label: id === "pi" ? providerLabel(id) : family.genericLabel,
      installed: servedProvider.installed,
      models: servedProvider.models || [],
      efforts: servedProvider.efforts || [],
      cli_name: servedProvider.cli_name,
      cli_version: servedProvider.cli_version,
      unavailable: servedProvider.unavailable || [],
    };
  });
  providers.push(...servedProviders.filter(({ dynamic }) => dynamic));
  return { ...catalog, providers };
}
