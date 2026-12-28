// @vitest-environment jsdom
// The app and the bridge's own voice adapter, with every permission on Always,
// when a part of what the user said never reaches the model (#2002).
import { expect, it, vi } from "vitest";
import { voiceController } from "../src/core/voiceAgent/controller.js";
import { alsoAsk, answers, notices, sound, voice, withModel, world } from "./voiceWireHarness.js";

withModel("calling_model_wire_probe", "BUILD_VOICE_CALLING_MODEL", { clock: true });

const PART = 9;
const task = { name: "create_task", arguments: { title: "Paint the pier", project: "Harbor Site" } };

/** The user pauses, says the parts of a request and stops, and the model acts on
 * what it got. The microphone stays open: a call waits for the sound that was on
 * its way when it was made. */
async function says(microphone, request, parts) {
  await microphone.records(30);
  const heardFrom = microphone.sent();
  for (const part of parts) await (part === "lost" ? microphone.loses(PART) : microphone.records(PART, { speech: true }));
  await microphone.records(18);
  const before = answers().length;
  alsoAsk({ ...request, heard_from: heardFrom });
  while (answers().length === before) await microphone.records(1);
  return answers().at(-1);
}

it.each([
  ["start", ["lost", "heard", "heard"]],
  ["middle", ["heard", "lost", "heard"]],
  ["end", ["heard", "heard", "lost"]],
])("does nothing about a request without its %s, and does it once it is said in full", async (_, parts) => {
  const { ended } = await voice();
  const microphone = sound();

  expect(await says(microphone, task, parts)).toMatchObject({ error: "part_not_heard" });
  expect(world.filed).toEqual([]);
  await vi.waitFor(() => expect(notices()).toEqual(["Build may have missed something you said"]));

  expect(await says(microphone, task, ["heard", "heard", "heard"])).toMatchObject({ status: "filed", number: 1 });
  expect(world.filed).toEqual(["Paint the pier"]);
  expect(ended).not.toHaveBeenCalled();
}, 20_000);

it.each([["was under way", 0.4], ["started", 0]])("asks for all of a request that %s as the microphone opened", async (_, missed) => {
  await voice();
  const microphone = sound();
  await microphone.records(5);
  voiceController.setMuted(true);
  await microphone.loses(20);
  voiceController.setMuted(false);
  await microphone.loses(10);
  const heardFrom = microphone.sent();
  await microphone.records(PART * 2, { speech: true, missed });
  await microphone.records(18);
  alsoAsk({ ...task, heard_from: heardFrom });
  while (!answers().length) await microphone.records(1);
  expect(answers()[0]).toMatchObject(missed ? { error: "part_not_heard" } : { status: "filed" });
  expect(world.filed).toHaveLength(missed ? 0 : 1);
}, 20_000);

it("looks things up for a request with a part missing", async () => {
  await voice();
  const found = await says(sound(), { name: "find_tasks", arguments: { query: "pier" } }, ["heard", "lost", "heard"]);
  expect(found).not.toHaveProperty("error");
});
