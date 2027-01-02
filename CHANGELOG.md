# Changelog

Notable changes to the bridge (`build-bridge`). The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the bridge uses
[Semantic Versioning](https://semver.org/). Wire versions are the bridge's RPC
protocol versions; see
[Wire versioning and capabilities](ARCHITECTURE.md#wire-versioning-and-capabilities).

## [Unreleased]

- A suspended workspace no longer blocks reviews of other workspaces in the
  same project. Merging into a branch it needs is refused until you resume it.
- When a task has more sub-tasks than fit on one line, its **Tasks** progress
  now takes a line each for done, in progress or in review, and waiting, so
  unfinished work stays in view (#1069).

## [0.2.18] - 2027-01-02

Wire 3.97.0.

### Before you update

- Back up your tasks with `build-bridge backup <new file>`. If you’re
  upgrading from 0.2.15 or earlier, you’ll need that backup to go back.
  Restoring it loses changes made after the backup. Coming from 0.2.13?
  By default, each chat keeps the last seven days of conversation, with a
  minimum of 50 turns where available and a maximum of 100. Older turns
  can disappear on the first start. Tasks and comments stay.
- **Build now suspends quiet managed workspaces by default.** The daily
  check runs at or after 9 am on the bridge’s clock. If the bridge was
  off, it can run when you start it that day. A workspace is quiet after
  24 hours without an agent turn, commit or change to project files.
  An open task or a lock against deletion won’t prevent suspension.
  A working agent, an open terminal or uncommitted Git changes will.
- Suspension frees disk space by removing checkouts Build can recreate
  and build output. It keeps local commits, other local files, settings
  and conversations. To bring the checkout back, choose **Resume** in
  **Workspace settings**, message a workspace agent, assign it a task or
  address it directly in a task comment.
- To keep one workspace available, turn off **Suspend automatically when
  quiet** in **Workspace settings**. For the whole bridge, open the
  device’s **Workspaces → Quiet workspaces** settings and turn off
  **Suspend quiet workspaces automatically**. You can also change the
  quiet period and daily check time there (#2213).
- If your bridge serves a single HTTPS address, keep its previous service
  settings, certificate and key. Back up `connections.json` if present.
  To roll back, restore those settings and files. An older single-address
  bridge can’t read the new profiles or multiple addresses.
- Deploy the Build app and issuer with support for multiple HTTPS addresses
  before rolling out this bridge in production. Each address created with
  `build-bridge connections add` now has its own registration ID. Older
  issuers refuse these named registrations, so new addresses will stay
  unavailable until the issuer is updated. Existing single-address
  registrations keep their original slot (#928).

### Connections

- When the app first receives the new pairing identifier, saved connection
  choices reset to **Automatic** once. To pin a route again, open **Devices
  & keys → your device → Connection** on each client.
- Automatic tries Direct HTTPS, an existing Build HTTPS tunnel, then WebRTC.
  Cloudflare tunnels encrypt traffic in transit, but TLS terminates at
  Cloudflare’s edge, not at your Build bridge. Turn on **Only use end-to-end
  encrypted connections** to exclude the tunnel.
- A new device doesn’t get a tunnel automatically. On Linux, if your
  account has access, choose **Set up Build HTTPS tunnel** in Connection.
  The bridge verifies the Cloudflare connector and reuses it across
  bridge updates while the connector version stays the same (#1009).
- Existing Direct HTTPS and tunnel connections can stay open while the
  Build app restarts. During an outage, signing out or removing a device
  may leave an existing session active until the bridge can check access
  again. New sessions still need approval from the server (#995).
- WebRTC connections no longer get stuck waiting for more traffic before
  the bridge can send its first message (#1017).

### Direct HTTPS addresses (#956)

- In **Devices & keys → Connection**, choose an address supplied by the
  bridge. The bridge includes the port it listens on and can correct a
  saved port in place. Manual entry remains available for wildcard
  certificates and forwarded ports.
- On Linux and Mac, you can let the bridge obtain and renew a Tailscale
  certificate. Build asks first because requesting the certificate makes
  the computer’s full DNS name public.
- Build checks the address from the bridge and your browser. If a saved
  address stops answering, the ring and Connection picker show which one
  failed. Choose **Try again** or **Use Automatic** on this browser.

### Agents

- Each project’s coordinator now appears as its **Project Builder**.
  For example, the coordinator for Trailhead is **Trailhead Builder** (#2215).
- On Mac and Linux, Build offers Claude Code, Codex, Pi and OpenCode when
  installed. The bridge looks for supported Pi and OpenCode versions even
  if it finds an older installation first. The agent picker hides terminal
  versions of Claude Code, Codex and Pi. Existing agents keep their
  original setup (#979, #984, #985, #993).
- Task-filing guidance tells agents to enable notifications only when you explicitly ask for them.
- Agents are told not to make tasks wait on a release or launch, and to mark
  work Done once it’s finished and checked (#1062).

### Added

- Inbox spaces keep each project in one space. Space names and icons sync
  encrypted across devices. Keep a paired bridge with the key to recover them.
  Moving a project in General now opens its new space in that window and
  keeps the project and its chat open. Other windows stay in their own space.
- Choose **Suspend** in **Workspace settings** to see how much space
  you could free before confirming. You can suspend and resume a workspace
  manually even with automatic suspension off (#2196).
- Choose a project icon in General or an agent icon in Edit agent. Upload
  an image or pick an emoji. Agents can also follow their current harness
  or the project’s icon (#950).
- Rename an agent from its Inbox row or conversation menu, even after it
  finishes. The agent keeps your choice until you clear the name (#949).
- Pin agents and tasks above the Inbox groups on every client. Pins stay
  in the order you chose, even while snoozed or after completion (#948).

- Task comments show which agents received the full comment. Hover, focus
  or tap the read count beside the time to see names and first read times.
  Older comments have no read count (#713).
- With Build’s built-in English transcriber, spoken words appear in the
  composer as you talk. Press the waveform to stop, then edit or send the
  draft. You can keep typing while you speak. If the connection drops, Build
  keeps the recording in the browser and tries the whole recording on the
  same device. Server, Command and older bridges still transcribe after
  recording stops (#689).

### Changed

- Select the task number in a chat header to open the task in its project.
- The device menu groups processor, memory and drive readings on one line and replaces them with a notice after five minutes without updates.

### Fixed

- Pi agents no longer fail to start or resume when another process inherits the session lock during launch.
- The app opens chats at the first unread message, keeps long replies in view from the start, and offers a mint jump button when unread messages are below you.
- In Backlog, the Queue button disables immediately when you move a task out of Later, even while the list refreshes.

## [0.2.17] - 2026-12-26

Wire 3.73.0.

### Before you update

- **From 0.2.15 or earlier, back up first:** `build-bridge backup <new file>`.
  As with 0.2.16, the update changes the bridge's data and earlier versions
  can't use it afterwards. Going back means restoring the backup as well as the
  old version. From 0.2.16 the data doesn't change.

### Fixed

- A computer paired with an older version but with no settings file
  (`~/.build/config.json`) can now upgrade. The file is only written once
  something is saved, so a bridge that was paired but never given a project had
  none, and 0.2.16 would not start on it. The bridge still refuses to start,
  and leaves its data unchanged, when the settings file is there but can't be
  read, or when it is missing and the older data holds secrets that depend on it
  (#653).

## [0.2.16] - 2026-12-26

Wire 3.73.0.

### Before you update

- **From any earlier version, back up first:** `build-bridge backup <new file>`.
  This release changes the bridge's data, and earlier versions can't use it
  afterwards. Reinstalling the old version is not enough to go back: the backup
  must be restored too, which loses anything done since.

### On a Mac

- Recordings can become text with Build's own engine, as on Linux.
- Processor, memory and drive readings are not available yet (#276).
- As in 0.2.13, webhook scripts, direct HTTPS hosting and showing whether Claude
  is signed in are not available either.

### Added

- Alerts: when an agent asks you something, or a run fails, an alert stays open
  until it is answered, cleared or no longer true. Set each task and chat to
  alerts, messages or muted to choose what reaches you. What you mute goes to
  the agent that owns the work. This replaces Watch and mentions (#422, wire
  3.69.0).
- An agent that holds another agent's question can pass it up to you with a note
  (`surface_alert`). The question shows who passed it up, and your answer goes
  straight to the agent that asked.
- Work assigned to you is followed, so its messages reach you. After the update
  this includes unfinished tasks you already had. Tasks you stopped watching stay
  muted (#533, #559).
- Recordings can become text. App settings › Transcription picks when (off, when
  the model can't take audio, or always) and which of your devices does it, for
  every chat and task in this browser. If that device can't be reached, the
  recording is kept and no other device is used (#673). The device can use a server
  with OpenAI's `/v1/audio/transcriptions`, or a program on the machine. After
  Stop the text joins the draft to edit and send (#556, wire 3.72.0).
- Build can download its own transcription engine, so recordings become text on
  your machine with no server or program to set up. Install, cancel or remove it
  in App settings › Transcription. It understands English only, and the
  download is over 140 MB (#557, wire 3.73.0).
- Attachments open in a preview: PDFs, text, code, Markdown and HTML. A text file
  over 1 MiB shows only its first part, and Download still gives the whole file
  (#582, #583).
- When an agent comments on a task, it is told who was notified, so it doesn't
  tell them again (#530).
- Install the Rift command line tool from a device's Work isolation settings
  (#179, wire 3.57.0).
- Experimental: talk to Build. A voice agent in the browser and desktop app
  answers questions about your work, moves around the app and acts through the
  same permissions and approvals as the screen. It is off until a machine runs a
  supported voice model and names it in `~/.build/voice.json`, and each user
  turns it on in App settings. Build ships no model, and the supported model's
  licence allows noncommercial use only. It often mishears, so leave actions
  that change something on Ask. The model needs an NVIDIA GPU with about 9 GB of
  free memory. See the [setup guide](docs/voice-agent.md) (#475, wire 3.71.0).
- `thread.user_messages` lists where the user's own messages are in a
  conversation, without their text. The app marks every one of them at the
  chat's right edge before loading the history around it, and pressing a mark
  loads and opens that message (#462, wire 3.70.0).
- Agents can publish files to a project's Assets page. Every version is kept
  apart from chats and workspaces, with its preview, source task and download.
  Request changes opens a task draft about that exact version (#410, wire
  3.68.0).
- Agents can add their own pages to a project, shown beside Tasks, Changes and
  Files. `buildctl pages skill` has the guide, a starter and a preview (#410,
  wire 3.68.0). A page can act in Build only after you press something on it.
- Agents can attach any regular, nonempty file to a chat message, a task or a
  task comment, up to 50 MB each: PDFs, archives, office documents, binaries and
  files without an extension. The file keeps its own name and bytes. Images and
  videos preview when their contents match (#380).
- Snooze a task or an agent until a time you pick, or until you end it. The
  bridge sends no push about it meanwhile, on any device, and does not send the
  missed ones later. Messages and unread counts are unchanged (#344, wire
  3.62.0).
- `conversation.complete` ends a chat by hand. The next message reopens it
  (#344, wire 3.62.0).
- The bridge keeps this machine's CPU, memory and drive readings for 31 days,
  and `device.metrics_history` answers them for 1 hour, 24 hours, 7 days or 30
  days. Drives are recorded only while someone is looking at the device (#276,
  wire 3.61.0).
- `project.activity` and `project.activity_commits` answer a project's commits
  over time. `project.measure_disk` measures what a project occupies, and
  `project.disk` answers the result (#277, wire 3.61.0).
- Reading `models.list` asks the installed CLIs again in the background once
  their last answer is a minute old, instead of ten. The read still answers at
  once from what is held, and a changed list arrives as `models.changed` (#220).
- Claude agents, headless and terminal, start with Claude Code's artifact tools
  turned on. Your Claude settings and managed policy still apply (#308).
- `models.list` says which models listen to recordings, `audio_input`. None do
  yet: a route is marked only once a recording was heard on it (#261, wire
  3.60.0).
- `device.metrics` reports this machine's CPU, memory and drive use, for the
  drives holding Build data and projects. Linux only; other platforms answer
  that it is unsupported (#241, wire 3.59.0).
- Choose **Harness default** for Compact at on a device, project, workspace or
  conversation, so the harness decides when to compact. New installations use
  it; existing numbers are kept (#205, wire 3.58.0).

### Changed

- A bridge that can't reach the Build server for over an hour closes every
  direct (WebRTC) connection, and opens no new one until the server answers
  again. The app then reconnects by itself. The bridge closes them at once when
  the server says the device no longer has access.
- A disabled account loses access everywhere its devices and sessions ask the
  server: heartbeats, the relay and sign-in. A bridge older than this release
  keeps a direct connection that is already open until it closes.

### Fixed

- An agent gets your answer to its question at once. Restarting the bridge no
  longer loses the wake-up for a notice it was about to deliver (#502).
- Updating the bridge no longer wakes project coordinators with notices about
  tasks that were already still. A task sends them again once something happens
  to it (#476).
- Uncommitted files whose names are not UTF-8 show their own diff and line
  counts. When several files display as the same name, Changes says so instead of
  showing one file's diff as another's: `git.diff` marks that file `ambiguous`
  (#184, wire 3.60.0).
- Submitting a review from its page works. The app relied on a way of sending
  that no bridge offers for comments, so submitting failed. It now sends the
  comments one at a time, and checks the task after a lost reply before it offers
  Retry or Edit.
- Reloading a device's settings waits for the device instead of saying it isn't
  connected.

### Rolling back

- No earlier release can use this release's data: 0.2.13 and 0.2.14 refuse to
  start, and 0.2.15 can crash as it starts. Restore the backup from before the
  update. The notes below are for development builds.
- A bridge older than wire 3.68.0 shows no pages or assets and leaves them on
  disk; they return after upgrading. A project deleted while the older bridge
  runs leaves its files behind in `project-library/`. This comes from inspecting
  the older code, not from running a rollback (#410).
- A bridge older than wire 3.62.0 ignores snoozes and alerts as before. When it
  saves a snoozed task or conversation it can drop the snooze, and a chat you
  ended by hand can show as open again. Set them again after upgrading. This
  comes from inspecting the older code, not from running a rollback (#344).
- A bridge older than wire 3.58.0 ignores Harness default and can compact at a
  number again: the nearest one set, or 200,000. If it saves its config or a
  conversation, it can drop the Harness default choices on projects, workspaces
  and conversations. Back up the bridge config file and conversation store
  first. After upgrading again, set any missing choices individually, using the
  backup as a reference; restoring it whole would undo later changes. This
  comes from inspecting the older code, not from running a rollback (#205).

## Desktop [0.1.5] - 2026-12-11

### Added

- Connect to verified personal and hosted bridge HTTPS endpoints from the
  desktop app, with REST calls, live SSE updates and native terminal WebSockets.
- Recover saved HTTPS settings through signed discovery and retain the hosted
  connection disclosure acknowledgement in desktop settings.
- Support copying terminal selections and pasting from the system clipboard.

## Desktop [0.1.4] - 2026-10-19

### Fixed

- Recover expired or revoked desktop sessions by refreshing credentials or
  prompting for sign-in, then return to the authenticated app window (#665).
- Sign-in links on signed-out error pages sign you into the desktop app;
  delayed refresh responses cannot overwrite a new sign-in.
- Sign out from the welcome screen or Settings clears saved credentials and
  the desktop session before quitting, just like Account → Sign Out.

### Changed

- On macOS, place native window buttons inline with the app header, keeping
  inbox controls clear of them while pinning and unpinning the inbox.

## Desktop [0.1.3] - 2026-10-13

### Fixed

- Stay signed in across launches with secure credential storage for 30 days
  since the last successful refresh; regular use extends that period (#615).
- Desktop connections authenticate correctly when obtaining WebRTC connection
  credentials (#616). This server-side fix is already live.

### Added

- Account → Sign Out clears saved credentials and the desktop session (#615).

## [0.2.15] - 2026-12-11

Wire 3.49.0.

### Added

- Place work under a parent task, move optional work to Later, and see
  sub-task and dependency progress on the board (wire 3.43.0–3.44.0).
- Run a one-time boot triage that moves eligible parentless backlog tasks
  filed by agents into Later. Work in progress, in review, or with open
  sub-tasks stays on the board (#1232).
- Attach Project secrets to task bodies and comments. Device users can stage,
  attach, inspect and revoke them from the task UI. Agents can stage values
  from stdin through their private runtime socket and attach them by reference
  over MCP (wire 3.45.0–3.46.0).
- Agent status distinguishes an open turn from background work
  (wire 3.47.0).
- Manage Project and Agent secret grants in Settings, including inventory,
  audit, revocation and atomic edits, over HTTP and WebRTC
  (wire 3.48.0–3.49.0).

### Security

- Limit Linux bridge core dumps while preserving the inherited core policy for
  ordinary child processes.
- Check vault format compatibility before self-update and rollback so a
  bridge cannot start against an incompatible edited vault.

### Fixed

- Let the WebRTC path resume when the hosted HTTPS supervisor stops.
- Unblock failed review openings and make provider sign-in failures actionable.

## [0.2.14] - 2026-11-25

Wire 3.42.0. This is a dev pre-release for the hosted tunnel pilot.

### Added

- Eligible Linux bridges can run the managed Cloudflare Tunnel connector for
  hosted HTTPS access. The release's signed checksum manifest includes the
  pinned `cloudflared` builds so the bridge can verify the connector before use.

## [0.2.13] - 2026-10-21

Wire 3.24.0.

### Security

This release removes a compromised certificate authority from the root
certificates bundled with the bridge, which secure its relay connection;
upgrade promptly. The bridge's other HTTPS requests trust your operating
system's certificate store, so apply your OS certificate updates too.

- Update the bridge's Rust CA bundles to remove a compromised root certificate
  (#753).

### Fixed

- Publish newly opened workspace reviews before notifying clients, and
  acknowledge review closes only after durable completion.
- Restore startup and message delivery for capture agents.
- Load the user's Claude MCP servers and connectors alongside Build's server.
- Keep slow MCP replies alive for a bounded five-minute wait without resending
  actions; Pi budgets each queued tool call from dispatch and timeouts advise
  checking the outcome before retrying.
- Retain Codex provider-recovery state across restarts, avoid retrying permanent
  failures, and deliver sanitized failure notices once to the requester and
  assigned task.
- Keep quiet-workspace reminders informational and limit reminders for locked
  workspaces to once a week.
- Preserve parked projects when their home folder is unavailable, and restore
  their coordinator and workers when it returns (#533).
- Fence source change subscriptions against replaced scopes and stale watcher
  passes, preserving separate cache keys for each source (#550).
- Close failed WebRTC peers after a replacement client session is established,
  while retaining peers that recover (#373).
- Accept repeated Linux ARP-table configuration records so safe LAN discovery
  is not disabled (#674).
- Source Git mutations and settings edits serialize with base sync off the app
  mutex. Queued syncs and mutations recheck source location after waiting;
  `project.sync_source` accepts captured `source_path` (`sources.syncBasePath`).
  Workspace cuts pin configured-base commits, include and disclose local base
  commits, and retain the fetched fast-forward cut path (#530).

- Claude headless agents show as working when the child resumes a turn itself
  after a result, including the elapsed clock and interrupt control (#553).
- Centre the collapsed inbox popover and hover-peek carets beneath the inbox
  toggle on phone and desktop layouts, including left safe-area insets. Keep
  the card attached by sharing the standing directory rail's inset policy (#482).
- Unread counters include only watched conversations and task news since the
  current watch began. Watch baselines survive restart; rewatching excludes
  earlier history. Cached SPA badges also suppress unwatched agents on older
  bridges (#474).

- Read marks publish the conversation owner's updated badge state. Chat read
  reports survive transient failures with bounded backoff and work when a
  cached unread count lags behind the transcript. Accepted reads are confirmed
  from the reported cursor, so reading earlier history unblocks the tail; older
  bridges get a conditional attention-only roster refresh that preserves detail
  fields and skips unchanged values (#473).

- Chat message ages update live and on return to the foreground without moving
  rows; refresh pauses while chat is hidden or Agents overview is open (#467).
- Recognize Claude's saved API key using its config precedence, and treat blank
  or non-string credentials as absent across harnesses (#434, #466).
- Detect installed or removed harness CLIs in model listings without restarting
  the bridge (#434).
- Keep Codex sessions alive through late items and compaction turns, queuing
  messages during compaction for their own turn (#421).
- Preserve the last applied model and effort, including defaults, when
  adopting a Codex-started turn (#421).
- Cap WebRTC GSO batches at the peer family's UDP payload limit, including
  IPv4-mapped peers, to prevent whole-batch drops (#375).
- Move LAN sweep interface and neighbour reads outside the WebRTC core lock,
  stopping probes when ownership changes or cached state expires (#376).
- Treat an overflowed LAN sweep address watch as a change until drained,
  so stale interface ownership cannot authorize probes (#376).
- Report IPv6 and oversized neighbour-table sweep skips accurately, and allow
  bounded scouting when neighbour GC thresholds are equal (#376).
- Refresh after mutations during a cache pass, so Git initialization and other
  changes appear without waiting for an unrelated refresh (#454).
- Stop superseded cache reads without blocking fresh diff reads; abandoned
  session waits cannot restart sync or clear a new sync's marker (#454, #460).
- Read newly created files before opening them, replacing earlier deleted-file
  contents without overwriting newer concurrent cache updates (#433).
- Keep cached PR status and sync observations current across delayed replies,
  cleared reviews and reconnects, preserving review drafts (#406).
- Bound and reuse commits-since-review history reads, and reject counts for a
  different displayed snapshot head (#427, #453).
- Wait briefly for overlapping explicit PR synchronization, and release capture
  and merge leases when their operations finish even if a child retains an
  inherited descriptor (#404).
- Preserve effective project Git hooks and their nested Git configuration during
  fenced PR merges; recover registered hook fence resources at startup after
  verifying ownership and process death, preserving live or uncertain launches
  (#423).
- Retain workspaces and build output while PR merge or saved publication is
  unsettled, preserve concurrent merge completion during task comments and read
  backfills, and classify legacy PR action refusals as client errors (#404, #423).
- Keep PR push bursts coalesced across polling, bound metadata registration,
  share linked-worktree metadata watches without watching private pins, and
  recover interrupted unpublished snapshot captures (#403).
- Recover interrupted initial PR receiving-ref writes and preserve review
  opening setup when another worktree holds the original branch (#402).
- Establish recoverable PR tracking refs before opening succeeds, so the first
  UI Push publishes to the review receiver even without origin (#402).
- Keep long task comments and loaded images in place when ages, references or
  review metadata refresh, and follow new comments when reading at the bottom
  (#410).

### Added

- Keep one pinned project coordinator and add source-writing project workers,
  including retry-safe task assignment without creating a workspace (#532, #533).
- Open terminal tabs against an explicit original project source, including
  plain folders; live shells hold that source's location until closed (#531).
- Load newest-only activity pages with exact whole-run digests, while retaining
  on-demand access to the full activity (#496).
- Add per-harness compaction thresholds at device, project and workspace scopes,
  with conversation overrides and inherited/configured settings kept separate
  from the policy applied when a session opens (wire 3.22.0, #655, #660).
- Attach agent-created files to chat replies and agent handoffs, preserving
  stored copies and ranged reads for larger recordings (wire 3.23.0, #696).
- Introduce the durable write journal, bounded status and confirmation
  subscriptions, and authenticated process epochs (wire 3.24.0, #739). No write
  methods are enabled for acknowledgement/confirmation yet.
- Waiting-on task orchestration (wire 3.21.0, #558/#562): atomic create and
  scoped dependency tools, bounded reverse reads, saved assignment/retry
  answers and quiet delivery notices. Blocked user assignments preserve
  explicit questions and become actionable when prerequisites resolve.


- Secure transport is maintained in this checkout (`transport/js`, Python
  reference/tests, and the existing Rust implementation). SPA/web locks, CI and
  app/QA images use the in-tree binding; developers no longer need a sibling
  clone. Build is the maintenance/audit and private vulnerability-reporting
  destination. The imported JS/Python BSL notice and original pinned repository
  history remain intact; no protocol, session, identity or root-license change
  accompanies this consolidation (#572, #575–#579).

- Project sources in Git and pushes (wire 3.21.0, #529): every Git verb
  project Changes uses addresses one original source by `project_id`,
  `source_id` and its captured `source_path` (`git.projectSources`), with
  per-source cache keys; a moved source is refused with `conflict` and a plain
  folder says it is not a Git repository. `changes.subscribe` takes a
  `project_source` scope (`changes.projectSources`) whose git, files and
  terminal items carry the source's identity, for plain folders too. Clients
  that do not ask hear nothing new.
- Harness inventory reports installation, CLI/session versions and saved sign-in
  status for Claude, Codex and Pi (`harnesses.list`, `harnesses.refresh`, #434).
- PR task pages show snapshots and opinions, with Merge, Close, Reopen and
  retryable publication results (#408).
- PR task pages offer Reclaim after merge and publication settle; locked
  workspaces must be unlocked first (#408).
- New file from the Files tree: `fs.createFile` creates one empty file in a
  workspace or project source, refusing names that already exist (#433).
- PR-style review tasks with dedicated branches, local push synchronization,
  explicit base retargeting and RPC/MCP lifecycle controls (#405).
- PR sync observations count the commits since the user's last reviewed
  snapshot, or flag a rewritten history, and the Changes header shows
  "N commits since your last review" (#427).
- Internal PR lifecycle and durable merge service: current-snapshot opinions,
  recoverable Closed reopening, guarded merge finalization, interrupted-operation
  recovery and explicit retry of saved publication results (#404).
- Bridge-owned PR ref synchronization without a connected client: terminal
  pushes publish debounced snapshots, with startup/poll recovery, separate
  target-tip observations, rewrite history and retained receiver pins (#403).

- Internal PR review opening service with recoverable dedicated branches,
  local receiving repositories, committed snapshots, and reviewer delivery
  retry (#402).
- Lock or unlock a workspace from the control beside its name. The persisted
  lock prevents workspace deletion, Done, reclaim, project deletion, and run
  cleanup by users or agents until the user unlocks it. Locked workspaces add
  an automatic reclaim hold that prevents build-output pruning. Agents can
  inspect the lock but have no MCP action to change it (#398).

### Changed

- Use an eight-hour gap to start new task and conversation activity streaks,
  including silent task edits (#628).
- Reserve agent task comments for decisions, questions, handoffs and evidenced
  results; routine progress remains in the board's column and assignee (#620).
- Serve supported task/history, snapshot and filesystem/Git observation reads
  independently of the app mutex, using committed snapshots and bounded workers;
  supported MCP reads also bypass mutation turns (#681).
- Page MCP task lists in batches of at most 20 with continuation cursors, and
  assemble compact project work lists without loading the full board (#738).
- Keep every project visible alphabetically on the Projects face, removing the
  project-level Recent fold and filled block backgrounds while preserving
  workspace Recent and unread counts (#480).
- Show every watched task that is neither Done nor closed in the inbox,
  including quiet rows. Mentions watch the task for
  the user, and each task row has an eye to unwatch it on desktop and phone
  (#475).
- Interleave every inbox row by oldest anchor, with no task, assignment or
  attention priority. Tasks without an anchor use creation time, and every
  row kind shares the inactive-for-a-day Recent rule, including inside project
  blocks (#481).
- End agent tracking when tasks reach Done or close, delivering the final notice;
  reopening and stale writes do not restore former trackers (#444).
- Task board, list and inbox rows show each PR's icon and lifecycle status
  from the cached review summary (#408).
- Workspace PR controls show snapshots, pending commits and exact Push
  destinations, preserving confirmation drafts across refreshes (#407).
- Project Files calls name the folder a source was opened at, and the bridge
  refuses a read, save, new folder, new file or upload once that source has moved
  (`fs.projectSourcePath`). A project source's file root resolves to its
  canonical path (#360).
- Open reviews from Changes or the workspace menu; review lifecycle and
  workspace retention are explicit (#407, #408).
- Task comment replies quote their parent's author and excerpt, jump to and
  briefly highlight the full comment on activation, and show reply counts (#411).
- Files directory actions use recognizable upload and new-folder icons, shown
  on hover or keyboard focus and revealed one row at a time by long press on
  touch devices (#396).
- Keep SPA controls, labels and navigation chrome unselectable, with shared
  pointer, keyboard and touch feedback while preserving selection in content,
  form fields and the terminal (#397).

## [0.2.12] - 2026-10-07

Wire 3.13.0.

### Added

- Upload binary files in chunks and create directories inside a workspace or
  configured project source. Uploads stage bytes until completion, refuse
  existing destinations unless replacement is requested, and can be aborted
  without publishing a partial file. Limits: 256 MiB per file, eight open
  uploads per client, 64 per bridge, aborted after 10 minutes idle (#391).
- Upload files or dropped folders into any Files directory, create folders
  inline, and follow transfers or retry recent uploads in a collapsible tray
  at the bottom right of the viewer (#392).

### Fixed

- Offer installed Pi in agent creation pickers, with its reasoning efforts and
  default model even when its model catalog and CLI version are absent (#394).
- Fill the whole grouped inbox project head on hover, matching row colors and
  edges while keeping its name, controls and status dot in place (#389).

## [0.2.11] - 2026-10-06

### Fixed

- Align grouped inbox project status dots with workspace and task row dots,
  keeping the shared right edge stable on hover and selection (#384).
- Inbox status dots and running counts include agents waiting on running
  Build or harness descendants, matching their running timers (#386).
- Inbox action and quiet-row facts overlays follow their row's current fill,
  removing the green block on hover inside an active project (#381).

### Test tooling

- Cover sweep retirement across recovery ICE credentials and the browser's
  TURN-to-direct upgrade after recovery. An isolated Chromium regression
  verifies fresh PRFLX discovery and encrypted pulls on the same connection
  through direct, recovery TURN and direct upgrade (#383).

## [0.2.10] - 2026-10-06

### Changed

- Inbox rows use one status dot on the right: grey while an agent runs, green
  for unread activity, and pulsing only while running. Folded project heads
  summarize watched activity; expanded heads reflect the project agent.
  Project heads offer Hide and New workspace directly (#380).

### Fixed

- Align the collapsed inbox toggle with the directory rail icons at desktop
  and phone widths, preserving the toolbar's existing clearance (#378).
- Fix macOS compilation of the vendored WebRTC host-probe fallback and check
  the macOS release configuration in CI (#379).

## [0.2.9] - 2026-10-06

Wire 3.12.0.

### Test tooling

- Add isolated passive-ARP discovery controls and packet/neighbour timelines
  for cold, cached and gateway-routed browser endpoints (#377).

### Fixed

- Relayed sessions now send bounded connectivity checks on late direct pairs
  while retaining the selected TURN path. Candidate diagnostics report actual
  per-host request and reply counts instead of inferring failed checks from
  candidate counts. Initial signaling remains available until late browser
  candidates have been delivered, without delaying application readiness.
  Recovery retains signaling through delivery too, and diagnostics distinguish
  absent browser host candidates from candidates lost during signaling.
  Path diagnostics prefer the current transport selection when browsers retain
  old nominated relay pairs after an upgrade.
- Unresolved browser mDNS host candidates can now open a direct LAN path
  through inbound UDP DROP rules. An early, paced, credential-free conntrack
  sweep uses the advertised host socket on its private on-link IPv4 subnet,
  capped at 1024 addresses, with candidate ports below 1024 rejected by the
  bridge and vendor. Temporary neighbor scouts discover live addresses
  separately, with shared pacing and neighbor-table pressure bounds; the ICE
  socket probes resolved neighbors and keeps send-buffer headroom for ordinary
  traffic. Matching IPv4 server-reflexive addresses gate all probes, and one
  process-wide discovery pass per interface per 60 seconds limits repeated LAN
  broadcasts across sessions and recovery generations. It learns endpoints only
  from authenticated STUN checks. Generation diagnostics report sweep counts and skip reasons without
  addresses; late cases use the existing single optional upgrade restart
  (`rtc.conntrackSweep`, #374).
- On Linux, an unresolved browser host candidate can use a newly learned,
  usable neighbor before the 250 ms scout grace ends. A bounded read-only
  snapshot poll looks for at most eight new addresses per ICE generation on
  the advertised socket's owning interface. The pre-answer baseline and bounded
  eight-address admission membership persist across a temporarily empty
  candidate-port set for the same credentials, within the original lifetime.
  On a busy LAN, other newly usable devices can fill the eight early slots;
  a later phone still has the ordinary post-grace real-port path before scouts,
  but can incur scout traffic and the existing restart. A successful real-port
  indication holds an unstarted scout pass until one second after the latest successful
  early indication so the authenticated ICE check can arrive;
  a matching validated host/peer-reflexive pair can avoid that pass. If no
  direct check arrives, the existing bounded scout fallback proceeds. Three
  aggregate diagnostic counts report early neighbors probed, scout holds and
  scout starts without addresses (`rtc.conntrackSweep`, #377).
- ICE failure preserves historical direct-check evidence, including successful
  peer-reflexive pairs matching tracked remote host endpoints. Session summaries count accepted
  ICE credential changes instead of reconnections (#374).
- LAN discovery uses QM queries from port 5353. A capability-gated client-held
  UUIDv4 bearer hint (122 random bits), stored per paired bridge and sent inside
  encrypted offers, keys a memory-only 64-entry LRU cache with one-hour expiry.
  The first hint binds the encrypted session through ICE restarts and peer
  recreation. This is not an
  authenticated client identity: a holder of another client's hint can cause
  one extra query to its already-validated LAN address or replace the entry
  through their own validated LAN resolution. The hint cannot supply an address
  or skip fresh reply validation; hints and cached addresses stay out of logs,
  pushes and diagnostics (#372).

## [0.2.8] - 2026-10-03

Wire 3.11.0.

### Changed

- Same-LAN browser mDNS candidates are resolved on every eligible LAN interface,
  with explicit multicast membership and egress, subnet-validated answers, shared
  reply handling and retries that leave TURN available. Container and tunnel
  interfaces are excluded; same-credential offers retain pending discovery, and
  only live lookups count toward the discovery limit. Relayed sessions keep
  checking for direct viability and may restart ICE once when a direct pair
  succeeds or mDNS host discovery completes. Optional restarts give direct
  candidates a head start
  while retaining fallback signaling. Sampling backs off and ends after a bounded
  observation window once the one upgrade attempt finishes; slow gathering can
  remain pending. The browser's TURN allocation remains allocated after direct
  nomination, while relayed traffic stops. Connection diagnostics now say why no
  direct pair was attempted and report remote candidate and resolution counts
  without peer addresses, coalesced by generation/reason with query details at
  debug level (`rtc.candidateDiagnostics`, wire 3.11.0, #369).

- Text inputs and textareas share token-based field styling in both themes,
  with the same standard or compact height, radius, border, background and
  focus ring as adjacent selects. Read-only fields retain muted text and a
  stable hover border. Task review bases, capture branches and workspace labels
  now match the rest of the forms; embedded composers and the source editor
  retain their sizing and native editing behaviour. Branch routing menus stay
  inside narrow screens, and short task rails keep their Close action fully
  in view (#368).

- Saving the conversation menu's Compact at threshold updates the open menu
  in place. Its menu, thumb, focus and active drag survive cache repaints
  without closing, reopening or replaying animations. Surface rows can appear
  or disappear while the menu stays open; removing the focused row moves focus
  to the nearest remaining row. Lifted menus remain inside their bounds as
  rows change, and removed sliders cannot commit a retired preview (#366).
- Every select shares Build's field styling, chevron and focus ring in both
  themes. Chromium's native picker uses the same panel, rows and selection
  marks as Build menus; other browsers retain a themed native popup. Compact
  diff sorting and narrow conversation reset fields stay within their rows.
  Pickers open below their field and flip above when needed, keep single-line
  options within the viewport, and fade long selected labels. Settings and sheet
  selects match neighbouring input backgrounds (#367).
- Setting the conversation menu's Compact at slider keeps the menu open and
  focus on the slider. Its explanation line is removed; the selected value,
  stop ticks and accessible name remain. A saved stop stays visible while its
  reply is pending and returns to the cached stop on refusal. Escape cancels
  a preview and closes the menu, and an outside click saves it and closes (#364).
- The conversation menu's Compact at setting is a slider with discrete stops
  for the existing limits, showing only the selected value and description.
  Touch release commits a stop; Left/Right preview it until Enter or blur,
  Escape cancels the preview, and Up/Down still walk the menu. The conversation
  setting and cache update behavior are preserved (#357).

### Added

- **Clear conversation** at the bottom of every agent conversation's menu
  confirms removal and opens the harness, model and effort chooser with the
  previous settings. `conversation.reset` stops the old session and removes
  its history and artifacts while retaining the agent's identity, workspace
  membership and task links. Thread generations prevent stale requests and
  cached pages from restoring cleared content, including MCP calls and task
  handoffs admitted before the clear. Established turns are stopped before
  history is replaced. Project agents receive their standing instructions
  again on the fresh start (#358, wire 3.11.0).
- The project rail has a Files section with the workspace's shared explorer:
  one collapsible root per project source, persistent open tabs, keyboard
  navigation, previews, selection and guarded file edits. Project Files links
  retain the source, path and line. `fs.projectSources` (wire 3.9.0) lets
  `fs.tree`, `fs.read` and `fs.write` resolve a configured project source
  with the same containment checks as workspace files (#359).
- Markdown checklists render as native checkboxes. Readers can tick or untick
  task body items with a click or Space; each change saves the marker through
  `tasks.update`, repaints from the cache and survives reopening. Comments and
  other markdown surfaces display disabled checkboxes (#347).
- Conditional task body writes: `tasks.update` accepts `expected_body_hash`
  (SHA-256 of the exact saved UTF-8 body), announced by
  `tasks.bodyPrecondition`. The hash requires `body`; sending it on a
  status/priority/label-only update refuses with `invalid_params`.
  A changed body refuses the whole update with
  `stale_body`. Checklist ticks use this precondition and reload on refusal,
  preserving body edits from other devices and agents (#347, wire 3.10.0).
- Task reviews save the committed head and resolved base of every Git directory
  in a workspace, retain them with private refs, and keep non-Git and unavailable
  directories visible. `tasks.review.snapshot`, `tasks.review.get`,
  `tasks.review.diff` and `tasks.review.complete` have matching agent tools.
  Reviews include the full saved tree and paged, read-only blob content, even
  for unchanged files. Completion records who finished the review and what
  they did, and moves the task to Done without closing it or finishing its
  workspace. Moving a task to Done also completes its open review, recording
  the mover and “Marked done”. Explicit completion also records the column move
  and runs its normal follow-on behavior. Diff file listings and patch buffers
  are bounded; truncated file listings are marked. Taking a snapshot from a new
  workspace replaces the old review history and releases its pins. RPC and MCP
  share one description limit. Snapshot updates use a version check; review tasks bypass the
  older automatic report/merged-workspace task transitions (#328).

### Fixed

- The web client keeps pre-3.11 conversation request shapes on older bridges,
  including image paste and attachment reads. Generation fields and new
  attachment selectors follow the greeting's `conversation.reset` capability,
  using its per-device cached value until hello answers on a reconnect. Cleared
  conversations retain required generation fields before hello, and revision
  reads keep their already-supported agent and conversation selectors (#363).
- The web client loads safely when device contexts are imported before the
  connection layer, including Inbox review captures. Shared app state lives
  outside the shell so device contexts, feed and cache sync cannot import
  their connection consumer; the security-stop export keeps its live binding
  without reading it during module initialization (#361).
- Installed CLI model probes keep their last usable catalog through failed
  or abandoned refreshes. Retries start at 15 seconds, double up to the
  ten-minute TTL, and reset after recovery. Background refresh keeps cached
  catalogs current. Direct installs and symlinks are re-asked when their PATH
  hit, target or modification time changes; underlying updates behind unchanged
  mise shims or wrappers rely on periodic refresh or session version hints.
  Failures include bounded stderr within the original deadline, abandoned
  probes release their claim, and older results cannot overwrite a fresh
  reading (#345).

## [0.2.7] - 2026-10-02

Wire 3.5.0.

### Added

- A moved task action carries its destination column as `task_action.to`
  (wire 3.5.0), so the agent's own conversation line can name it (#323).
- A development build the bridge service runs can be replaced by a release
  from Settings: Install shows a warning naming the release and the restart,
  then sends `bridge.install_update` with `replace_development_build` (wire
  3.5.0, `updates.replaceDevelopmentBuild`). It goes through the same
  verified download and helper, and rollback restores the development build
  and its marker as they were. A bridge started by hand, or a service running
  another executable, is still refused; the panel shows the install script
  command. A development build running from a cargo target directory is
  warned that the next `cargo build` overwrites the release. An install
  queued for when agents are done keeps the confirmation; one queued before
  the binary became a development build never runs (#322).

### Fixed

- `capture.reroute` with a destination other than a branch is refused before
  the capture's router is touched; it used to end the routing session first
  (#211).
- Conversation task notices use the new wording on one line, with an ellipsis
  when they run out of room. Actor and assignee names omit the workspace;
  hover text carries the full line and task title (#323).
- `build-bridge pair` retires a stored approval only on the word of the api
  that approved it. The identity file now records that api when a pairing
  through it completes; one paired before that counts as approved by
  `https://getbuild.ing`, whatever another api later says about it, so one
  paired with a self-hosted api needs `pair --retire` after a revoke. Urls
  name the same api when scheme, host (any case) and port (written or
  implied) agree.
  Another api's "not approved" leaves the identity untouched: `pair` names
  the api it asked and exits with status 3, and the installer then offers
  `pair --retire`, which takes that api's word. `pair` refuses any other
  argument (#320).
- Agent sessions and CLI probes the bridge starts no longer inherit
  `BRIDGE_IDENTITY_FILE` or identity keys from its environment, so a tool an
  agent runs under a temporary `HOME` cannot reach this machine's identity.
  A user's own terminal keeps them (#320).
- `install.sh` quotes the commands it prints to paste, and the line that puts
  the install directory on `PATH`, so any install path it accepts works
  pasted into sh, bash or zsh, including one with `$`, a backtick, a quote, a
  backslash or `!`. Run with `BRIDGE_API_URL`, it starts each command it
  prints with that variable, so a pasted `pair` or `install-service` asks
  the same api (#320).
- A device you just approved is usable in seconds rather than 30 s or more.
  The bridge sends its first heartbeat the moment the relay authenticates
  its socket, and again each time the socket comes back, a failed beat's
  retry included, instead of at the next 30 s tick. It dials the relay before
  starting its background services and redials about half a second after a
  socket ends (spread either way, doubling to 30 s). While showing a pairing
  code it asks for its approval every second for two minutes, then every
  2 s; an api answering 429 or 5xx is asked less often, after its
  `Retry-After` when it gives one, and an api out of reach (no connection, or
  a 404 while it is redeployed) is waited for up to two minutes instead of
  ending the pairing. A code the api says is gone (revoked, or no such
  device) ends the pairing after three such answers, saying to run
  `build-bridge pair` again. After an approve, the app reads the device list every
  second until it lists the device online, for up to 90 s (#321).
- A failed update check no longer sticks: the next successful check clears
  it, and it reads "Could not check for updates.", beside the available
  version when one was found. Only a failed install reads "The update
  failed." and lasts until an install succeeds. An error saved by an older
  bridge with no sign an install ran is read as a check's, so the stuck 404
  goes with the next check; a development build drops it at startup (#322).
- A disabled Install button in the update panel no longer looks pressable
  (#322).

### Changed

- Add a device's pairing-link warning reads as a warning, in amber, not as an
  error (#320).
- A development build no longer checks for releases on its own, at startup
  or daily; it checks when asked. Nothing marks it as having an update, and
  it forgets an earlier run's check at startup, so it sends no
  `update_available` an older app would badge (#322).

## [0.2.6] - 2026-10-01

### Changed

- `build-bridge pair` prints a short block that fits 80 columns: the pairing
  code, the fingerprint's first 32 hex digits (128 bits), and one
  `approve at:` link to `/app/#/pair/<code>`. The link opens Add a device
  with this device looked up, after sign-in if needed. The sheet says a link
  opened it and warns that approving gives the machine access to your
  account; approving is still your press. The approve screen shows the same
  32 digits, with the full fingerprint beneath (#319).
- When `pair` sets aside a revoked or unknown pairing, it now says so in two
  lines naming `~/.build`. The README says how to put the old identity back
  (#319).
- `install.sh` drops its "If a pairing code appears" hint. Both installers
  break their lines between words to fit 80 columns, and give commands to
  paste lines of their own (#319).

## [0.2.5] - 2026-10-01

### Changed

- `install.sh` and `install-desktop.sh` print one plain line per step, say
  nothing when cosign is absent (the checksum is still verified), and end
  every error on what to do next; colour only on a terminal without
  `NO_COLOR` (#318).

### Fixed

- The release workflow stages its assets outside the checkout and publishes
  through a draft, so a failed upload leaves no public release (#305).
- Release notes carry this file's entry for the tagged version (#303).
- `build-bridge pair` on a machine whose stored pairing was revoked or is
  unknown to the api no longer dead-ends on "not approved yet": it sets the old
  identity aside, says which api answered and how to undo it, and pairs a new
  device with a fresh code. `install-service` gives the same reason,
  `uninstall-service` says it keeps the identity, and the status check times
  out instead of hanging (#317).

## [0.2.4] - 2026-09-30

Wire 3.4.0.

### Added

- `project.update_source` edits a project source's label, base branch, remote
  and folder (wire 3.2.0, #228).
- Each source's base branch is kept in step with its remote, fast-forward only,
  by a bridge service that never loses or strands work (wire 3.3.0, #267).
- `workspace.measure_sizes` queues a niced size walk per workspace (wire 3.4.0,
  #273).
- A repository with no commits opens as a Git project, and a project agent can
  be spawned and delivered to in a project with no Git (#297).
- Every agent is taught the Build reference shapes (`#42`, `@agent:…`,
  `[[workspace:path]]`) where it writes (#229).

### Changed

- A source's remote is read from its checkout's `origin`, not a stored copy
  (#228).
- A workspace is cut from the fetched commit when its base is checked out
  behind (#271).
- Agents involve the user only when a task needs them, and talk to them on the
  tasks they are on (#232).
- Timer-driven loops start only once the app mutex is held and observed (#243).
- `fs.list` names a missing folder `not_found` (#242).
- Clone URLs point at `ZechCodes/Build`.

### Fixed

- Type changes and untracked files in a replaced directory are judged at a
  cut (#271).
- A size walk landing mid-sweep keeps its newer size (#273).
- The workspace checkouts a remote change could not reach are named (#228).
- A negotiated data channel opens on its first message, not only on the SCTP
  handshake event, so a peer's first message in the same read burst is not
  dropped; the vendored `rtc` carries the patch (#298).
- Closing a workspace settings sheet settles once its last draft is stored, so
  no draft write lands after the sheet is gone (#299).

### Security

- Remotes that git would read as an option or helper are refused, and `--` is
  passed to `clone` and `remote`.
- A remote whose ssh user, host or port starts with a dash, or is
  percent-encoded, is refused (#228).
- Bridge test fixtures read none of the machine's git config, so a global
  `commit.gpgsign` neither signs them with a real key nor prompts (#242).

## [0.2.3] - 2026-09-29

Wire 3.1.0.

### Added

- Issues are renamed to tasks. Store schema 10 migrates a v9 store on first
  open, after a copy of the database; old `issue-` ids resolve at every tool and
  verb (wire 2.0.0, #190).
- The model catalog offers only models the installed CLI can run, refuses
  unrunnable models at spawn, and announces `models.changed` (wire 2.2.0, #203).
  Claude Sonnet 5.5 joins the Claude catalog (#202).
- An agent names the agent whose Build MCP call created it (`agents.createdBy`,
  wire 3.1.0, #216).
- Push content is sealed to each browser's notification key and padded to
  1024 bytes (#200). Pushes go out when an agent dies mid-turn or files
  something that asks the user, and exactly for what adds to the unread
  counter (#191).
- Watched tasks report their `unread_count` in lists and reads (wire 1.29.0,
  #104). A conversation's feed row carries its own session (wire 1.28.0,
  #103).
- Body reads answer a byte range, a page of whole lines at a time (wire 1.26.0,
  #95). `issues.list` pages with a limit and an opaque cursor (wire 1.25.0,
  #85).
- Workspace reclaim: settings hold the idle threshold and the prune switch, and
  reclaim reports what became of each branch (#167, #135).
- A task an agent files can ask the user.

### Changed

- The project agent starts in its project's base and resumes only where a
  session was had (#187).
- Liveness under load: no tokio worker waits on the app mutex, agents' tool
  calls take turns at it, and the flusher and terminal paint run on a push
  runtime (#131). The heartbeat backs off with jitter and honours
  `Retry-After`; the daemon's stderr log rotates past 8 MiB.
- Agent scopes are ordered before the bridge so a stop records who was working
  (#213).
- A child silent past the startup deadline is a refused start.
- Git measurement is bounded, killable, and marked unmeasured on overrun
  (#135).

### Removed

- Dead wire verbs, the legacy `board.changed` and `entity.changed` pushes, the
  dead MCP read actions and the old task scheduler (wire 3.0.0, #207).

### Fixed

- The DTLS ClientHello is sent when ICE selects the pair, and the webrtc
  driver drains what a wake produced before it waits; `webrtc`, `rtc` and
  `rtc-turn` 0.20.4 are vendored with those fixes (#179, #166).
- Linked tasks stay open on an unmerged finish; a branch row prefers the live
  run.
- Done refuses a run in a linked worktree or an adopted checkout (#172).

[0.2.8]: https://github.com/ZechCodes/build-releases/releases/tag/bridge-v0.2.8
[0.2.7]: https://github.com/ZechCodes/build-releases/releases/tag/bridge-v0.2.7
[0.2.6]: https://github.com/ZechCodes/build-releases/releases/tag/bridge-v0.2.6
[0.2.5]: https://github.com/ZechCodes/build-releases/releases/tag/bridge-v0.2.5
[0.2.4]: https://github.com/ZechCodes/build-releases/releases/tag/bridge-v0.2.4
[0.2.3]: https://github.com/ZechCodes/build-releases/releases/tag/bridge-v0.2.3
