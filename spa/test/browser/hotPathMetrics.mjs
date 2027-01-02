// Install before navigation so the startup measurements include storage and long tasks.
export function installHotPathMetrics(checkOnly) {
  function observeEndpoint(endpoint) {
    return Array.from(document.querySelectorAll(endpoint.selector)).some((node) =>
      (!endpoint.text || node.textContent.includes(endpoint.text)) && node.checkVisibility({ visibilityProperty: true }));
  }
  if (checkOnly) {
    const ignore = () => {};
    window.__hotPath = { observe: observeEndpoint, record: ignore, watchCommit: ignore, enqueued: ignore,
      applying: ignore, render: (_name, draw) => draw() };
    return;
  }
  const samples = [];
  const longTasks = [];
  const inputEvents = [];
  let pending;
  let commitWatch;
  const queued = new WeakMap();
  if (PerformanceObserver.supportedEntryTypes.includes("longtask")) {
    new PerformanceObserver((list) => longTasks.push(...list.getEntries()))
      .observe({ type: "longtask", buffered: true });
  }
  for (const type of ["click", "keydown", "pointerdown"]) {
    addEventListener(type, (event) => {
      if (event.isTrusted) inputEvents.push({ type, at: event.timeStamp });
    }, true);
  }
  const record = (name, start, end = performance.now()) => samples.push({ name, start, end });
  const wrap = (prototype, method, measure) => {
    const original = prototype[method];
    if (typeof original !== "function") return;
    prototype[method] = function (...args) {
      const start = performance.now();
      const result = original.apply(this, args);
      measure.call(this, result, start, args);
      return result;
    };
  };
  for (const method of ["get", "getAll", "getKey", "getAllKeys", "count", "openCursor", "openKeyCursor", "put", "add", "delete", "clear"]) {
    for (const prototype of [IDBObjectStore.prototype, IDBIndex.prototype]) {
      wrap(prototype, method, (request, start) => {
        request.addEventListener("success", () => record(`idb.${method}`, start), { once: true });
        request.addEventListener("error", () => record("idb.requestError", start), { once: true });
      });
    }
  }
  wrap(IDBObjectStore.prototype, "put", function (_request, _start, args) {
    const observed = commitWatch?.(...args);
    if (observed) this.transaction.addEventListener("complete", observed, { once: true });
  });
  wrap(IDBDatabase.prototype, "transaction", (transaction, start) => {
    transaction.addEventListener("complete", () => record(`idb.${transaction.mode}Transaction`, start), { once: true });
    transaction.addEventListener("abort", () => record("idb.transactionAbort", start), { once: true });
  });
  wrap(IDBFactory.prototype, "open", (request, start) => {
    request.addEventListener("success", () => record("idb.open", start), { once: true });
  });
  for (const method of ["getItem", "setItem", "removeItem"]) {
    wrap(Storage.prototype, method, (_result, start) => record(`webStorage.${method}`, start));
  }
  function arm(endpoint, startAtNavigation, inputType) {
    const armedAt = performance.now();
    const observation = { armedAt };
    pending = observation;
    const check = () => {
      if (pending !== observation) return;
      const inputArrived = !inputType || inputEvents.some((event) => event.at >= armedAt && event.type === inputType);
      if (!inputArrived || !observeEndpoint(endpoint)) return requestAnimationFrame(check);
      observation.endpointAt = performance.now();
      // The first callback observes the state before a paint. The next
      // callback is an upper bound on the intervening paint opportunity.
      requestAnimationFrame(() => {
        observation.frameAt = performance.now();
        observation.start = startAtNavigation ? 0 : armedAt;
      });
    };
    requestAnimationFrame(check);
  }
  window.__hotPath = {
    arm,
    record,
    watchCommit: (watch) => { commitWatch = watch; },
    enqueued: (job) => queued.set(job, performance.now()),
    applying(job) {
      const now = performance.now();
      const entered = queued.get(job);
      if (entered !== undefined) record("push.queue", entered, now);
      return now;
    },
    render(name, draw) {
      const start = performance.now();
      try { return draw(); } finally { record(`render.${name}`, start); }
    },
    ready: () => Number.isFinite(pending?.start),
    observe: (endpoint) => observeEndpoint(endpoint),
    finish(input, startLabel) {
      const { start: armedAt, endpointAt, frameAt } = pending;
      const selected = inputEvents.find((event) => event.at >= armedAt && event.at <= frameAt && event.type === input);
      const explicit = samples.find((sample) => sample.start >= armedAt && sample.start <= frameAt && sample.name === startLabel);
      if (input && !selected) throw new Error("Missing trusted input");
      if (startLabel && !explicit) throw new Error("Missing fixture start");
      const start = selected?.at ?? explicit?.start ?? armedAt;
      pending = null;
      return {
        endpointMs: endpointAt - start,
        frameMs: frameAt - start,
        operations: samples.filter((sample) => sample.start >= start && sample.start <= frameAt && sample.end <= frameAt)
          .map(({ name, start: first, end }) => ({ name, ms: end - first })),
        longTasks: longTasks.filter((task) => task.startTime < frameAt && task.startTime + task.duration > start)
          .map((task) => task.duration),
        paints: start === 0 ? Object.fromEntries(performance.getEntriesByType("paint")
          .map((entry) => [entry.name, entry.startTime])) : {},
      };
    },
    stop: () => { pending = null; },
  };
}

