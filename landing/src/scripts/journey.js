// After the dashboard docks, distances are in stage heights. The reader owns
// the clock. No wheel interception, timers, animation loops or synthetic taps.
const ramp = (x, a, b) => Math.max(0, Math.min(1, (x - a) / (b - a)));
function ease(x, a, b) {
  const t = ramp(x, a, b);
  return t * t * (3 - 2 * t);
}

export function journey(scene, signal, jump) {
  const find = selector => scene.querySelector(selector);
  const stage = find(".stage");
  const overview = find(".overview");
  const sky = find(".sky img");
  const row = find(".route-row");
  const walk = find(".walk");
  const bench = find(".bench");
  const code = find(".code");
  const styled = new Set();
  let phone, origin, last, magnification;

  function paint(el, transform, opacity = 1) {
    styled.add(el);
    el.style.opacity = opacity;
    el.style.transform = opacity ? transform : "none";
  }

  function section(el, visible) {
    if (!visible && el.hasAttribute("data-current")) el.removeAttribute("style");
    el.toggleAttribute("data-current", visible);
    return visible;
  }

  // Keep manual radio choices. Keyboard focus can always reach a pane that
  // isn't currently in view, including each capture's full-resolution link.
  // Each stop has a visible animation interval and an absolute scroll destination.
  const stops = [
    [find(".answer"), 1.2, 2.78, 2.32],
    [find(".workspace"), 3.45, 5.35, 5.15],
    [find(".changes"), 6.22, 8.97, 8.9],
  ];
  const manual = new Set();
  function takeControl(event) {
    const group = event.target.closest(".sequence");
    if (group) {
      manual.add(group);
      group.dataset.manual = "";
    }
  }
  scene.addEventListener("focusin", event => {
    takeControl(event);
    for (const [el, start, end, at] of stops) {
      if (el.contains(event.target) && (last < start || last > end)) jump(at);
    }
  }, { signal });
  scene.addEventListener("click", takeControl, { signal });
  function select(name, step) {
    const group = find(name);
    if (manual.has(group)) return;
    const input = group.querySelectorAll("input")[step];
    if (!input.checked) input.checked = true;
  }

  function measure() {
    last = undefined;
    phone = stage.clientWidth <= 760;
    const workspace = find(".workspace");
    magnification = phone ? Math.min(1.27, .88 * stage.clientWidth / workspace.offsetWidth,
      .93 * stage.clientHeight / workspace.offsetHeight) - 1 : 0;
    const panel = find(".dashboard");
    const top = find(".tasks").offsetTop + find(".tasks .screens").offsetTop;
    // The #208 row in the two native Tasks layouts.
    origin = {
      y: top + panel.offsetHeight * (phone ? .425 : 282 / 538) - stage.clientHeight / 2,
      scale: panel.offsetWidth * (phone ? .887 : 795 / 841) / row.offsetWidth,
    };
  }

  function trail(p, resumed) {
    const lift = ease(p, .16, .95);
    const open = ease(p, .63, 1.2);
    const leave = ease(p, 2.77, 3.41);
    // Lift #208 from its actual row to the top of the question pane.
    const x = phone ? 0 : stage.clientWidth * .23 * lift;
    const y = origin.y * (1 - lift) + stage.clientHeight * (phone ? -.025 : -.24) * lift;
    paint(row, `translate3d(${x}px,${y}px,0) scale(${origin.scale * (1 - lift) + lift})`,
      ease(p, .13, .19) * (1 - ease(p, .76, .98)));
    paint(find(".trail-intro h2"), `translateY(${(1 - lift) * 60}%)`, lift);
    paint(find(".choice"), `translateY(${(1 - open) * 60}%)`, open);
    paint(walk, `translateY(${-55 * leave}%)`, ease(p, .43, .79) * (1 - ease(p, 2.77, 3.15)));
    const answer = find(".answer");
    paint(answer, `translateY(${(1 - open) * 10}%) scale(${.72 + .28 * open - .55 * leave})`,
      ease(p, .78, 1.05));
    find(".answer .screens").style.clipPath = open === 1 ? "" : `inset(-6% -10% ${100 - 106 * open}% round 14px)`;
    select(".answer", p < 1.75 ? 0 : p < 2.26 ? 1 : resumed ? 3 : 2);
    const send = p > 1.98;
    const tap = send ? ramp(p, 2.07, 2.36) : ramp(p, 1.57, 1.89);
    answer.style.setProperty("--tap-x", send ? "81%" : "20%");
    answer.style.setProperty("--tap-y", send ? "94%" : "73%");
    answer.style.setProperty("--tap", tap);
    answer.style.setProperty("--ring", Math.sin(tap * Math.PI));
    answer.style.setProperty("--sent", ease(p, 2.26, 2.48));
  }

  function work(p) {
    const enter = ease(p, 2.8, 3.43);
    const question = ease(p, 4.63, 4.92);
    const out = ease(p, 5.34, 6.04);
    paint(bench, `translateX(${-out * 100}%)`, ease(p, 3.05, 3.41));
    const consoleZoom = ease(p, 3.7, 3.99) * (1 - question);
    if (phone) paint(find(".work-intro"), `translateY(${-110 * consoleZoom}%)`, 1 - consoleZoom);
    else find(".work-intro").removeAttribute("style");
    paint(find(".workspace"), `translateY(${(1 - enter) * 65}%)
      scale(${.7 + enter * .3 + magnification * consoleZoom})`);
    select(".workspace", p < 3.83 ? 0 : p < 4.88 ? 1 : 2);
    const terminal = find(".terminal");
    const up = ease(p, 3.83, 4.01);
    styled.add(terminal);
    terminal.style.setProperty("--console", (1 - up) * 41 + "%");
    // Reveal through the baseline of each output row, leaving phone keys intact.
    const rows = Math.floor(14 * ramp(p, 4, 4.53));
    terminal.style.setProperty("--printed", (phone ? 53.86 + rows * 1.894 : 63.38 + rows * 2.13) + "%");
  }

  function review(p) {
    const arrive = ease(p, 5.35, 6.07);
    const read = ease(p, 5.52, 6.22);
    const merge = ease(p, 8.24, 8.67);
    paint(code, `translateX(${100 * (1 - arrive)}%)`, 1);
    const group = find(".changes");
    paint(group, `translateY(${(1 - read) * 16}%) scale(${.83 + .17 * read})`);
    // Start at the deletion and reveal whole rows in the capture's native pixels.
    const lines = Math.floor(7 * ramp(p, 6.25, 7.3));
    const edge = phone ? (489 + lines * 64) / 1140 : (332 + lines * 48) / 920;
    group.style.setProperty("--diff", edge * 100 + "%");
    select(".changes", p < 7.71 ? 0 : p < 8.24 ? 1 : 2);
    group.style.setProperty("--comment", ease(p, 7.71, 7.91));
    group.style.setProperty("--merge", merge);
    group.style.setProperty("--done", Math.sin(Math.PI * ramp(p, 8.56, 8.98)));
  }

  function draw(position) {
    // Hold the stage for a viewport of feedback and half a viewport for
    // the reply from Codex. Keep the original transitions on either side.
    const feedback = ramp(position, .1, 1.1);
    const reply = .5 * ramp(position, 3.61, 4.11);
    const p = Math.max(0, Math.min(9, position - feedback - reply));
    if (p === last && p === 0) return;
    select(".tasks", position > .32 && position < .98 ? 1 : 0);
    const reset = last > 0 && position === 0;
    last = p;
    const depart = ease(p, .22, .82);
    if (p > 0 || reset) {
      overview.style.transform = `translateY(${-32 * depart}%) scale(${1 - depart * .48})`;
      overview.style.opacity = 1 - depart;
      overview.style.pointerEvents = depart ? "none" : "auto";
      sky.style.transform = `scale(${1.48 - p * .036}) translateX(${-3 + Math.sin(p * .7) * 3}%)`;
    }
    if (section(walk, p > .12 && p < 3.41)) trail(p, position > 3.68);
    else row.style.opacity = 0;
    if (section(bench, p > 2.8 && p < 6.04)) work(p);
    if (section(code, p > 5.35)) review(p);
  }

  function clear() {
    for (const el of [walk, bench, code]) el.removeAttribute("data-current");
    for (const el of manual) el.removeAttribute("data-manual");
    for (const el of [...styled, row, find(".answer .screens")]) el.removeAttribute("style");
  }
  return { draw, measure, clear };
}

