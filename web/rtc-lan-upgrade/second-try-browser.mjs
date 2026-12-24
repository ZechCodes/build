import { connectionDiagnosticHistory } from "/src/core/connectionDiagnostics.js";

const waitFor = async (predicate, milliseconds, description) => {
  const deadline = Date.now() + milliseconds;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error(`deadline: ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
const isRelayed = (state) => state.selected?.localType === "relay" || state.selected?.remoteType === "relay";
const isDirect = (state) => state.selected?.state === "succeeded" && state.selected.nominated && !isRelayed(state);
const assertOnRelay = (state) => {
  if (!isRelayed(state) || state.restarts !== 0 || state.direct.some((pair) => pair.state === "succeeded")) {
    throw new Error(`every first direct check must fail: ${JSON.stringify(state)}`);
  }
};

// The bridge learns the phone's address before the page greets it, while the
// namespace holds every direct check until the page itself starts its second
// try. Only the bridge's one early report can make the page start it.
export async function observeSecondTry({ rpc, signaling, fixture, link, stats, pull, greet, hostCandidate }) {
  const carriesPull = async (description) => {
    const start = await stats();
    const answers = await pull();
    await waitFor(async () => {
      const { selected } = await stats();
      return selected?.id === start.selected.id && selected.bytesSent > start.selected.bytesSent
        && selected.bytesReceived > start.selected.bytesReceived;
    }, 1500, description);
    return answers;
  };
  // Nothing direct from the phone reaches the bridge, so a check addressed to
  // the phone means the bridge has resolved its name, which it reports at once.
  await waitFor(async () => (await window.fixtureHostChecks()) > 0, 10000, "the bridge resolves the phone before the greeting");
  const greetedAt = Date.now();
  await greet();
  const before = await stats();
  assertOnRelay(before);
  const turnPull = await carriesPull("the relay carries the first full pull");
  await window.fixtureRelease({ before, turnPull, hostCandidate });
  const droppedHostChecks = await window.fixtureDroppedHostChecks();
  assertOnRelay(await stats());
  await waitFor(async () => {
    const state = await stats();
    return state.restarts === 1 && isDirect(state) && link.transportPath() === "direct" && !link.recovery.snapshot().recovering;
  }, 32000, "the page tries once more and moves to direct");
  const directPull = await carriesPull("the direct pair carries the second full pull");
  const after = await stats();
  const result = { mode: "resolved-before-greeting", greetedAt, before, after, turnPull, directPull, hostCandidate,
    droppedHostChecks, diagnostics: connectionDiagnosticHistory() };
  await rpc.call("rtc.close", {}, { carrier: signaling, timeoutMs: 10000 });
  link.close("second direct try finished");
  fixture.close();
  return result;
}
