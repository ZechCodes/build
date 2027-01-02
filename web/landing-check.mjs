// Run against scripts/preview-landing.py after building landing/. The only
// signup requests in this check are intercepted in Chromium.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";

const base = process.env.LANDING_URL || "http://127.0.0.1:4173";
const output = process.env.LANDING_REVIEW_DIR || "/tmp/build-landing-review";
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const widths = [320, 390, 760, 768, 1024, 1440, 1920, 2560];
const viewport = width => ({ width, height: width === 1920 ? 1080 : width <= 760 ? 844 : 900 });

async function open(width, mode = "motion", colorScheme = "light") {
  const page = await browser.newPage({
    viewport: viewport(width), colorScheme,
    javaScriptEnabled: mode !== "static",
    reducedMotion: mode === "still" ? "reduce" : "no-preference",
  });
  page.setDefaultTimeout(8000);
  const errors = [];
  const media = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("request", request => {
    const asset = request.url().match(/\/((?:day|evening)(?:-phone)?)\.[\w-]{8}\.(mp4|webp)$/);
    if (asset) media.push(asset[1] + "." + asset[2]);
  });
  if (mode === "save") {
    await page.addInitScript(() => Object.defineProperty(navigator.connection, "saveData", { value: true }));
  }
  const response = await page.goto(base);
  assert.equal(response.status(), 200);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].map(image => {
      image.loading = "eager";
      return image.decode();
    }));
  });
  return { page, errors, media };
}

async function checkFirstScreen() {
  const { page, errors } = await open(1635);
  for (const [width, height] of [
    [1635, 1015], [1440, 900], [1280, 720], [1920, 1080], [2560, 1440], [1280, 600],
  ]) {
    await page.setViewportSize({ width, height });
    const { y } = await page.locator(".dispatch").boundingBox();
    assert.ok(y >= height, `Next section starts at y=${y}, inside the ${width}×${height} viewport`);
    const film = await page.locator(".frames").boundingBox();
    assert.ok(Math.abs(film.y + film.height - height) < 1, `Film reaches the fold at ${width}×${height}`);
    const tools = await page.locator(".hero .tools").boundingBox();
    assert.ok(tools.y + tools.height <= height, `Tools fit the first screen at ${width}×${height}`);
  }
  for (const [width, height] of [[1024, 1366], [820, 1180], [390, 844]]) {
    await page.setViewportSize({ width, height });
    const film = await page.locator(".frames").boundingBox();
    const next = await page.locator(".dispatch").boundingBox();
    assert.ok(next.y - film.y - film.height >= 40, `Space separates the two pictures at ${width}×${height}`);
  }
  assert.deepEqual(errors, []);
  await page.close();
}

async function checkLayout(page, width) {
  const phone = width <= 760;
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  const frame = await page.locator(".frames").boundingBox();
  if (phone) assert.ok(Math.abs(frame.width / frame.height - 6 / 7) < 0.001);
  else assert.ok(frame.width / frame.height <= 16 / 9 + .001, "no vertical crop on desktop");
  if (width <= 1920) assert.ok(Math.abs(frame.x + frame.width - width) < 1);
  assert.deepEqual(await page.locator(".frames img").boundingBox(), frame, "poster fills the frame");
  assert.deepEqual(await page.locator(".frames video").boundingBox(), frame, "film fills the same frame");
  assert.ok((await page.locator(".hero .cta").boundingBox()).y < viewport(width).height);
  for (const pane of ["dashboard", "feedback", "why", "editor", "terminal", "review", "commented", "merged"]) {
    const src = await page.locator(`.stage .${pane} img`).evaluate(img => img.currentSrc);
    assert.ok(src.endsWith(`/${pane}${phone ? "-phone" : ""}.webp`), src);
  }
  for (const capture of await page.locator(".capture:visible").all()) {
    assert.ok(await capture.evaluate(a => a.href === a.querySelector("img").currentSrc),
      "enlarging keeps the visible version");
    const box = await capture.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width, "entire app view fits");
  }
  assert.equal(await page.locator("h1").count(), 1);
  assert.equal(await page.locator('a[href="{{repository_url}}"]').count(), 0);
  assert.equal(await page.locator('a[href="https://github.com/ZechCodes/build"]').count(), 2);
}