// The roadmap has its own scroll position. Opening a FAQ above it can
// move the demo without changing the size of the walkthrough.
export function voiceDemo(demo, signal) {
  const wave = demo.querySelector(".wave");
  const bars = Array.from({ length: 51 }, () => wave.appendChild(document.createElement("i")));
  const lines = [...demo.querySelector(".exchange").children];
  const panel = demo.querySelector(".conversation");
  demo.dataset.motion = "";
  let previous;

  function draw() {
    const active = 4 * ramp(-demo.getBoundingClientRect().top, 0, demo.offsetHeight - panel.offsetHeight);
    if (active === previous) return;
    previous = active;
    lines.forEach((line, i) => {
      const turn = Math.floor(i / 2);
      const spoken = ease(active, turn - .15, turn + .38);
      line.style.transform = `translateX(${(1 - spoken) * 3}vw)`;
      line.toggleAttribute("data-speaking", Math.floor(active) === turn);
    });
    bars.forEach((bar, i) => {
      const offset = i - 25;
      const beat = Math.sin(offset * .44 - active * 5) ** 2;
      const level = (.32 + .68 * Math.cos(offset * .91 + active * 3) ** 2) * beat;
      bar.style.transform = `scaleY(${.19 + level})`;
    });
  }

  const resize = new ResizeObserver(draw);
  resize.observe(document.body);
  window.addEventListener("scroll", draw, { passive: true, signal });
  signal.addEventListener("abort", () => {
    resize.disconnect();
    delete demo.dataset.motion;
    wave.replaceChildren();
    for (const line of lines) {
      line.style.removeProperty("transform");
      line.removeAttribute("data-speaking");
    }
  });
}
