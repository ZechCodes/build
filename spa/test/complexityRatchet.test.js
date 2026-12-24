// The eslint complexity ratchet only goes down (CLAUDE.md "Complexity gates").
//
// `// eslint-disable-next-line complexity` is how a function that was already
// over the cap when the gate landed stays in the tree. eslint is happy either
// way once the comment is written, so the count is asserted here: adding one
// fails this test, and retiring one is a deliberate edit of the number below.

import { describe, it, expect } from "vitest";

import { srcJsFiles, srcSourceOf } from "./treeFiles.js";

// Measured when the gate landed: 78 functions across 39 files under src/.
// 77 since diffFileHtml became a header, a body and a frame.
// 75 since the timeline became keyed rows: threadHtml took its initial message
// and its title from two named helpers, and the row builder split into a
// message row and an activity row.
// 73 since chat state moved behind addressed controllers: agent identity no
// longer migrates global draft maps, and message rendering reads its owned
// thread state instead of branching across ambient maps.
// Main's toolbar/composer extraction and chat state ownership together retire
// four counted functions, with no new exemption added.
// The editable file viewer splits file-selection setup from its async read.
// 69 since cacheSync's snapshot handler became four named steps: the active
// rows, the eviction, the watcher set, and the entities entering it — and
// syncDeviceSnapshot follows one device at a time, so onSnapshot only walks the
// merged snapshot's devices.
// 68 since capture routing is branch-only, so its manual form no longer
// exceeds the cap.
// 67 since each route kind writes its own hash: hashFromRoute looks the writer
// up instead of walking every kind in one chain.
// 66 since a row's project tag is one function both row painters call, rather
// than the same conditional written out in each of them.
// 65 since the rail's projects face lists only workspaces: a project block's
// head has one kind of surface to open and one create button, and its chevron
// is its own helper.
// 62 since a conversation's reference chips are written from one table of the
// fields a reference carries: the render reads it forwards, the wiring reads it
// backwards, and neither walks the fields one `if` at a time. The label a chip
// wears is a list of the fields it can be named by, and the lines it points at
// are their own helper.
// 61 since the pane drawer stopped guarding against chrome it writes itself:
// paneDrawerHtml always emits the scrim and the handle, and both panes always
// hand initPaneDrawer a list column, so the wiring reads straight down instead
// of asking whether each of its own parts is there.
// 59 since core/relayLink.js is gone: the relay is a rendezvous rather than a
// connection (Strict P2P Transport Spec, rule 4), so `createRelayLink` and its
// `connect` — the device-key wait, the pin check, the re-attach test and the
// backoff reconnect in one function each — left the tree with both of their
// exemptions.
// 57 since the rail reads one work item per kind: `railEntity` is a lookup
// over four small readers — a task, a project, a workspace, a branch — rather
// than one function that walks all of them.
// 56 since the console paints from the cache: `ensureTerminals` — the cached
// seed, the live listing, the unreachable machine and the unresolvable branch
// in one function — is a read of two records and a paint.
// 55 since the Files tab's listing is the `tree` record: `loadTree` reads it,
// and the machine is asked only for a directory nothing holds — which is its
// own function, beside the one that says whether a paint still speaks for
// where the reader is standing.
// 54 since the Changes pane has no poll to hold the whole of a turn in one
// function: it reads its records, paints them, and the checkout it is the only
// reader of is read by the one function a mutation already used.
// 53 since the Changes pane read is where the mutation already reads: the
// two counts above and this one are the cache-first branch, and land beside
// the four that review prioritization took with it below.
// 48 after the cache-first Git split retired another ratcheted function.
// 40 since the legacy plan page is read-only (#207): the assignment overlay,
// the gate in the stage list, the implement params and summary, and the stage
// actions went with the verbs the bridge refuses, the page's mount and render
// lost the branches that wired them, and a doc comment card names its anchor
// through a helper.
// 39 since the markdown renderer reads blocks (#229): renderMarkdown's one
// loop over every kind of line became a reader per block in
// core/markdownBlocks.js — a fence, a heading, a list, a table, a paragraph —
// each asked in turn at the line it stands on.
// 37 since the inbox's capture painter shares its activity reader with the
// status dot instead of deriving a routing spinner in its markup.
// 36 since toolbar painting delegates DOM wiring and measurement to its own step.
// 35 since capture destination defaults select from active candidates in order.
// 34 since paste uses the browser's file projection and reads text separately.
// 33 since a conversation's send is three named steps: what is missing, the
// typed message or the recording, and one attempt that restores the button.
// 32 since a lifecycle row's name is its own helper, which the fold's line reads.
const RATCHETED_FUNCTIONS = 32;

const DISABLE = "eslint-disable-next-line complexity";
// A block or file-level disable would switch the rule off for everything
// below it without touching the count above: none may exist.
const BLANKET = /eslint-disable(?!-next-line)[^\n]*complexity/;

describe("the complexity ratchet", () => {
  it("is never switched off for a whole block or file", () => {
    const blanket = srcJsFiles().filter((file) => BLANKET.test(srcSourceOf(file)));
    expect(blanket, "a blanket eslint-disable for complexity defeats the ratchet").toEqual([]);
  });

  it("holds at the count measured when the gate landed", () => {
    const found = srcJsFiles().flatMap((file) =>
      srcSourceOf(file)
        .split("\n")
        .flatMap((line, index) => (line.includes(DISABLE) ? [`${file}:${index + 1}`] : [])),
    );
    expect(
      found.length,
      "the complexity ratchet moved — split the function instead of disabling the " +
        "rule, or lower RATCHETED_FUNCTIONS when retiring one",
    ).toBe(RATCHETED_FUNCTIONS);
  });
});
