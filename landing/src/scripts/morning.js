import { journey, voiceDemo } from "./journey.js";

// The still capture is the source of truth. Only decorate a visible example,
// and leave the full conversation in place on fast scrolls or preference changes.
const scene = document.querySelector(".dispatch");
const find = selector => scene.querySelector(selector);
const all = selector => [...scene.querySelectorAll(selector)];
const control = find(".morning-control");
const panel = find(".glass");
const quiet = matchMedia("(prefers-reduced-motion: reduce), (prefers-reduced-data: reduce)");
const connection = navigator.connection;

function conversation() {
  const animations = [];
  const streams = all(".stream");
  const draft = find(".draft");
  const prompt = "Let hikers save a map before they lose signal.";
  const lines = ["I split the work between two agents.", "#208 Save maps for offline use", "#209 Test downloads in airplane mode"];
  const starts = [2470, 3250, 4180];
  const messages = streams.map((line, i) => {
    line.replaceChildren();
    if (i) line.append(document.createElement("b"));
    return line.appendChild(document.createTextNode(""));
  });

  function animate(el, keyframes, delay, duration, easing = "cubic-bezier(.2,.78,.22,1)") {
    const animation = el.animate(keyframes, { delay, duration, easing, fill: "both" });
    animations.push(animation);
  }

  function start() {
    delete scene.dataset.waiting;
    scene.dataset.playing = "";
    animate(find(".composer i"), { transform: ["scale(.6)", "scale(1.55)"], opacity: [0, 1, 0] }, 1360, 440);
    animate(find(".composer"), { transform: ["none", "translateY(45%)"], opacity: [1, 0] }, 1540, 260);
    animate(find(".outgoing"), { transform: ["translateY(269%) scale(.90)", "none"], opacity: [0, 1, 1] }, 1550, 550);
    animate(find(".reply"), { transform: ["translateY(18px)", "none"], opacity: [0, 1] }, 2120, 350);
    animate(find(".bevel"), { opacity: [1, .82, 1] }, 0, 5050);
  }

  function type(time) {
    const text = prompt.slice(0, Math.floor(time / 28)) + "▏";
    if (draft.textContent !== text) draft.textContent = text;
    streams.forEach((line, i) => {
      const elapsed = time - starts[i];
      const count = Math.max(0, Math.floor(elapsed / 16));
      if (i && elapsed >= 0 && !line.firstChild.textContent) {
        line.firstChild.textContent = i === 1 ? "Codex" : "Claude Code";
      }
      const caret = elapsed >= 0 && count < lines[i].length ? "▏" : "";
      const value = lines[i].slice(0, count) + caret;
      if (messages[i].data !== value) messages[i].data = value;
    });
  }
  return { start, type, animations };
}

const stage = find(".stage");
const overview = find(".overview");
const intro = find(".intro");
const clamp = value => Math.min(1, Math.max(0, value));
function ease(value, start, end) {
  const t = clamp((value - start) / (end - start));
  return t * t * (3 - 2 * t);
}

