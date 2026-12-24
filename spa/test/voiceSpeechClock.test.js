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

it("tells once when the user begins to say something new, and not for a noise or while they go on", () => {
  const { speech, wait } = clock();
  const began = (ms) => {
    let times = 0;
    for (let spent = 0; spent < ms; spent += 40) { times += speech.heard() ? 1 : 0; wait(40); }
    return times;
  };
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