async function showExample(group) {
  await group.evaluate(el => el.scrollIntoView({ block: "center" }));
  // Let the viewport observer see the new position before advancing time.
  await group.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function checkDispatch() {
  const { page, errors } = await open(390);
  const control = page.getByRole("button", { name: "Pause morning example" });
  const travel = async progress => {
    await page.locator(".dispatch").evaluate((scene, position) => {
      const stage = scene.querySelector(".stage");
      if (!stage || getComputedStyle(stage).position !== "sticky") throw Error("Expected scroll-driven stage");
      scrollTo(0, scrollY + scene.getBoundingClientRect().top + position * 2.1 * stage.offsetHeight);
    }, progress);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  await travel(0);
  await control.waitFor({ timeout: 2000 });
  const button = await control.boundingBox();
  const chat = await page.locator(".glass").boundingBox();
  assert.ok(button.y + button.height < chat.y || button.x + button.width < chat.x);
  await control.press("Space");
  const resume = page.getByRole("button", { name: "Resume morning example" });
  await resume.waitFor();
  const draft = page.locator(".draft");
  const paused = await draft.textContent();
  await page.waitForTimeout(240);
  assert.equal(await draft.textContent(), paused);
  await resume.press("Enter");
  await page.waitForFunction(text => document.querySelector(".draft").textContent !== text, paused);
  // Resuming the reply must never replay the send action.
  const composer = page.locator(".composer");
  await page.waitForFunction(() => getComputedStyle(document.querySelector(".composer")).opacity === "0");
  await control.press("Space");
  await resume.press("Enter");
  await page.waitForTimeout(65);
  assert.equal(await composer.evaluate(el => getComputedStyle(el).opacity), "0");
  const count = page.locator(".active-count");
  assert.equal(await count.count(), 1);
  assert.equal(await count.textContent(), "5");
  await travel(.38);
  const crossing = await page.locator(".assignments li").first().boundingBox();
  const field = await page.locator(".glass").boundingBox();
  assert.ok(crossing.y + crossing.height < field.y + field.height * .82 || field.x + field.width < crossing.x,
    "the departing composer stays clear of task 208");
  await travel(.54);
  const [first, second] = await Promise.all((await page.locator(".assignments li").all()).map(row => row.boundingBox()));
  assert.ok(first.y + first.height < second.y, "the sheets must never cover each other");
  assert.ok(await page.locator(".composer").isHidden());
  // Hit-test with the decorative layer enabled to catch reflections over type.
  await page.addStyleTag({ content: ".assignments * { pointer-events: auto !important; }" });
  assert.ok(await page.locator(".task-face").evaluateAll(faces => faces.every(face => {
    const { x, y, width, height } = face.getBoundingClientRect();
    return face.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  })), "the printed faces sit above their glass and reflections");
  await travel(.82);
  const rows = await page.locator(".assignments li").evaluateAll(items => items.map(item => item.getBoundingClientRect().toJSON()));
  assert.ok(rows[0].bottom < rows[1].top, "both assignments stay separate as they stack");
  await travel(1);
  assert.equal(await count.textContent(), "7");
  await page.getByRole("button", { name: "Replay morning example" }).waitFor({ state: "attached" });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator(".morning-control").waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);
  await page.close();
}

// Distances in viewport heights after the assignments reach Tasks.
async function visit(page, position) {
  await page.locator(".dispatch").evaluate((scene, p) => {
    scrollTo(0, scene.getBoundingClientRect().top + scrollY + (2.1 + p) * scene.querySelector(".stage").offsetHeight);
  }, position);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function checkOutputStability(page) {
  const shifts = await page.evaluate(async () => {
    const scene = document.querySelector(".dispatch");
    const top = scrollY + scene.getBoundingClientRect().top;
    const height = scene.querySelector(".stage").offsetHeight;
    const entries = [];
    const observer = new PerformanceObserver(list => entries.push(...list.getEntries()));
    observer.observe({ type: "layout-shift" });
    for (const [start, end] of [[5.49, 6.08], [7.75, 8.82]]) {
      for (let p = start; p < end; p += .025) {
        scrollTo(0, top + (2.1 + p) * height);
        await new Promise(requestAnimationFrame);
      }
    }
    await new Promise(requestAnimationFrame);
    entries.push(...observer.takeRecords());
    observer.disconnect();
    return entries.map(entry => entry.value);
  });
  assert.deepEqual(shifts, [], "revealing output and diff lines should never shift layout");
}

async function checkJourney(page, width) {
  if (width === 390 || width === 1440) await checkOutputStability(page);
  const height = viewport(width).height;
  for (const [at, name] of [
    [0, "dashboard"], [.64, "feedback"], [2.3, "alerts"], [3.15, "selected"], [3.54, "answered"],
    [3.94, "resumed"], [5.1, "editor"], [6.1, "terminal"], [6.66, "why"],
    [8.9, "review"], [9.5, "commented"], [10.3, "merged"],
    [5.1, "editor"], [3.94, "resumed"], [3.15, "selected"],
  ]) {
    await visit(page, at);
    const link = page.locator(".stage .capture." + name);
    assert.ok(await link.isVisible(), name);
    const box = await link.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= height,
      name + " fits the reading position at " + width);
    if (name === "dashboard") {
      const heading = await page.locator(".overview h2").boundingBox();
      const controls = await page.locator(".tasks .steps").boundingBox();
      assert.ok(heading.y + heading.height <= controls.y, "task controls clear the heading");
      assert.ok(heading.y > 0 && box.y + box.height + 9 <= height, "the longer introduction and task frame fit");
    }
    if (name === "dashboard" && width === 1440) {
      const bounds = await page.locator(".stage .dashboard img").boundingBox();
      // Keep 12px task titles legible and retain all four working rows.
      const scale = bounds.width / 1290;
      assert.ok(12 * scale >= 15, "readable task titles on desktop");
      assert.ok(bounds.y + 495 * scale <= box.y + box.height + 1);
    }
    if (name === "editor" && width > 760) {
      const copy = await page.locator(".work-intro").boundingBox();
      assert.ok(copy.x + copy.width < box.x, "keep workspace copy clear of the editor");
    }
    if (name === "terminal" && width === 390) {
      assert.ok(box.width > 310, "zoom into the phone console for the test output");
    }
    assert.ok(await link.evaluate(el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }), name + " can be enlarged");
  }
  assert.equal(await page.locator("[data-current]").count(), 1, "no previous chapter behind the question");
  await page.locator(".answer input:checked").press("ArrowLeft");
  await visit(page, 3.94);
  assert.ok(await page.locator(".answer input").first().isChecked(), "keep a manual selection");
}

