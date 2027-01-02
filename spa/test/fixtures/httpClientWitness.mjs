import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createBridgeDiscovery } from "../../src/core/httpDiscovery.js";
import { createBrowserHttpEndpoint } from "../../src/core/httpBrowserEndpoint.js";
import { createHttpRoutes } from "../../src/core/httpRoutes.js";
import { openHttpSession } from "../../src/core/httpSession.js";
import { readFileSync } from "node:fs";

const [origin, mode] = process.argv.slice(2);
if (mode === "untrusted") {
  const endpoint = createBrowserHttpEndpoint({ grant: {
    identity: { origin, deviceId: "device" }, token: () => "fixture-device-bearer", expiresAt: () => Date.now() + 300000, close() {},
  } });
  await assert.rejects(endpoint.open("range"), { code: "network" });
  endpoint.close();
  console.log("untrusted TLS refused");
  process.exit(0);
}
const routes = createHttpRoutes(JSON.parse(readFileSync(new URL("../../../fixtures/api/http/resource-manifest.json", import.meta.url), "utf8")));
const discovery = createBridgeDiscovery({ issuer: origin, accountId: "account" });
let received = 0;
for (let attempt = 0; attempt < 4; attempt += 1) {
  assert.equal(await discovery.begin(origin), origin + "/app/?bridge_discovery=challenge");
  const grant = await discovery.complete("challenge");
  const endpoint = createBrowserHttpEndpoint({ grant, callerOrigin: "https://app.example" });
  if (attempt === 1) {
    await assert.rejects(openHttpSession({ endpoint, routes }));
    await delay(75); // Bounded exact-opening DELETE is an independent request.
    continue;
  }
  const session = await openHttpSession({ endpoint, routes, onPush: () => { received += 1; } });
  assert.equal((await session.rawCall("session.hello", { client: { api_range: ">=3.24.0 <4.0.0" }, changes: "subscriptions" })).api_version, "3.24.0");
  await session.rawCall("session.hello"); // No duplicate producer activation.
  await session.rawCall("changes.subscribe", { subscription_id: "fixture", scope: { kind: "all" }, kinds: ["state"], mode: "realtime" });
  session.allowRefresh();
  if (attempt === 0) {
    assert.equal((await session.rawCall("tasks.update", { task_id: "t", title: "success" })).effects, 1);
    await assert.rejects(session.rawCall("tasks.update", { task_id: "t", lose: true }), { uncertain: true });
    assert.equal((await session.rawCall("ping")).effects, 2);
  }
  session.close();
  await delay(75);
}
assert.equal(received, 1);
console.log("trusted HTTPS witness passed");
