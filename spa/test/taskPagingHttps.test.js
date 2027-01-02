// A task read has to fit the HTTPS route it travels on. GET /v1/tasks/{id}
// carries only the id, so a bridge that can page a task over WebRTC but has no
// paged HTTPS route must be asked for the whole task (#2229).
import { afterEach, expect, it, vi } from "vitest";
import resources from "../../fixtures/api/http/resource-manifest.json";
import currentGreeting from "../../fixtures/api/v1/session.hello.json";

const held = vi.hoisted(() => ({ capabilities: null }));
vi.mock("../src/core/changeEvents.js", () => ({ bridgeCapabilities: () => held.capabilities }));

const { openHttpSession } = await import("../src/core/httpSession.js");
const { createHttpRoutes } = await import("../src/core/httpRoutes.js");
const { selectAdapter } = await import("../src/core/bridgeApi/index.js");
const { requestTaskDetail, taskTimelineAnchorReadParams } = await import("../src/core/taskTimelinePages.js");

const answer = { task: { id: "t1" }, timeline: [] };
const without = (values, removed) => values.filter((value) => !removed.includes(value));
let session;
afterEach(() => session.close());

async function connect({ operations = [], capabilities = [] } = {}) {
  const offered = { ...currentGreeting.result, bridge_epoch: "epoch",
    capabilities: without(currentGreeting.result.capabilities, capabilities) };
  const transport = { ...resources.transport,
    operation_ids: without(resources.transport.operation_ids, operations) };
  const endpoint = {
    identity: { deviceId: "d1" }, close: vi.fn(),
    open: vi.fn().mockResolvedValue({ session_id: "session", opening_generation: "opening",
      grant_expires_at: new Date(Date.now() + 30000).toISOString(), greeting: offered, transport }),
    subscribe: vi.fn(async (_opening, listener) => {
      await listener({ event: "hello", data: { durable: false, recovery: "current_state_refresh", bridge_epoch: "epoch", opening_generation: "opening" } });
      return { binding: "stream", close: vi.fn() };
    }),
    request: vi.fn().mockResolvedValue({ ok: true, result: answer, bridge_epoch: "epoch" }),
  };
  session = await openHttpSession({ endpoint, routes: createHttpRoutes(resources) });
  held.capabilities = session.installAdapter(selectAdapter(offered)).capabilities;
  session.allowRefresh();
  return endpoint;
}
const read = () => requestTaskDetail({ deviceId: "d1", taskId: "t1", callRpc: session.call });

it.each([
  ["its route", { operations: ["tasks_secretDetail"] }],
  ["its capability", { capabilities: ["tasks.secretDetail"] }],
  ["task secrets", { capabilities: ["tasks.secretAttachments"] }],
])("reads a whole task over HTTPS when the bridge lacks %s", async (_, missing) => {
  const endpoint = await connect(missing);
  await expect(read()).resolves.toMatchObject({ answer, legacy: true });
  expect(endpoint.request.mock.lastCall[1]).toMatchObject({ method: "GET", path: "/v1/tasks/t1" });
  expect(taskTimelineAnchorReadParams("d1", "t1", "tc-1")).toBeNull();
});