async function checkVoice(page, width) {
  const demo = page.locator(".experimental .voice-demo");
  assert.equal(await page.locator(".dispatch .conversation").count(), 0);
  await page.locator('a[href="#voice-example"]').click();
  await page.waitForURL("**/#voice-example");
  await showExample(demo);
  const voice = demo.locator(".voice");
  const box = await voice.boundingBox();
  assert.ok(box.y > 0 && box.y + box.height < viewport(width).height);
  assert.equal(await demo.locator(".exchange dd").count(), 4);
  assert.equal(await demo.locator(".exchange dd[data-speaking]").count(), 1);
  assert.ok(await demo.locator(".wave").isVisible());
  if ([390, 1440].includes(width)) {
    await page.screenshot({ path: path.join(output, `voice-${width}.png`) });
  }
}

async function checkStory(page) {
  for (const group of await page.locator(".sequence").all()) {
    const steps = group.locator("input");
    const height = await group.evaluate(el => el.offsetHeight);
    await steps.first().focus();
    await page.keyboard.press("Space");
    for (const step of await steps.all()) {
      if (!(await step.isChecked())) await page.keyboard.press("ArrowRight");
      assert.ok(await step.isChecked());
      await group.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)));
      assert.equal(await group.evaluate(el => el.offsetHeight), height);
      const shown = group.locator(".capture:visible");
      assert.equal(await shown.count(), 1);
      assert.ok(await shown.evaluate((link, name) =>
        link.classList.contains(name) && link.href === link.querySelector("img").currentSrc,
      await step.inputValue()));
    }
  }
}

async function checkFilm(width) {
  const { page, errors, media } = await open(width);
  const video = page.locator("video");
  const file = width <= 760 ? "day-phone" : "day";
  await page.getByRole("button", { name: "Pause film" }).waitFor();
  assert.equal(media[0], file + ".webp");
  assert.ok(media.includes(file + ".mp4"));
  assert.ok(await page.locator(".frames img").evaluate((img, file) =>
    img.currentSrc.split("/").pop().startsWith(file + "."), file));
  assert.ok(media.every(name => name === file + ".mp4" || name === file + ".webp"));
  assert.ok(await video.evaluate(v => v.muted && v.loop && v.playsInline && v.videoWidth > 0));
  await checkLayout(page, width);
  await page.waitForFunction(() => document.querySelector("video").seekable.end(0) > 0);
  const toggle = page.locator(".day button");
  await toggle.press("Space");
  await page.getByRole("button", { name: "Play film" }).waitFor();
  await page.evaluate(() => window.scrollTo(0, 0));
  if ([390, 1440, 1920].includes(width)) {
    await page.screenshot({ path: path.join(output, `build-${width}.png`), fullPage: width !== 1920 });
  }
  if ([390, 1440].includes(width)) {
    await visit(page, 9.5);
    await page.screenshot({ path: path.join(output, `review-${width}.png`) });
  }
  assert.ok(await video.evaluate(v => v.paused));
  await page.evaluate(() => window.scrollTo(0, 0));
  await toggle.scrollIntoViewIfNeeded();
  await toggle.press("Enter");
  await page.getByRole("button", { name: "Pause film" }).waitFor();
  await checkJourney(page, width);
  await checkVoice(page, width);
  await checkStory(page);
  await page.waitForFunction(() => document.querySelector("video").paused);
  assert.deepEqual(errors, []);
  await page.close();
}

