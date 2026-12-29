# Voice agent security checklist

For #1886 and the [voice agent plan](<Voice Agent Plan.md>). Recorded attachments keep their
[own checklist](<Voice Messages Security Checklist.md>). Terminal admission is a
[precedent](<Terminal WebSocket Security Checklist.md>), with separate evidence.

**Unscored.** Award ten points per demonstrated control on the release candidate. The plan requires
100/100 before wider activation. On 2026-12-24 Zech agreed to ship voice in the 2026-12-26 production
release, as experimental and off by default, with the security checklist unfinished (#1960). The
[gaps below](#still-to-show) are still open. Record an unsupported path's
refusal only for that path.

The inference operator can hear speech and read shared context. On hosted HTTPS, Cloudflare can read
the audio, text and ticket. A local agent can take the model slot or impersonate a stopped runtime,
which is an [accepted limit](#private-socket-1935).
The SPA controls sharing, tools and the mic. Each target bridge authorizes its own operations.

| # | Control and owner | Required evidence |
| --- | --- | --- |
| 1 | **Opt-in and runtime isolation** · V1/V2/V3 | With either opt-in absent or greeting unsupported, no permission prompt, ticket, worklet or provider dial. Reject unsafe files, URLs, proxies and redirects. Verify the real process, listener and readiness before the proof. Programs under the bridge's own account are trusted, and settings must say what they can do. With a private socket, show that other accounts are kept out. Test dev and production sharing one runtime, upstream 503 and release of only the requesting slot. |
| 2 | **WebRTC** · V5 | Direct and TURN work on the exact verified peer and Opening. Reject stale challenge, replaced peer, wrong channel, replay or raw relay data. Closing voice preserves app and terminal. |
| 3 | **Voice WSS** · V1/V5 | Check the Cloudflare notice before Start and the production worklet under real CSP. Test hosted and personal TLS. Reject bad Host, Origin, identity, generation, scopes, certificate, expired or terminal ticket. Race redemptions. Busy leaves the ticket unspent. Inspect bounded sequenced frames at socket and adapter. No credentials in URLs or selected protocol, no carrier fallback. |
| 4 | **Lifetime** · V1/V2/V5 | Rotate the verified token mid-audio with identical identity and both scopes. Assert uninterrupted audio on the same model session and unchanged terminal renewal behavior. On desktop, repeat across two refreshes of the account token, then end the sign-in by sign-out, device revocation and account suspension. End voice on lost write scope, family or epoch change. Race expiry, DELETE, logout, shutdown, renderer loss and stale takeover against pending writes. Verify no late effects or leaked permits. Refuse subframes and stale native handles. |
| 5 | **Microphone** · V1/V2/V5 | Race recorder and voice, denial and permission after Stop. Observe synthetic marked PCM at socket and adapter. After gate closure no new mic samples enter either handoff. After it reopens, none heard while it was closed do. Account for packets already sent. EdgeInstant advances its timer with adapter zeros. The Build v1 adapter sends no muted audio. Exercise every PTT ending, open mic across desktop blur, phone background Stop and native IPC cancellation. |
| 6 | **Playback and Hold** · V2/V4 | Verify the plan's 160 ms example under resampling, underrun and delay. Lost clock never advances the prefix. Hold mid-reply cuts sound and refuses tool calls while input follows mic policy. Release plays no stale audio. Check muted and held announcements, interruption and echo. |
| 7 | **Resource limits** · V1/V2/V5/V6 | Reject oversize fragments, sequence gaps and floods. Stall both writers. Cap application voice buffers at 2 MiB per session per endpoint including copies. Exercise audio with app mutex held. Verify terminal echo and sync against the plan's thresholds. Run the cycle test below. |
| 8 | **Permissions** · V3 (#1890) | Test every action against Always, Ask and Never, including missing settings, pending previews and changes in another tab. Always skips voice confirmation. Ask needs a tap. Never hides and refuses. Verify two same-name targets cause a choice. Reject wrong scope, stale review, unauthorized approval and model changes to policy. With every permission on Always, a device, environment or project named like a command causes no message or other change (#1941). A message for "this agent" is not sent if the open chat changed after the user began speaking. |
| 9 | **Durable actions** · V3 | Race duplicate IDs in two tabs and crash before and after commit. Assert one task, initial event and receipt. Reject mismatched intent and changed store. Resolve lost responses without a new ID. Verify thread delivery after Stop, intact composer drafts and no resubmission of uncertain comments. |
| 10 | **Data minimization** · V1–V6 | Run the sentinel search below. Stop must release tracks, worklets, timers, socket, slot and volatile data without touching coding agents or accepted writes. Verify refresh cannot replay media, quiet filters work and only authorized context leaves the client. Device, environment and project names go into the model's instructions because it cannot find anything without them (#1941): show that none are sent unless Look things up is Always, that none come from a device voice may not use, and that no other content joins them. |

**Cycle test.** Warm ten times against a fixed synthetic provider. Record settled baseline after
30 seconds idle. Repeat 100 start/stream/stop cycles under the same load and settle again. Require
zero live voice allocations, at most 2 MiB retained heap growth and at most 16 MiB RSS growth per
isolated bridge or browser process. Record provider memory separately. These are proposed limits.

**Sentinel search.** Use unique synthetic speech, transcript, ticket and context markers. Search
browser console, local/session storage, IndexedDB, service worker caches, app RPC/SSE and broadcasts,
bridge `bridge.log` and `bridge.err.log`, adapter and runtime stdout/stderr, hosted issuer, tunnel
connector and relay logs, desktop main/renderer diagnostics, available crash reports and Git. Require
no markers outside the intended media path and deliberately saved task/message content in normal
stores. Mark inaccessible logs unverified. Never attach credentials, payloads or personal speech.

**Record** commit, flags, runtime revision, carrier, client, commands, results and redacted timings.
Include both human checks and the release scans. Keep failing combinations off. Stop affected
sessions, preserve accepted actions and repeat failed tests after fixes.

## Registered voice services

- When both binding retirement writes fail, the running bridge withholds the affected
  registration and retries persistence. After a restart with the exact previously approved
  registration back in place, the last saved settings may return. A changed ID, adapter or
  endpoint gets its own binding and choices. Pending previews, queued calls and captured request
  evidence expire with the session, including when the same binding is available again.
- For Build v1, verify the exact feature and tool echo before capture or context. Exercise the
  same shared trace over HTTPS and the sealed peer connection, plus a speech-only service.
  Only the current app policy can disclose context or cause effects. Include withdrawn calls,
  Hold, expired calls, overflow after a newer turn has begun, and failed or uncertain writes.
- Use 40 ms blocks. With clean input, check a 160 ms “yes”, continuous background sound and
  replies starting 1.4 and 1.6 seconds after speech. Always acts once, Ask waits for the
  exact on-screen approval and Never refuses. Speech cannot approve a pending preview.
- Drop one block early in a four-second request. Verify no change and a `part_not_heard`
  result explaining the loss. The next independent clean request works without a quiet
  interval. Check loss outside the request and temporary queueing that still delivers
  every block in time. Both leave the request eligible.
- Exercise a silent second press and new speech on an open mic while an earlier reply
  still owns its request. Its original and continuation calls share the same action
  record for filed and uncertain outcomes. A new request gets its own record. Check
  the first request after a dropped announcement and verify that an announcement alone
  cannot cause a change.
- Check that a call with arguments outside the offered schema gets one `invalid_arguments`
  result with a corrective hint and no effect. A corrected call with a new ID works in that
  session. Broken framing, unknown turns and reused call IDs end the session. Recheck pending
  previews on policy edits, service changes and Stop.

- Select a service from the cached list with its computer offline. A failed refresh retains the last
  successful observation. An empty list, a replacement binding or an incompatible adapter must
  leave the affected selection unavailable for Start. Selecting or enabling a service must make
  zero microphone requests.
- Test a binding substitution on the browser ticket, desktop IPC and sealed peer proof. The bridge
  must refuse it before sending audio or context to the service. Check that old clients can still
  start the legacy offer on their own Opening and that an unknown conflict is shown as a generic
  Start failure.
- Migrate a saved policy only to the matching legacy service. Verify that duplicate names, a
  replaced binding and another account inherit none of its grants. Copying permissions walks every
  current row using a safe choice for missing rows. A stale settings tab must not change the new
  selection's permissions or enable it. Verify that a running service cannot use grants from a
  newly selected service.
- Use a stand-in service to exercise the automatic end when a selection changes. Keep the
  slow-microphone warning until #1939 passes and record real-device checks separately.

## Local speech-only service v1 (#2082)

| Control | Verification |
| --- | --- |
| Adapter substitution | Observe both adapters at one address, both orders of switch-back, a restart and a downgrade. Have the older bridge add and remove an EdgeInstant association so the rows return to their previous values. Interrupt v1 retirement after that downgrade and during a current-bridge adapter switch, endpoint change or confirmed removal. Restart and require retired v1 bindings to stay unusable and unrelated EdgeInstant bindings to remain readable. Check old and current apps sharing the cache at the same registry revision. |
| Setup and authority | Withhold and corrupt the exact setup echo. Require zero input, starting map and app-ready frames before validation. Offer every optional feature and confirm the bridge selects none. Refuse wrong protocol, closed scopes, stale generations, redirects and failed socket ownership checks with fixed codes. |
| Mute and loss | At the service socket, mark speech before, during and after mute. Confirm a close flushes the delivered speech once, closed input sends zero samples, and gaps advance no delivered offsets. Reject delayed capture from an earlier gate. |
| Rendered playback | Cut an in-flight or completed reply and cap the receipt at the first gap on either leg. Cut turn 1 while a ramp from turn 2 is rendering and delay the worklet report. Require turn 2 to match the uninterrupted render and a repeated stop to produce one receipt. Hold clears playback and keeps microphone policy in effect. |
| Limits and isolation | Exercise bounded readiness, fragmented frames, malformed JSON, floods, queue trimming and blocked writers. Race late media and controls across turn retirement and a new socket. Use synthetic input and isolated app and bridge state for qualification. |

## Results so far

First recorded on 24 December 2026 for V6 (#1895), which holds the runs and timings, and brought up to
date that evening for the release (#1961). **Still unscored, and not 100/100.** Browser runs used desktop Chromium.

"Seen on" is the commit a result was seen on. "Built since" lists later work, which has
its own tests. The older results were **not repeated on it** unless the row says so. "Carried over"
means an earlier task's result that V6 did not rerun.

| # | State | Seen on | Built since |
| --- | --- | --- | --- |
| 1 | **Isolation closed** by Zech's decision of 2026-12-24 (#1935/c/tc-01MAMQ2R29854V5X4YYSAQAYAS): programs under the bridge's own account are trusted. A [private socket](#private-socket-1935) keeps out other accounts. Both opt-ins, unsafe files and a model that is still starting are covered. | `2ecf787b6`: model starting. `0bc81ecff`: both opt-ins and unsafe files, on dev. `8bf987ed4`: private socket, with a stand-in server. | `84cb94fbd`: the decision, in words only. `a01faf36b` (#1962): voice allowed in production builds, still behind both opt-ins. App tests show a production build with voice off opens nothing and asks for no microphone. Bridge tests show a production bridge reads `voice.json` under the same checks as dev, and logs nothing when there isn't one. |
| 2 | Partly shown. Works over direct WebRTC in the app, and over TURN in bridge tests only. Wrong, replayed and replaced sessions are refused. | `00595a795`: direct, one run with the real model. `0bc81ecff`: TURN and refusals. | `814a2df0c` (#1943): a failed first direct attempt gets its second try, which had been lost. Its browser check on a local network has not been run. |
| 3 | Partly shown. Tickets, scopes, certificates and frame checks are covered on local TLS. | `0bc81ecff`: tickets, scopes and frames. `2ecf787b6`: certificates. | Nothing that adds evidence. |
| 4 | Partly shown. Over HTTPS in the desktop app, voice survives token refresh and ends on sign-out, device revocation and account suspension. Over WebRTC, disabling the account, removing its membership or revoking the bridge's device now makes the bridge end the connection, and voice with it. This is shown in automated tests, not with live voice. | `85bc57220` (#1916): the desktop runs, carried over. | `64f461903` (#1929): the server refuses a disabled account. `c9cba6642` (#1929): the bridge ends its WebRTC connections on that refusal, or after an hour without an accepted heartbeat. |
| 5 | Partly shown, in Chromium with test microphones. Nothing heard while the microphone is off is sent, then or after unmute, push to talk or a restart (#1937), if the microphone delivers its sound within about 25 ms. A slower one, as Bluetooth microphones often are, can still send the end of a mute. Nothing leaves after Stop. Before #1937, up to 37 ms from the end of a mute was sent after it. The earlier result of no audio frames while muted covered only the mute itself. | `7febf0232`: nothing from a mute. `9719c84e6`: the 25 ms limit. | `a69225a4e` (#1941): changes how a push-to-talk press counts as speech, not what is sent. #1939: the first 0.4 s after the microphone opens is discarded, or the longest delay the browser has reported so far plus 0.1 s, up to 2 s. That wait is fixed as the microphone opens. If the system holds the microphone then, as for a phone call, the wait starts when it comes back. Chromium tests with test microphones that are 25, 100, 200 and 300 ms late, and 600 ms late when reported, find nothing from a mute in what the bridge gets. They cover mute, unmute, push to talk, a restart, another microphone, a microphone that the system holds and Stop. |
| 6 | Partly shown, for Hold, stale audio and interruption. | `95650e4a7`: Hold and stale audio. `00595a795`: interruption. | Nothing that adds evidence. |
| 7 | Partly shown. The cycle test passes on HTTPS and WebRTC, within every proposed limit. So do 250 mutes and unmutes in one session, on HTTPS. | `7febf0232`: HTTPS and the 250 mutes. `0bc81ecff`: WebRTC, before #1937 changed how the microphone reopens. | Nothing that adds evidence. |
| 8 | Partly shown. Always, Ask and Never are covered in unit tests, and so are "this agent" and "this project" when the page changes mid-request. A name written like a command is passed to the model as data, but whether the real model ever obeys one has not been shown. | `9719c84e6`: Always, Ask and Never. | `fc8c250a2` (#1934): a notice when speaking cancels a confirmation. `a3b66bd58` and `a69225a4e` (#1941): "this agent" and "this project". `b2fae5832` and `165a83b75` (#1945): messages to agents work, and are reported as what happened. `4d64e08b0` and `2f5214d44` (#1950): only a request the user has heard can be answered. |
| 9 | Partly shown. A task asked for as voice drops is filed once, also after a reload. | `2ecf787b6`: the drop and reload. `9719c84e6`: the bridge's own race and restart tests. | `165a83b75` (#1945): a refused message is reported as not sent. `88f4a457c` (#1950): reading and answering tasks works over HTTPS. `57818f693` and `677775978` (#1949): a review is sent without repeating a comment whose outcome is unknown. |
| 10 | Partly shown. The sentinel search is clean in browser storage, console and network records and in the bridge's logs. One live EdgeIn service's log, about 16 hours old and covering Zech's own sessions, held no speech, transcripts, tool calls or names, and no sound or transcript files had been written in its folder. That was checked by reading, not with a planted marker. | `2ecf787b6`, before the starting map. The model's log on one machine was read on 2026-12-24 at 19:25 UTC (#1961/c/tc-01MAMR78MR9EKADY4RNJ0ABCYF). | `062c1d43e` and `e66238ff4` (#1941): device, environment and project names go to the model as a session starts, only while Look things up is Always. `a3b66bd58` (#1941): refusals stop listing device names on Ask or Never. Unit tests cover both. |

### Still to show

Nobody has shown any of these.

- **1.** Dev and production bridges sharing one model. The private socket with the real model, and after
  a reboot. A production bridge with the real model.
- **2.** The app itself through a real TURN server.
- **3.** A real session through the hosted tunnel.
- **4.** Any of the WebRTC endings with a live voice session. From reading the code, the bridge isn't
  told when only one browser's or desktop app's sign-in ends. Over WebRTC that still depends on the page.
- **5.** A real microphone and a real phone. With #1939, two kinds of microphone **can still send the last
  moment of a mute**. One is more than about 0.3 s late and the browser hasn't reported its delay by the
  time it opens, as on the first press of push to talk or just after switching microphones. Safari and
  Firefox never report it. The other has a reported delay close to or beyond the 2 s limit: test
  microphones sent a little from 1.99 s on. How late Bluetooth microphones are has not been measured. The wait starts again after a phone call because sound from
  before the call might arrive when it ends. That has not been seen on real hardware.
- **6.** Echo in a room.
- **7.** Terminal echo and sync timings beside live voice. The WebRTC cycle test since #1937.
- **8.** That the real model does nothing when a device, environment or project is named like a command.
  Three known gaps when it reads requests aloud (#1956): it doesn't mention attachments or secrets, it
  can say no reply was sent when none was tried, and a sound as short as 80 ms counts as the user
  having answered. On Always, only the model then decides whether a reply is sent.
- **9.** Two tabs racing, and a crash either side of the write, through voice itself.
- **10.** The sentinel search since the starting map was added, and a planted marker in the real model's
  log. Hosted issuer, tunnel, relay, desktop and crash logs are **unverified**.
- **Everywhere.** Safari, iPhone and every browser other than desktop Chromium. How often the real model
  does the right thing: the evaluation suite (#1944) hasn't scored this version yet.

### Private socket (#1935)

Programs under the bridge's own account are trusted. Zech accepted this on 2026-12-24
(#1935/c/tc-01MAMQ2R29854V5X4YYSAQAYAS): someone who controls that account already has far more
than the voice model. App settings warn that such a program can use or block the model, or pose as it
and hear the user. This closes the isolation part of control 1.

Other accounts are kept out only when the private socket is used. `voice.json` can name a Unix
`socket` instead of a `port`. Before each readiness check and each session the bridge requires the
socket and its folder to belong to its own account, be closed to every other and not be links, then
checks which account is listening.

| Who | With a port | With a private socket |
| --- | --- | --- |
| Another account on the machine | Can use, block or pose as the model. | Refused. |
| A website open in a browser there | Blocked by the model's Origin check, but not after DNS rebinding. | Cannot reach it. |
| A program under the bridge's account that has only network access | Can use, block or pose as the model. | Cannot reach it. |
| Any other program under the bridge's account, including coding agents | Can use, block or pose as the model. | **Still can.** |
| An administrator | Can. | **Still can.** |

The first three rows also depend on the service's private network. systemd can skip that without
failing, so the [guide's service](../../docs/voice-agent.md#keep-other-accounts-out) won't start the
model without one. It was tried with a stand-in server, **not the real model**.
Checking it with the real model must include a reboot, which is **untested**: the service can't set up
the NVIDIA devices itself, so the model may not find the GPU.
