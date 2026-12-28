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
    const chat = panel.getBoundingClientRect();
    animate(find(".terrain"), { transform: ["translate(-5%, 5%) rotate(4deg)", "none"] }, 0, 5700);
    animate(panel, { transform: ["perspective(1200px) rotateY(-9deg) translateY(16px)", "none"] }, 0, 2080);
    animate(find(".composer i"), { transform: ["scale(.6)", "scale(1.55)"], opacity: [0, 1, 0] }, 1360, 440);
    animate(find(".composer"), { transform: ["none", "translateY(45%)"], opacity: [1, 0] }, 1540, 260);
    animate(find(".outgoing"), { transform: ["translateY(269%) scale(.90)", "none"], opacity: [0, 1, 1] }, 1550, 550);
    animate(find(".reply"), { transform: ["translateY(18px)", "none"], opacity: [0, 1] }, 2120, 350);
    all(".assignments li").forEach((el, i) => {
      const rect = el.getBoundingClientRect();
      const x = chat.left + chat.width / 2 - rect.left - rect.width / 2;
      const y = chat.top + chat.height * (.66 + i * .11) - rect.top - rect.height / 2;
      animate(el, [
        { transform: `translate(${x}px, ${y}px) scale(.5)`, opacity: 0 },
        { transform: `translate(${x * .58}px, ${y * .58 - 20}px) scale(.85)`, opacity: 1, offset: .38 },
        { transform: "translate(0,-3px) scale(1.02)", opacity: 1, offset: .85 },
        { transform: "none", opacity: 1 },
      ], starts[i + 1] + 570, 780, "cubic-bezier(.25,.6,.32,1)");
    });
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

// Carry the two agent marks from the assignments to the actual dashboard
// rows. Measure once per layout change, never in the per-frame loop.
function routes() {
  const list = all(".assignments i");
  const paths = all(".route > svg path");
  const cards = all(".carrier");
  const screens = find(".tasks .screens");
  const dashboard = find(".dashboard");
  const taskList = document.createElement("div");
  taskList.className = "task-list";
  taskList.setAttribute("aria-hidden", "true");
  const slices = [0, 1, 2].map(() => taskList.appendChild(document.createElement("div")));
  const count = document.createElement("span");
  count.className = "active-count";
  count.setAttribute("aria-hidden", "true");
  dashboard.append(taskList, count);
  const rows = list.map(() => {
    const row = document.createElement("div");
    row.className = "arrival";
    row.setAttribute("aria-hidden", "true");
    return screens.appendChild(row);
  });
  let lengths, from, to, previous;

  function measure() {
    previous = undefined;
    scene.dataset.routing = "";
    const root = scene.getBoundingClientRect();
    const chat = panel.getBoundingClientRect();
    const lane = root.width - (root.width > 760 ? root.width * .19 : 30);
    const target = rows[1].getBoundingClientRect();
    from = scrollY + chat.bottom - innerHeight * .63;
    to = scrollY + target.bottom - innerHeight * .52;
    lengths = paths.map((path, i) => {
      const a = list[i].getBoundingClientRect();
      const b = rows[i].getBoundingClientRect();
      const x = a.left - root.left + a.width / 2;
      const y = a.top - root.top + a.height / 2;
      const endX = b.left - root.left + 25;
      const endY = b.top - root.top + b.height / 2;
      const bend = (endY - y) * .25;
      const midX = lane - (1 - i) * (root.width > 760 ? 40 : 8);
      const underChat = Math.max(y + 90, chat.bottom - root.top + 55);
      const stem = root.width > 760 ? x + 95 : midX;
      path.setAttribute("d", `M${x} ${y} C${stem} ${y} ${stem} ${underChat} ${stem} ${underChat}
        C${stem} ${underChat + 75} ${midX} ${underChat} ${midX} ${underChat + 125}
        C${midX} ${endY + 25} ${endX + bend} ${endY - 100} ${endX} ${endY}`);
      return path.getTotalLength();
    });
  }

  function draw(progress) {
    progress = Math.min(1, Math.max(0, progress));
    if (progress === previous) return;
    previous = progress;
    const arrivals = [0, 1].map(i => Math.min(1, Math.max(0, (progress * 1.4 - i * .18 - .89) * 6)));
    const [first, second] = arrivals;
    slices.forEach((slice, i) => {
      const distance = i === 0 ? first - 1 : first + second - 2;
      slice.style.transform = `translateY(calc(var(--height) * ${distance}))`;
    });
    const active = 5 + Math.round(first) + Math.round(second);
    if (count.textContent !== String(active)) count.textContent = String(active);
    const pulse = Math.sin((first + second) * Math.PI) ** 2;
    count.style.transform = `scale(${1 + pulse * .55})`;
    count.style.backgroundColor = pulse > .1 ? "#5cffce" : "#f4f4f4";
    taskList.hidden = count.hidden = progress === 0 || second === 1;
    paths.forEach((path, i) => {
      const p = Math.max(0, Math.min(1, progress * 1.4 - i * .18));
      const point = path.getPointAtLength(p * lengths[i]);
      const opacity = Math.min(1, p * 14, (1 - p) * 12);
      path.style.strokeDasharray = `0 ${Math.max(0, p - .21)} ${Math.min(p, .21)} 1`;
      path.style.opacity = opacity * .6;
      cards[i].style.opacity = opacity;
      cards[i].style.transform = `translate(${point.x}px,${point.y}px) translate(-50%,-50%) scale(${.7 + opacity * .3})`;
      const flash = Math.max(0, (progress * 1.4 - i * .18 - .91) / .3);
      rows[i].style.opacity = Math.max(0, Math.min(1, flash * 6, (1 - flash) * 2));
      rows[i].style.transform = `scaleX(${Math.min(1, flash * 3)})`;
    });
  }
  return { measure, draw, progress: () => (scrollY - from) / (to - from) };
}

function mount() {
  const events = new AbortController();
  const { signal } = events;
  const chat = conversation();
  const route = routes();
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
    const elapsed = chat.animations[0].currentTime ?? 0;
    if (elapsed >= 5700) return finish();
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
    if (!scene.hasAttribute("data-routing")) return;
    const progress = route.progress();
    if (progress > .09 && !complete && !paused) {
      control.hidden = false;
      finish();
    }
    route.draw(progress);
  }
  const resize = new ResizeObserver(() => { route.measure(); scroll(); });
  resize.observe(scene);
  const observer = new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting) scene.dataset.near = "";
    visible = entry.isIntersecting && entry.intersectionRect.height >= Math.min(entry.boundingClientRect.height * .77, innerHeight * .75);
    sync();
  }, { threshold: [0, .2, .3, .4, .5, .6, .7, .78, .9, 1] });
  observer.observe(panel);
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
    delete scene.dataset.routing;
    delete scene.dataset.near;
    delete scene.dataset.complete;
    all(".arrival, .task-list, .active-count").forEach(el => el.remove());
  };
}

let dispose;
function preferences() {
  if (quiet.matches || connection?.saveData) {
    dispose?.();
    dispose = undefined;
  } else if (!dispose) {
    dispose = mount();
  }
}
quiet.addEventListener("change", preferences);
connection?.addEventListener("change", preferences);
preferences();
