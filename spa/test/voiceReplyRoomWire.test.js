// @vitest-environment jsdom
// The app and the bridge's own voice adapter, with a model that has only so much
// room for the results of one reply together (#1976).
import { expect, it, vi } from "vitest";
import { feedOf, task } from "./voiceAccount.js";
import { alsoAsk, answers, ask, harbor, notices, spoken, takesTheNextRequest, toldModel, voice, withModel, world } from "./voiceWireHarness.js";

withModel("budgeted_model_wire_probe", "BUILD_VOICE_BUDGETED_MODEL");

const PLACES = ["Harbor Site", "Lantern Notes", "Relay Tools", "Icon Set", "Orchard Map", "Quarry Log"];
const TITLES = {
  English: "Repaint the railing along the north pier",
  Japanese: "北側の桟橋の手すりを塗り直す",
  Hebrew: "לצבוע מחדש את המעקה ברציף הצפוני",
  Thai: "ทาสีราวกันตกที่ท่าเรือฝั่งเหนือใหม่",
};

/** Six projects, each with more tasks than one answer holds. */
function longLists(title = TITLES.English) {
  const feed = { ...feedOf("beast", PLACES), devices: world.account.feed.devices };
  world.account.feed = feed;
  world.account.tasks = Object.fromEntries(feed.projects.map(({ id }, at) =>
    [id, Array.from({ length: 90 }, (_, row) => task(`t${at}-${row}`, at * 100 + row + 1, `${title} ${row + 1}`))]));
}

const find = (project) => ({ name: "find_tasks", arguments: { project } });
const outcomes = () => toldModel().filter(({ type }) => type === "went_on" || type === "overflowed");
async function outcome() {
  await vi.waitFor(() => expect(outcomes()).toHaveLength(1), { timeout: 5_000 });
  return outcomes()[0];
}

function isShortened(answer) {
  expect(answer).toMatchObject({ status: "looked_up", total: 90, next_offset: answer.rows.length });
  expect(answer.rows.length).toBeGreaterThan(0);
  expect(answer.note).toContain(`${90 - answer.rows.length} more not shown. Ask again with offset ${answer.rows.length}.`);
}
const goesOn = (live) => takesTheNextRequest(live, { calls: [{ name: "navigate", arguments: harbor }] });

it.each(Object.entries(TITLES))("fits six long lists of %s titles in one reply", async (_, title) => {
  longLists(title);
  const live = await voice();
  ask({ calls: PLACES.map(find) });
  expect(await outcome()).toMatchObject({ type: "went_on" });
  expect(answers()).toHaveLength(6);
  answers().forEach(isShortened);
  expect(live.ended).not.toHaveBeenCalled();
  expect(notices()).toEqual([]);
});

it("fits long lists that are asked for one after another in the same reply", async () => {
  longLists();
  const live = await voice();
  const [last, ...first] = PLACES.map(find).reverse();
  ask({ calls: [first[0]], more: true });
  for (const call of first.slice(1)) {
    await new Promise((done) => { setTimeout(done, 40); });
    alsoAsk({ calls: [call], more: true });
  }
  alsoAsk({ calls: [last] });
  expect(await outcome()).toMatchObject({ type: "went_on" });
  expect(answers()).toHaveLength(6);
  answers().forEach(isShortened);
  expect(live.ended).not.toHaveBeenCalled();
});

it("gives a lone long list the room it has always had", async () => {
  longLists();
  await voice();
  ask({ calls: [find(PLACES[0])] });
  const { tokens } = await outcome();
  expect(tokens).toBeGreaterThan(3_900);
  expect(tokens).toBeLessThanOrEqual(4_096);
});

it("says whole what it changed and what it refused, next to long lists", async () => {
  longLists();
  await voice();
  const title = "Order new rope";
  ask({ calls: [...PLACES.slice(0, 5).map(find), { name: "create_task", arguments: { title, project: "Harbor Site" } },
    { name: "create_task", arguments: { title, project: "Harbor Site" } }, { name: "find_tasks", arguments: { planet: "Mars" } }] });
  expect(await outcome()).toMatchObject({ type: "went_on" });
  expect(world.filed).toEqual([title]);
  const given = answers();
  const filed = given.find(({ status }) => status === "filed");
  expect(filed).toMatchObject({ number: 1, note: expect.stringMatching(/no description/u) });
  expect(given.find(({ status }) => status === "already_done")).toMatchObject({ first_result: filed });
  expect(given.find(({ error }) => error)).toEqual({ error: "invalid_arguments", hint: expect.stringMatching(/planet is not accepted/u) });
  given.filter(({ status }) => status === "looked_up").forEach(isShortened);
});

it("says why a request was dropped when the results are too long anyway, and goes on", async () => {
  longLists();
  world.account.feed.projects[0].id = "harbor";
  world.account.feed.projects[0].projectId = "harbor";
  world.account.tasks.harbor = world.account.tasks.p0;
  const live = await voice();
  ask({ calls: [find(PLACES[0])], full: true });
  expect(await outcome()).toMatchObject({ type: "overflowed" });
  const line = "That needed more information than voice can hold at once";
  await vi.waitFor(() => expect(notices()).toEqual([line]));
  expect(document.querySelector("#notices").textContent).toContain("Ask for less at a time.");
  expect(document.querySelector("#notices").textContent).not.toMatch(/token|4096|unavailable/u);
  await vi.waitFor(() => expect(spoken()).toEqual([expect.stringContaining(`${line}.`)]));
  await vi.waitFor(() => expect(toldModel().at(-1)).toMatchObject({ type: "response.create" }));
  await goesOn(live);
});
