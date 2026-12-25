import { expect, it } from "vitest";
import { createSpeechClock } from "../src/core/voiceAgent/speechClock.js";

function clock() {
  let time = 100_000;
  const speech = createSpeechClock(() => time);
  return { speech, wait: (ms) => { time += ms; }, now: () => time,
    say(ms) { for (let spent = 0; spent < ms; spent += 40) { speech.heard(); time += 40; } } };
}

it("dates a call from when the user began saying it", () => {
  const { speech, say, wait, now } = clock();
  const began = now();
  say(2_000);
  wait(900);
  expect(speech.began()).toBe(began);
});

it("starts again with the next thing said after a reply, and keeps the start for every call of one request", () => {
  const { speech, say, wait, now } = clock();
  say(2_000);
  wait(1_000);
  const first = speech.began();
  speech.replied();
  expect(speech.began()).toBe(first);
  wait(3_000);
  const next = now();
  say(1_000);
  wait(1_000);
  expect(speech.began()).toBe(next);
});

it("keeps the first start while nothing has answered it", () => {
  const { speech, say, wait, now } = clock();
  const began = now();
  say(1_000);
  wait(4_000);
  say(1_000);
  expect(speech.began()).toBe(began);
});

it("ignores a short noise long before the request", () => {
  const { speech, say, wait, now } = clock();
  say(120);
  wait(5_000);
  const began = now();
  say(1_000);
  expect(speech.began()).toBe(began);
});

it("does not move the start when a reply lands while the user is still speaking", () => {
  const { speech, say, wait, now } = clock();
  const began = now();
  say(1_000);
  speech.replied();
  say(1_000);
  wait(1_000);
  expect(speech.began()).toBe(began);
});

it("counts from the press in push to talk, even for a word too quiet to notice", () => {
  const { speech, say, wait, now } = clock();
  say(1_000);
  wait(1_000);
  speech.replied();
  wait(9_000);
  const began = now();
  speech.pressed();
  wait(2_500);
  say(1_000);
  expect(speech.began()).toBe(began);
});

it("looks back a little when nothing was heard, and never further than a minute", () => {
  const { speech, say, wait, now } = clock();
  expect(speech.began()).toBe(now() - 15_000);
  say(1_000);
  wait(300_000);
  expect(speech.began()).toBe(now() - 60_000);
});

it("keeps the start through a noise after the model answered", () => {
  const { speech, say, wait, now } = clock();
  const began = now();
  say(2_000);
  wait(1_000);
  speech.replied();
  wait(5_000);
  say(40);
  expect(speech.began()).toBe(began);
});

it("keeps looking back past a short request when only a noise follows it", () => {
  const { speech, say, wait, now } = clock();
  const began = now();
  say(400);
  wait(2_000);
  say(40);
  expect(speech.began()).toBeLessThanOrEqual(began);
});

it("does not take noises apart from each other for speech", () => {
  const { speech, say, wait, now } = clock();
  const began = now();
  say(1_000);
  wait(1_000);
  speech.replied();
  wait(5_000);
  for (let noise = 0; noise < 4; noise += 1) { say(40); wait(1_000); }
  expect(speech.began()).toBe(began);
});

it.each([
  ["nothing", 0],
  ["only a noise", 40],
])("keeps the older start when %s follows a press", (_, sound) => {
  const { speech, say, wait, now } = clock();
  const began = now();
  say(1_000);
  wait(700);
  speech.replied();
  speech.pressed();
  wait(200);
  say(sound);
  wait(1_000);
  expect(speech.began()).toBe(began);
});

it("counts from the latest press once real speech follows it", () => {
  const { speech, say, wait, now } = clock();
  say(1_000);
  wait(1_000);
  speech.replied();
  speech.pressed();
  wait(9_000);
  const began = now();
  speech.pressed();
  wait(300);
  say(1_000);
  expect(speech.began()).toBe(began);
});

/** How often the clock tells that the user began something new, in this much speech. */
const beginnings = ({ speech, wait }) => (ms) => {
  let times = 0;
  for (let spent = 0; spent < ms; spent += 40) { times += speech.heard() ? 1 : 0; wait(40); }
  return times;
};

it("tells once when the user begins to say something new, and not for a noise or while they go on", () => {
  const { speech, wait } = clock();
  const began = beginnings({ speech, wait });
  expect(began(2_000)).toBe(1);
  wait(1_000);
  expect(began(2_000)).toBe(0);
  wait(1_000);
  speech.replied();
  wait(3_000);
  expect(began(120)).toBe(0);
  wait(3_000);
  expect(began(2_000)).toBe(1);
});

/** A request that was spoken, answered and stopped. */
function stoppedRequest() {
  const made = clock();
  const began = beginnings(made);
  const start = made.now();
  began(2_000);
  made.wait(1_000);
  made.speech.replied();
  made.speech.stopped();
  return { ...made, start, began };
}

it.each([240, 300, 360, 520, 2_000])("takes %i ms of speech after a stop for one new request", (ms) => {
  const { wait, began } = stoppedRequest();
  wait(3_000);
  expect(began(ms)).toBe(1);
});

it.each([40, 120, 200])("doesn't take a noise of %i ms after a stop for a request, even right after the user spoke", (ms) => {
  const { wait, began } = stoppedRequest();
  expect(began(ms)).toBe(0);
  wait(3_000);
  expect(began(ms)).toBe(0);
});

it("needs real speech again once a short reply was taken", () => {
  const { speech, wait, began } = stoppedRequest();
  wait(3_000);
  expect(began(240)).toBe(1);
  wait(1_000);
  speech.replied();
  wait(3_000);
  expect(began(360)).toBe(0);
  wait(3_000);
  expect(began(1_000)).toBe(1);
});

it("takes a reply that the stop fell into the middle of", () => {
  const { speech, wait, began } = stoppedRequest();
  wait(3_000);
  began(200);
  wait(1_000);
  speech.replied();
  wait(3_000);
  expect(began(200)).toBe(0);
  speech.stopped();
  expect(began(40)).toBe(1);
});

it("keeps the older start through a short sound after a stop, so a page opened since is still noticed", () => {
  const { speech, wait, now, start, began } = stoppedRequest();
  wait(3_000);
  began(360);
  expect(speech.began()).toBe(start);
  wait(3_000);
  const next = now();
  began(1_000);
  expect(speech.began()).toBe(next);
});

it("dates what is on screen from now until the user is heard, because nothing changed while they spoke", () => {
  const { speech, say, wait, now } = clock();
  expect(speech.beganIfHeard()).toBe(now());
  expect(speech.began()).toBeLessThan(now());
  const began = now();
  say(1_000);
  wait(1_000);
  expect(speech.beganIfHeard()).toBe(began);
});