async function checkPoster(mode) {
  const { page, errors, media } = await open(390, mode);
  assert.ok(await page.locator(".experimental .voice").isVisible());
  assert.equal(await page.locator(".voice-demo[data-motion]").count(), 0);
  if (mode !== "static") {
    await page.clock.install();
    await showExample(page.locator(".answer"));
    await page.clock.fastForward(10000);
    assert.ok(await page.locator(".answer input").first().isChecked(), mode);
    await checkStory(page);
  }
  await page.locator('a[href="#privacy-summary"]').click();
  await page.waitForURL("**/#privacy-summary");
  if (mode === "static") await page.locator("#privacy-summary summary").press("Enter");
  assert.ok(await page.locator("#privacy-summary p").first().isVisible());
  await page.locator(".morning-control").waitFor({ state: "hidden" });
  assert.equal(await page.locator(".dispatch[data-playing]").count(), 0);
  assert.equal(await page.locator(".dispatch[data-motion]").count(), 0);
  assert.deepEqual(media, ["day-phone.webp"], mode);
  if (mode === "static") {
    assert.ok(await page.locator(".day button").isHidden());
  } else {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.getByRole("button", { name: "Play film" }).click();
    await page.getByRole("button", { name: "Pause film" }).waitFor();
    assert.deepEqual([...new Set(media)], ["day-phone.webp", "day-phone.mp4"]);
    // Play opts into this file only, not another download on rotation.
    await page.setViewportSize(viewport(1440));
    await page.getByRole("button", { name: "Play film" }).waitFor();
    assert.ok(await page.locator("video").evaluate(v => v.hidden && !v.hasAttribute("src")));
    assert.ok(!media.includes("day.mp4"));
  }
  assert.deepEqual(errors, []);
  await page.close();
}

async function checkShortWindow() {
  const { page, errors } = await open(1280);
  await page.setViewportSize({ width: 1280, height: 600 });
  await page.locator(".dispatch[data-motion]").waitFor({ state: "detached" });
  await checkStory(page);
  assert.deepEqual(errors, []);
  await page.close();
}

async function checkPreferences() {
  const { page, errors } = await open(1440);
  const toggle = page.locator(".day button");
  await toggle.waitFor();
  await page.getByRole("button", { name: "Pause film" }).click();
  await page.setViewportSize(viewport(390));
  await page.locator("video").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Play film" }).click();
  await page.getByRole("button", { name: "Pause film" }).waitFor();
  assert.equal(await page.locator("video").evaluate(v => v.videoWidth), 804);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.getByRole("button", { name: "Play film" }).waitFor();
  assert.ok(await page.locator("video").evaluate(v => v.paused && v.hidden));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.getByRole("button", { name: "Pause film" }).waitFor();
  assert.deepEqual(errors, []);
  await page.close();
}

async function checkTheme(width, mode) {
  const { page, errors, media } = await open(width, mode, "dark");
  const phone = width <= 760;
  const suffix = phone ? "-phone" : "";
  const film = page.locator("video");
  async function expectTheme(dark) {
    const file = (dark ? "evening" : "day") + suffix;
    const root = dark ? "rgb(20, 25, 31)" : "rgb(255, 255, 255)";
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor), root);
    await page.waitForFunction(({ dark, file }) => [...document.images].every(img => {
      if (img.closest(".day")) return img.currentSrc.includes("/" + file + ".");
      if (!img.closest(".capture, .sky")) return true;
      const link = img.closest(".capture");
      return img.complete && img.naturalWidth && img.currentSrc.includes("/app/dark/") === dark
        && (!link || link.href === img.currentSrc);
    }), { dark, file });
    if (mode === "motion") {
      await page.waitForFunction(file => {
        const video = document.querySelector("video");
        return !video.hidden && !video.paused && video.currentSrc.includes("/" + file + ".");
      }, file);
    } else {
      assert.ok(await film.evaluate(v => v.hidden && !v.hasAttribute("src")));
    }
  }
  await expectTheme(true);
  assert.ok(media.length > 0 && media.every(f => f.startsWith("evening" + suffix + ".")));
  await page.emulateMedia({ colorScheme: "light" });
  await expectTheme(false);
  await page.emulateMedia({ colorScheme: "dark" });
  await expectTheme(true);
  if (mode === "motion") {
    await page.getByRole("button", { name: "Pause film" }).click();
    await checkJourney(page, width);
    await checkVoice(page, width);
    await checkStory(page);
  } else assert.ok(media.every(file => file.endsWith(".webp")));
  assert.deepEqual(errors, []);
  await page.close();
}

