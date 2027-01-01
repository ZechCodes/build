import { automaticPlan } from "./automaticRoutes.js";
import { pairingOf } from "./connectionChoices.js";
import { readUiRecord } from "./localUiStore.js";
import { uiAddress, updateUiState } from "./localUiState.js";

const rows = (value) => Array.isArray(value) ? value.filter(Boolean) : [];
const routeId = (route) => route.optionId ?? route.source ?? route.kind;

// Account-local scheduling hint only. Persist no origin, grant, or session.
// A sibling's renewal must not cause a live winning path to reconnect.
export function createAutomaticHistory(accountId, current) {
  const address = uiAddress({ entityId: accountId, view: "account", kind: "automatic-routes" });
  const active = new Map();
  const saved = new Map();
  const write = (deviceId, hint) => updateUiState(address, (value) => {
    const next = rows(value).filter((row) => row.deviceId !== deviceId);
    if (hint) next.push(hint);
    return next;
  }, current);
  return {
    async restore() {
      const value = (await readUiRecord(address))?.value;
      if (current()) for (const row of rows(value)) saved.set(row.deviceId, row);
    },
    plan(device, https, rtc) {
      const routes = rtc ? [...https, rtc] : https;
      const pairing = pairingOf(device);
      const winner = active.get(device.id);
      if (winner?.pairing === pairing) {
        const route = routes.find((item) => item.key === winner.key);
        if (route) {
          // Report the live transport to callers, but schedule the next
          // connection independently. Never inherit another route's fields.
          const { automaticRoutes } = automaticPlan(https, rtc, route);
          return { ...route, automaticRoutes, automaticKey: winner.routeSetKey };
        }
      }
      const hint = saved.get(device.id);
      const preferred = hint?.pairing === pairing ? routes.find((route) => routeId(route) === hint.route) : null;
      return automaticPlan(https, rtc, preferred);
    },
    choose(device, selection, route) {
      // Reuse only the route set. A sibling tab can change the restriction
      // between dials, so the planner must always apply the current policy.
      const routeSetKey = selection.routeSetKey ?? selection.automaticKey;
      active.set(device.id, { pairing: pairingOf(device), key: route.key, routeSetKey });
    },
    async remember(device, route) {
      const hint = { deviceId: device.id, pairing: pairingOf(device), route: routeId(route) };
      const old = saved.get(device.id);
      if (old?.pairing === hint.pairing && old.route === hint.route) return;
      saved.set(device.id, hint);
      await write(device.id, hint);
    },
    retire(deviceId) { active.delete(deviceId); },
    async forget(deviceId) {
      active.delete(deviceId);
      if (saved.delete(deviceId)) await write(deviceId, null);
    },
    async prune(devices, isLatest) {
      const pairings = new Map(devices.map((device) => [device.id, pairingOf(device)]));
      const belongs = (row) => pairings.get(row.deviceId) === row.pairing;
      if (!current() || !isLatest()) return;
      for (const [id, row] of active) if (pairings.get(id) !== row.pairing) active.delete(id);
      const retired = [...saved.values()].filter((row) => !belongs(row));
      for (const row of retired) saved.delete(row.deviceId);
      if (retired.length) await updateUiState(address, (value) => rows(value).filter(belongs), () => current() && isLatest());
    },
  };
}