export const distribution = (samples) => {
  const values = samples.filter(Number.isFinite).sort((left, right) => left - right);
  const round = (value) => Number.isFinite(value) ? Number(value.toFixed(3)) : null;
  const rank = (fraction) => round(values[Math.ceil(values.length * fraction) - 1]);
  return {
    n: values.length, totalMs: round(values.reduce((sum, value) => sum + value, 0)),
    p50Ms: rank(.5), p95Ms: rank(.95), p99Ms: rank(.99), maxMs: rank(1),
  };
};

export function summarize(samples) {
  const operations = {};
  for (const sample of samples) {
    for (const operation of sample.operations) (operations[operation.name] ||= []).push(operation.ms);
  }
  return {
    endpoint: distribution(samples.map((sample) => sample.endpointMs)),
    frame: distribution(samples.map((sample) => sample.frameMs)),
    longTasks: distribution(samples.flatMap((sample) => sample.longTasks)),
    layout: distribution(samples.map((sample) => sample.layoutMs)),
    script: distribution(samples.map((sample) => sample.scriptMs)),
    style: distribution(samples.map((sample) => sample.styleMs)),
    fcp: distribution(samples.map((sample) => sample.paints["first-contentful-paint"])),
    operations: Object.fromEntries(Object.entries(operations).map(([name, values]) => [name, distribution(values)])),
  };
}

export async function openProbe(page, cpuRate, timeout = 4000) {
  const client = await page.context().newCDPSession(page);
  await client.send("Emulation.setCPUThrottlingRate", { rate: cpuRate });
  await client.send("Performance.enable");
  const read = async () => Object.fromEntries((await client.send("Performance.getMetrics")).metrics
    .map(({ name, value }) => [name, value]));
  const timing = (before, after, name) => (after[name] - (before[name] ?? 0)) * 1000;
  async function measure(endpoint, action, { input, startLabel, navigation = false } = {}) {
    const before = await read();
    if (!navigation) {
      const already = await page.evaluate((expected) => window.__hotPath.observe(expected), endpoint);
      if (already) throw new Error("Endpoint was visible before action");
      await page.evaluate(({ expected, inputType }) => window.__hotPath.arm(expected, false, inputType),
        { expected: endpoint, inputType: input });
    }
    try {
      await action();
      await page.waitForFunction(() => window.__hotPath?.ready(), null, { timeout: navigation ? 12_000 : timeout });
      // Let the buffered long-task observer run after the terminal frame.
      const sample = await page.evaluate(async ({ input, startLabel }) => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return window.__hotPath.finish(input, startLabel);
      }, { input, startLabel });
      const after = await read();
      return { ...sample, layoutMs: timing(before, after, "LayoutDuration"),
        scriptMs: timing(before, after, "ScriptDuration"), styleMs: timing(before, after, "RecalcStyleDuration") };
    } finally {
      await page.evaluate(() => window.__hotPath?.stop()).catch(() => {});
    }
  }
  return { measure };
}
