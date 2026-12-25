import { expect, it } from "vitest";
import { voiceTargetIds } from "../src/core/voiceAgent/targetIds.js";
import { resolveVoiceTarget } from "../src/core/voiceAgent/resolve.js";

const agent = (key, name, threadId = "thread-1") => ({ key, name, kind: "agent", target: { deviceId: "goblin", projectId: "p", threadId } });
const project = (key, name) => ({ key, name, kind: "project", target: { deviceId: "goblin", projectId: key } });

it("gives each thing one short ID for the whole session and never reuses one", () => {
  const drawn = ["aaaa", "aaaa", "bbbb"];
  const ids = voiceTargetIds(() => drawn.shift());
  const [first, second] = [agent("a1", "Gardener"), agent("a2", "Gardener")];
  expect(ids.of(first)).toBe("agent-aaaa");
  expect(ids.of(second)).toBe("agent-bbbb");
  expect(ids.of({ ...first, name: "Renamed" })).toBe("agent-aaaa");
  expect(ids.find("agent-aaaa", [second, first])).toBe(first);
});

it("draws IDs nobody can count up to", () => {
  const ids = voiceTargetIds();
  const drawn = Array.from({ length: 200 }, (_, at) => ids.of(agent(`a${at}`, "Agent")));
  expect(new Set(drawn).size).toBe(200);
  expect(drawn.every((id) => /^agent-[a-z2-9]{4}$/u.test(id))).toBe(true);
  expect(drawn).not.toEqual([...drawn].sort());
});

it("resolves an ID only to the same live thing, and says when it is gone or the wrong kind", () => {
  const ids = voiceTargetIds();
  const chat = agent("a1", "Gardener");
  const id = ids.of(chat);
  const resolve = (value, rows, kinds = ["agents"]) => resolveVoiceTarget(value, { ids, rows, kinds });
  expect(resolve(id, [chat]).row).toBe(chat);
  expect(resolve(id.toUpperCase(), [chat]).row).toBe(chat);
  expect(resolve(id, [agent("a1", "Gardener", "thread-2")])).toMatchObject({ code: "stale", choices: [] });
  expect(resolve(id, [project("garden", "Garden")], ["projects"])).toMatchObject({ code: "wrong_kind", choices: [] });
});

it("treats an ID that was never issued as an ordinary name", () => {
  const ids = voiceTargetIds();
  const chat = agent("a1", "Gardener");
  ids.of(chat);
  expect(resolveVoiceTarget("agent-zzzz", { ids, rows: [chat], kinds: ["agents"] }).code).toBe("no_exact_match");
  const named = agent("a2", "agent-zzzz");
  expect(resolveVoiceTarget("agent-zzzz", { ids, rows: [chat, named], kinds: ["agents"] }).row).toBe(named);
});

it("asks when an ID is also something else's name", () => {
  const ids = voiceTargetIds();
  const chat = agent("a1", "Gardener");
  const impostor = agent("a2", ids.of(chat));
  expect(resolveVoiceTarget(ids.of(chat), { ids, rows: [chat, impostor], kinds: ["agents"] }))
    .toMatchObject({ code: "ambiguous", choices: [chat, impostor] });
});