// Coordinates are stage fractions. Project each plane about its own centre
// so even on narrow phones the two task titles occupy separate lanes.
function camera() {
  const windows = all(".portal i");
  const tasks = all(".assignments li");
  const sky = find(".sky img");
  const dashboard = find(".dashboard");
  const taskList = document.createElement("div");
  taskList.className = "task-list";
  taskList.setAttribute("aria-hidden", "true");
  const slices = [0, 1, 2].map(() => taskList.appendChild(document.createElement("div")));
  const count = document.createElement("span");
  count.className = "active-count";
  count.setAttribute("aria-hidden", "true");
  dashboard.append(taskList, count);
  let w, h, phone, start, travel, endY, rowHeight, previous;

  function measure() {
    previous = undefined;
    w = stage.clientWidth;
    h = stage.clientHeight;
    phone = w <= 760;
    start = scrollY + scene.getBoundingClientRect().top;
    travel = h * 2.1;
    // Anchors from the desktop Tasks crop and the 390 × 650 phone capture.
    const height = dashboard.offsetHeight;
    const top = find(".tasks").offsetTop + find(".tasks .screens").offsetTop;
    endY = (top + height * (phone ? .425 : 282 / 538)) / h - .5;
    rowHeight = height * (phone ? .094 : 61 / 538) / h;
  }

  function pose(el, x, y, scale, yaw, pitch, roll, opacity) {
    el.style.opacity = opacity;
    if (opacity < .001) return;
    el.style.transform = `translate3d(${w * x}px,${h * y}px,0)
      perspective(${Math.max(780, w * 1.15)}px) scale(${scale})
      rotateZ(${roll}deg) rotateX(${pitch}deg) rotateY(${yaw}deg)`;
  }

  function draw(p) {
    if (p === previous) return;
    previous = p;
    const enter = ease(p, -.36, 0);
    const depart = ease(p, .22, .46);
    const reveal = ease(p, .59, .87);
    const introAlpha = 1 - ease(p, .16, .32);
    const overviewAlpha = ease(p, .59, .735);
    intro.style.transform = `translateX(${-65 * (1 - introAlpha)}%)`;
    intro.style.opacity = control.style.opacity = introAlpha;
    control.style.pointerEvents = introAlpha ? "auto" : "none";
    panel.style.pointerEvents = p < .3 ? "auto" : "none";
    overview.style.setProperty("--heading", ease(p, .73, .85));
    overview.style.pointerEvents = p >= .88 ? "auto" : "none";

    // The vault stays behind all the panes while its reflections pass
    // the viewer in sequence. At the reading positions type is front-on.
    const dive = ease(p, .15, .91);
    sky.style.transform = `scale(${1.06 + .42 * dive}) translateX(${2 - dive * 5}%)`;
    windows.forEach((el, i) => {
      if (phone) return;
      const fly = ease(p, .12 + i * .14, .56 + i * .14);
      const side = i === 1 ? -1 : 1;
      pose(el, side * (fly - .5) * .14, 0, .28 + 2.12 * fly, side * (42 - fly * 62),
        -12 + fly * 24, side * (16 - fly * 20), fly === 1 ? 0 : Math.sin(Math.PI * fly) * .85);
    });
    pose(panel, (phone ? 0 : .215) + (1 - enter) * .09 + (phone ? -1 : 1) * depart * .98,
      (phone ? .145 : 0) - depart * .24, .64 + .36 * enter + .95 * depart,
      -44 * (1 - enter) + (phone ? -1 : 1) * 68 * depart, 12 * (1 - enter) + 16 * depart,
      -8 * (1 - enter) - 13 * depart, 1 - ease(p, .33, .445));
    panel.style.setProperty("--shine", `${70 - 140 * enter + 140 * depart}%`);
    pose(overview, -.15 * (1 - reveal), .09 * (1 - reveal), .36 + .64 * reveal,
      48 * (1 - reveal), -13 * (1 - reveal), 7 * (1 - reveal), overviewAlpha);

    const arrivals = [ease(p, .79, .875), ease(p, .875, .96)];
    tasks.forEach((el, i) => {
      const sign = i === 0 ? -1 : 1;
      const open = ease(p, .276 + i * .059, .503 + i * .048);
      const dock = ease(p, .615 + i * .046, .855 + i * .073);
      const spread = phone ? .091 : .145;
      const x = sign * ((1 - open) * .62 + (phone ? 0 : .093));
      const y = sign * (spread + .14 * (1 - open));
      const scale = .56 + .44 * open;
      const alpha = ease(p, .28 + i * .074, .38 + i * .074) * (1 - ease(arrivals[i], .56, .95));
      // Keep the second sheet below the first until that row is inside Tasks.
      const clearance = i * (phone ? .09 : .12) * ease(p, .65, .79) * (1 - ease(p, .87, .94));
      pose(el, x * (1 - dock), y * (1 - dock) + (endY + rowHeight * i) * dock + clearance,
        scale * (1 - dock) + (phone ? .88 : .52) * dock,
        sign * (60 * (1 - open) - 25 * Math.sin(dock * Math.PI)), sign * 38 * (1 - open) + arrivals[i] * 83,
        sign * (10 * (1 - open) - 6 * Math.sin(dock * Math.PI)), alpha);
      el.style.setProperty("--shine", `${75 - open * 145 + dock * 140}%`);
    });
    const [first, second] = arrivals;
    taskList.hidden = count.hidden = !overviewAlpha || second === 1;
    slices.forEach((slice, i) => {
      const distance = i === 0 ? first - 1 : first + second - 2;
      slice.style.transform = `translateY(calc(var(--height) * ${distance}))`;
    });
    const active = 5 + Math.round(first) + Math.round(second);
    if (count.textContent !== String(active)) count.textContent = String(active);
    const pulse = Math.sin((first + second) * Math.PI) ** 2;
    count.style.transform = `scale(${1 + pulse * .55})`;
    count.style.color = pulse > .1 ? "var(--pulse-ink, #666)" : "";
    count.style.backgroundColor = pulse > .1 ? "#5cffce" : "";
    scene.toggleAttribute("data-docked", p >= .96);
  }
  function jump(position) {
    window.scrollTo({ top: start + travel * position, behavior: "instant" });
  }
  function clear() {
    for (const el of [intro, overview, panel, sky, ...windows, ...tasks, control]) el.removeAttribute("style");
    taskList.remove();
    count.remove();
  }
  return { measure, draw, jump, clear, progress: () => Math.max(-.4, (scrollY - start) / travel) };
}

