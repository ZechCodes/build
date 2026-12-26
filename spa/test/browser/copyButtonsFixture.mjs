import { mountTaskMarkdown } from "./markdownSurfacesFixture.mjs";
import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";

const LONG_LINE = 'const report = await collectEveryMeasurement({ from: "2026-10-01", until: "2026-10-20", group: "device", include: ["latency", "errors"] });';
export const BODY = `The long line is the first one here, so there is something for the button to stand beside.

\`\`\`js
${LONG_LINE}
save(report);
\`\`\`

\`\`\`
npm test
\`\`\`

> A plain quote, long enough to reach the far edge of the column and go on to a second line below the first one.
>
> > A quote inside it.
>
> \`\`\`sh
> npm run build
> \`\`\`

> [!WARNING]
> Clear the cache first.

> Short.`;

const OTHER_AGENT = { id: "agent-9", owner: { kind: "project", id: "proj-1", name: "Build" }, topic: "Review" };
const MESSAGES = [
  { role: "user", body: "What changed?\n\n```\nmine\n```" },
  { role: "agent", body: BODY },
  { role: "agent", body: "One more line." },
  { role: "user", from_agent: OTHER_AGENT, body: "The review is done, and the report from it is long enough to run to the far edge." },
  { role: "agent", sent_to: OTHER_AGENT, body: "Thanks. Merging." },
];

const settle = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

async function start(page, basePath, theme) {
  await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
  await loadBrowserModules(page, { copy: "src/core/copyControls.js" }, basePath);
  await page.evaluate(() => {
    window.__copied = [];
    window.__refused = 0;
    window.__layoutModules.copy.installCopyControls(document, {
      clipboard: () => ({ writeText: async (text) => { window.__copied.push(text); } }),
      onRefused: () => { window.__refused += 1; },
    });
  });
  await settle(page);
}

export async function mountConversation(page, basePath, theme = "light") {
  await mountLayout(page, '<main id="conversation" class="review-thread"></main>', {
    basePath, styles: "html,body{height:100%;margin:0}body{display:block}#conversation{box-sizing:border-box;height:100%;overflow:auto;background:var(--chat);max-width:820px;margin:auto}",
  });
  await loadBrowserModules(page, { thread: "src/core/thread.js" }, basePath);
  await page.evaluate((messages) => {
    const { threadHtml, createThreadState } = window.__layoutModules.thread;
    const threadState = createThreadState();
    threadState.openSentMessage("m5", true);
    window.__draw = () => threadHtml({
      id: "copy-buttons", items: messages.map((data, index) => ({ type: "message", data: {
        id: `m${index + 1}`, sequence: index + 1, created_at: "2026-10-20T15:00:00Z", ...data,
      } })),
    }, { place: { deviceId: "d1", projectId: "proj-1" }, threadState });
    document.querySelector("#conversation").innerHTML = window.__draw();
  }, MESSAGES);
  await start(page, basePath, theme);
}

export async function mountTask(page, basePath, theme = "light") {
  await mountTaskMarkdown(page, basePath, theme, BODY);
  await start(page, basePath, theme);
}

/** How far the outer icon (Reply when paired with Copy) is from the right edge,
 * beside how far that box's own first thing (the sender's icon, the label, the
 * words) is from its left edge. Also what cuts the button off, and what scrolls
 * sideways around it. */
export const copyIconInsets = (page) => page.evaluate(() => {
  const FRAMES = ".md-code-block, .md-quote, .md-alert, .task-comment-card, .from-agent > .thread-comment-card, .thread-sent .thread-body, .chat-msg.agent";
  const LEADS = ".task-avatar, .chat-avatar, .md-code-label";
  const shown = (element) => element.getClientRects().length > 0;
  const nameOf = (element) => element.className || element.id || element.tagName;
  const firstWords = (frame) => {
    const words = document.createTreeWalker(frame, NodeFilter.SHOW_TEXT);
    while (words.nextNode()) if (words.currentNode.data.trim()) {
      const range = document.createRange();
      range.selectNodeContents(words.currentNode);
      if (range.getClientRects().length) return range.getBoundingClientRect().left;
    }
    return NaN;
  };
  const leadInset = (frame) => {
    // These have no edge drawn on the right, so the words' own edge is theirs.
    if (frame.matches(".md-quote, .chat-msg.agent, .thread-body")) return 0;
    // A code block with no language has the same place for it, empty.
    const lead = [...frame.querySelectorAll(LEADS)].find(shown)?.getBoundingClientRect().left ?? firstWords(frame);
    return lead - frame.getBoundingClientRect().left;
  };
  const around = (element) => {
    const found = [];
    for (let parent = element.parentElement; parent; parent = parent.parentElement) found.push(parent);
    return found.filter((one) => getComputedStyle(one).overflowX !== "visible");
  };
  return [...document.querySelectorAll(".copy-button:not(.md-code-wrap)")].filter(shown).map((button) => {
    const frame = button.closest(FRAMES), box = button.getBoundingClientRect();
    const outer = button.nextElementSibling?.matches(".message-reply") ? button.nextElementSibling : button;
    const icon = [...outer.querySelectorAll("svg")].find(shown).getBoundingClientRect();
    const holders = around(button);
    return {
      button: `${button.getAttribute("aria-label")} in ${nameOf(frame)}`,
      avatar: Boolean(frame.matches(".task-comment-card")),
      lead: leadInset(frame), icon: frame.getBoundingClientRect().right - icon.right, size: box.width,
      cutBy: holders.filter((one) => { const edge = one.getBoundingClientRect(); return outer.getBoundingClientRect().right > edge.right + .5 || box.left < edge.left - .5; }).map(nameOf),
      scrolls: holders.filter((one) => /auto|scroll/.test(getComputedStyle(one).overflowX) && one.scrollWidth > one.clientWidth).map(nameOf),
    };
  });
});

/** The buttons whose icon is out of line, cut off or scrolls its box: none. An
 * icon may stand a little nearer the edge than the words opposite, never
 * further in; beside a sender's icon the two match. */
export const misplacedCopyIcons = (insets) => insets.filter(({ avatar, lead, icon, cutBy, scrolls }) =>
  !(icon - lead <= 1 && lead - icon <= (avatar ? 1 : 3.5)) || cutBy.length || scrolls.length);
