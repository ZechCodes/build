import { createDeviceConnectionAttempts } from "./deviceConnectionAttempts.js";

const HEAD_START_MS = 100;
const unstable = (link) => link && (link.app.isClosed?.() || link.recovery.snapshot().recovering);

// The order is a hint, never authority. Only the current, authenticated list
// can supply eligible addresses. Leave the ordinary RTC-only dial untouched.
export function automaticPlan(https, rtc, preferred) {
  // A later registration can join this plan. Keep its identity distinct
  // from a WebRTC pin even while there is only one route.
  if (!https.length) return rtc && { ...rtc, automaticKey: JSON.stringify([rtc.key]) };
  const direct = https.filter((route) => route.source !== "hosted");
  const tunnel = https.find((route) => route.source === "hosted");
  const order = [preferred, direct[0], rtc, ...direct.slice(1), tunnel];
  const automaticRoutes = [...new Set(order.filter(Boolean))];
  const [first] = automaticRoutes;
  const automaticKey = JSON.stringify(automaticRoutes.map((route) => route.key).sort());
  return { ...first, automaticRoutes, automaticKey };
}

// Each provisional path has its own attempt. Only commit(), called immediately
// after a validated hello and before synchronous adoption, may close its peers.
export function raceAutomatic(routes, parent, { current, choose, dial }) {
  const owners = createDeviceConnectionAttempts();
  const running = new Map();
  const queue = [...routes];
  let next;
  let winner;
  const stop = (route) => {
    const active = running.get(route);
    if (!active) return;
    running.delete(route);
    clearTimeout(active.limit);
    owners.retire(route.key);
    active.controller.abort();
  };
  const cancel = () => {
    clearTimeout(next);
    for (const route of running.keys()) stop(route);
  };
  return new Promise((resolve, reject) => {
    const fail = (error) => {
      cancel();
      reject(error);
    };
    const commit = (route, link) => {
      if (winner || !running.has(route) || !current() || unstable(link)) {
        throw new Error("Automatic candidate superseded");
      }
      choose(route);
      winner = route;
      clearTimeout(running.get(route).limit);
      clearTimeout(next);
      for (const other of running.keys()) if (other !== route) stop(other);
    };
    const failed = (route, error) => {
      if (!running.has(route)) return;
      stop(route);
      if (winner || error.securityCritical || !queue.length && !running.size) fail(error);
      else start();
    };
    function start() {
      clearTimeout(next);
      if (!parent.isCurrent() || !current()) return fail(new Error("Automatic attempt superseded"));
      const route = queue.shift();
      if (!route) return;
      const controller = new AbortController();
      const limit = setTimeout(() => failed(route, new Error("Connection timed out")), route.kind === "http" ? 5000 : 20000);
      running.set(route, { controller, limit });
      if (queue.length) next = setTimeout(start, HEAD_START_MS);
      const candidate = { commit: (link) => commit(route, link), signal: controller.signal };
      void owners.forDevice(route.key).connect((child) => dial(route, child, candidate)).then((context) => {
        if (route !== winner) return failed(route, new Error("Missing verified greeting"));
        parent.release(owners);
        resolve(context);
      }, (error) => failed(route, error));
    }
    if (parent.own(owners, () => fail(new Error("Automatic attempt cancelled")))) start();
  });
}