// Compare the painted arrow with the lowercase “o”. Text boxes include
// ascenders and descenders, so their centres miss a low glyph.
async function checkWaitlistArrow(width, colorScheme) {
  const page = await browser.newPage({
    viewport: viewport(width), colorScheme, deviceScaleFactor: 4, reducedMotion: "reduce",
  });
  await page.goto(base);
  await page.evaluate(() => document.fonts.ready);
  const link = page.locator(".hero .cta");
  const png = await link.screenshot();
  const offset = await link.evaluate(async (button, data) => {
    const label = button.firstChild;
    const start = label.textContent.indexOf("o");
    const letter = document.createRange();
    letter.setStart(label, start);
    letter.setEnd(label, start + 1);

    const image = new Image();
    image.src = "data:image/png;base64," + data;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0);
    const left = Math.floor(button.getBoundingClientRect().left);
    function center(rect) {
      const x = Math.round((rect.left - left) * devicePixelRatio);
      const w = Math.round(rect.width * devicePixelRatio);
      // Stay inside the pill and sample its solid background above the ink.
      const pixels = ctx.getImageData(x, image.height / 4, w, image.height / 2).data;
      const ink = [];
      for (let i = 0; i < pixels.length; i += 4) {
        if (Math.abs(pixels[i] - pixels[0]) > 128) ink.push(Math.floor(i / (4 * w)));
      }
      return (ink[0] + ink.at(-1)) / (2 * devicePixelRatio);
    }
    const arrow = button.querySelector("[aria-hidden]").getBoundingClientRect();
    return center(arrow) - center(letter.getBoundingClientRect());
  }, png.toString("base64"));
  console.log(`Waitlist arrow at ${width}px (${colorScheme}): ${offset}px from lowercase centre`);
  assert.ok(Math.abs(offset) <= 0.5, "Waitlist arrow should line up with the lowercase letters");
  assert.equal(await link.locator('svg[aria-hidden="true"]').getAttribute("stroke"), "currentColor");
  await page.close();
}

async function checkSignup() {
  const { page } = await open(390, "still");
  const attempts = [];
  await page.route("**/api/waitlist", route => {
    attempts.push(route.request().postDataJSON());
    return route.fulfill({ status: attempts.length === 1 ? 503 : 204 });
  });
  await page.locator(".hero .cta").press("Enter");
  await page.waitForURL("**/#waitlist");
  const input = page.getByRole("textbox", { name: "Email address" });
  await input.fill("invalid");
  await input.press("Enter");
  assert.deepEqual(attempts, []);
  const email = "landing-check@example.com";
  await input.fill(email);
  await input.press("Enter");
  await page.locator(".waitlist-error").waitFor();
  assert.equal(await input.inputValue(), email);
  await input.press("Enter");
  await page.locator(".waitlist-success").waitFor();
  assert.equal(await page.locator("[data-waitlist-email]").textContent(), email);
  assert.deepEqual(attempts, [{ email }, { email }]);
  await page.close();
}

try {
  await mkdir(output, { recursive: true });
  for (const width of [390, 1440]) {
    for (const theme of ["light", "dark"]) await checkWaitlistArrow(width, theme);
  }
  await checkFirstScreen();
  await checkDispatch();

  for (const width of widths) {
    console.log(`Checking ${width}px`);
    await checkFilm(width);
  }
  for (const mode of ["static", "still", "save"]) {
    console.log(`Checking ${mode} mode`);
    await checkPoster(mode);
  }
  for (const width of [390, 1440]) {
    for (const mode of ["motion", "still", "save"]) await checkTheme(width, mode);
    const { page, media } = await open(width, "static", "dark");
    assert.equal(media[0], width === 390 ? "evening-phone.webp" : "evening.webp");
    assert.ok(await page.locator(".capture img").evaluateAll(images => images.every(img => img.currentSrc.includes("/app/dark/"))));
    await page.close();
  }
  await checkShortWindow();
  await checkPreferences();
  await checkSignup();
  console.log(`Landing checks passed at ${widths.join(", ")} px. Captures in ${output}`);
} finally {
  await browser.close();
}
