import assert from "node:assert/strict";

const connectedAt = (diagnostics) => diagnostics.find((row) => row.event === "connected")?.at;

export function assertSecondTry(result, wire, bridgeLog) {
  const { before, after, diagnostics } = result;
  assert(!wire.mdns_silenced, "Chromium answers for its own name");
  const reports = diagnostics.filter((row) => row.phase === "mdns-resolved");
  assert(reports.length > 0 && reports[0].at <= result.greetedAt,
    "the page reads the bridge's report before it greets the bridge");
  assert(result.droppedHostChecks > 0, "the namespace counts the first direct checks it dropped");
  assert.equal(before.restarts, 0);
  const attempts = diagnostics.filter((row) => row.event === "direct-pair" && row.state === "trying");
  assert.equal(attempts.length, 1, "the page tries direct once more, and only once");
  assert.equal(attempts[0].reason, "mdns-resolved", "the early report is what warrants the second try");
  assert(attempts[0].at >= connectedAt(diagnostics) + 19000, "the page first gives the relay its production 20 seconds");
  assert.equal(after.restarts, 1);
  assert.equal(after.connections, 1, "the second try reuses the session's one RTCPeerConnection");
  assert.notEqual(before.localUfrag, after.localUfrag);
  assert.notEqual(before.remoteUfrag, after.remoteUfrag);
  assert.equal(result.turnPull.sessionId, result.directPull.sessionId, "one encrypted session carries both pulls");
  assert.match(bridgeLog, /carrying over \S*relay\S* candidates/, "the bridge first carried the session on the relay");
}