function mount() {
  const events = new AbortController();
  const { signal } = events;
  const chat = conversation();
  voiceDemo(document.querySelector(".voice-demo"), signal);
  scene.dataset.motion = "";
  const route = camera();
  const story = journey(scene, signal, position => route.jump(1 + position / 2.1));
  scene.dataset.waiting = "";
  let frame;
  let visible = false;
  let paused = false;
  let complete = false;

  function finish() {
    cancelAnimationFrame(frame);
    chat.animations.splice(0).forEach(a => a.cancel());
    complete = true;
    delete scene.dataset.playing;
    delete scene.dataset.paused;
    delete scene.dataset.waiting;
    scene.dataset.complete = "";
    control.setAttribute("aria-label", "Replay morning example");
  }

  function tick() {
    // Type to the animation clock. A resize or visibility threshold crossing
    // must never let an assignment leave before its reply has been written.
    const elapsed = chat.animations.at(-1).currentTime ?? 0;
    if (elapsed >= 5050) return finish();
    chat.type(elapsed);
    frame = requestAnimationFrame(tick);
  }

  function sync() {
    cancelAnimationFrame(frame);
    if (complete) return;
    const play = visible && !paused && !document.hidden;
    if (play && !chat.animations.length) {
      chat.type(0);
      chat.start();
      control.hidden = false;
    }
    // play() on an already finished effect would restart it at zero.
    for (const animation of chat.animations) {
      if (play && animation.playState === "paused") animation.play();
      if (!play && animation.playState === "running") animation.pause();
    }
    if (play) frame = requestAnimationFrame(tick);
  }

  function scroll() {
    const progress = route.progress();
    // Let a brisk scroll advance the exchange without replaying earlier text.
    if (!paused && !complete && progress > 0 && chat.animations.length) {
      const time = progress / .22 * 5050;
      if (time > chat.animations.at(-1).currentTime) {
        for (const animation of chat.animations) animation.currentTime = time;
      }
    }
    if (progress >= .22 && !complete) {
      paused = false;
      control.hidden = false;
      finish();
    }
    route.draw(Math.min(progress, 1));
    story.draw((progress - 1) * 2.1);
  }
  const layout = () => { route.measure(); story.measure(); scroll(); };
  const resize = new ResizeObserver(layout);
  resize.observe(stage);
  resize.observe(find(".tasks"));
  layout();
  const observer = new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting) scene.dataset.near = "";
    visible = entry.intersectionRatio >= .86;
    sync();
  }, { threshold: [0, .86] });
  observer.observe(stage);
  // A keyboard user can enter either surface without having to scrub.
  scene.addEventListener("focusin", event => {
    if (overview.contains(event.target) && (route.progress() < .96 || route.progress() > 1.1)) route.jump(1);
    else if (find(".brief").contains(event.target) && route.progress() > .15) route.jump(0);
  }, { signal });
  control.addEventListener("click", () => {
    if (complete) {
      complete = false;
      delete scene.dataset.complete;
    } else {
      paused = !paused;
    }
    scene.toggleAttribute("data-paused", paused);
    scene.toggleAttribute("data-playing", !paused);
    control.setAttribute("aria-label", paused ? "Resume morning example" : "Pause morning example");
    sync();
  }, { signal });
  document.addEventListener("visibilitychange", sync, { signal });
  window.addEventListener("scroll", scroll, { passive: true, signal });
  return () => {
    finish();
    events.abort();
    resize.disconnect();
    observer.disconnect();
    control.hidden = true;
    delete scene.dataset.motion;
    delete scene.dataset.docked;
    delete scene.dataset.near;
    delete scene.dataset.complete;
    story.clear();
    route.clear();
  };
}

const cramped = matchMedia("(max-height: 649px), (max-width: 319px)");
let dispose;
function preferences() {
  if (cramped.matches || quiet.matches || connection?.saveData) {
    dispose?.();
    dispose = undefined;
  } else if (!dispose) {
    dispose = mount();
  }
}
cramped.addEventListener("change", preferences);
quiet.addEventListener("change", preferences);
connection?.addEventListener("change", preferences);
preferences();
