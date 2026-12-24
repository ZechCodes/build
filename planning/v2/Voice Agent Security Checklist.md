# Voice agent security checklist

For #1886 and the [voice agent plan](<Voice Agent Plan.md>). Recorded attachments keep their
[own checklist](<Voice Messages Security Checklist.md>). Terminal admission is a
[precedent](<Terminal WebSocket Security Checklist.md>), with separate evidence.

**Unscored.** Award ten points per demonstrated control on the release candidate. Require 100/100
before wider activation. Record an unsupported path's refusal only for that path.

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
| 5 | **Microphone** · V1/V2/V5 | Race recorder and voice, denial and permission after Stop. Observe synthetic marked PCM at socket and adapter. After gate closure no new mic samples enter either handoff. After it reopens, none heard while it was closed do. Account for packets already sent. Only adapter zeros advance gated input. Exercise every PTT ending, open mic across desktop blur, phone background Stop and native IPC cancellation. |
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

## Results so far

Recorded on 24 December 2026 for V6 (#1895), which holds the runs and timings. **Still unscored, and
not 100/100**, so voice stays in the dev channel. Browser runs used desktop Chromium. Each commit is
the one the result was seen on. "Carried over" means an earlier task's result that V6 did not rerun.

| # | State | Still to show | Commit |
| --- | --- | --- | --- |
| 1 | **Closed** by Zech's decision of 2026-12-24 (#1935/c/tc-01MAMQ2R29854V5X4YYSAQAYAS): programs under the bridge's own account are trusted. A [private socket](#private-socket-1935) keeps out other accounts. Both opt-ins, unsafe files and a model that is still starting are covered. | Not tested, and not part of that decision: dev and production sharing one model, and the private socket with the real model. | `2ecf787b6`: model starting. `0bc81ecff`: both opt-ins and unsafe files. `8bf987ed4`: private socket, with a stand-in server. |
| 2 | Partly shown. Works over direct WebRTC in the app, and over TURN in bridge tests only. Wrong, replayed and replaced sessions are refused. | The app itself through a real TURN server. | `00595a795`: direct, one run with the real model. `0bc81ecff`: TURN and refusals. |
| 3 | Partly shown. Tickets, scopes, certificates and frame checks are covered on local TLS. | A real session through the hosted tunnel. | `0bc81ecff`: tickets, scopes and frames. `2ecf787b6`: certificates. |
| 4 | Partly shown. Over HTTPS in the desktop app, voice survives token refresh and ends on sign-out, device revocation and account suspension. **Over WebRTC, disabling an account does not end voice,** and revoking a device ends it only through the page's own 15-second check. | Both endings over WebRTC, enforced by the bridge. #1929 closes this gap but has not landed yet. | `85bc57220` (#1916): the desktop runs, carried over. The WebRTC gap comes from reading the code (#1926). |
| 5 | Partly shown, in Chromium with test microphones. Nothing heard while the microphone is off is sent, then or after unmute, push to talk or a restart (#1937), if the microphone delivers its sound within about 25 ms. A slower one, as Bluetooth microphones often are, can still send the end of a mute. Nothing leaves after Stop. Before #1937, up to 37 ms from the end of a mute was sent after it. The earlier result of no audio frames while muted covered only the mute itself. | A real microphone and a real phone. | `7febf0232`: nothing from a mute. `9719c84e6`: the 25 ms limit. |
| 6 | Partly shown, for Hold, stale audio and interruption. | Echo in a room. | `95650e4a7`: Hold and stale audio. `00595a795`: interruption. |
| 7 | Partly shown. The cycle test passes on HTTPS and WebRTC, within every proposed limit. So do 250 mutes and unmutes in one session, on HTTPS. | Terminal echo and sync timings beside live voice. | `7febf0232`: HTTPS and the 250 mutes. `0bc81ecff`: WebRTC, not rerun since #1937 changed how the microphone reopens. |
| 8 | Shown for Always, Ask and Never, in unit tests. | None known. | `9719c84e6` |
| 9 | Partly shown. A task asked for as voice drops is filed once, also after a reload. | Two tabs racing, and a crash either side of the write, through voice itself. | `2ecf787b6`: the drop and reload. `9719c84e6`: the bridge's own race and restart tests. |
| 10 | Partly shown. The sentinel search is clean in browser storage, console and network records and in the bridge's logs. | The real model's logs, and hosted issuer, tunnel, relay, desktop and crash logs, are **unverified**. | `2ecf787b6` |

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
