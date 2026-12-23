# Voice agent security checklist

For #1886 and the [voice agent plan](<Voice Agent Plan.md>) at `da20b313`. Covers live duplex speech,
provider configuration and cross-device tools. The
[voice message checklist](<Voice Messages Security Checklist.md>) still covers recorded attachments. The
[terminal WebSocket checklist](<Terminal WebSocket Security Checklist.md>) documents a precedent for
HTTPS admission. Its results do not qualify a voice socket.

**Design coverage 100/100** — ten controls with a defined enforcement point, owner and rejection test,
ten points each. **Implementation qualification pending.** This change adds documents only. No runtime
points awarded. For each enabled configuration require all ten controls demonstrated on the release
candidate, 10/10 each, 100/100 total. Leave the experiment off if evidence is missing. Record an
unsupported path's refusal as evidence for that path only.

## Boundaries

The authenticated SPA handles microphone data and private work from potentially different machines. The
inference host and its local operator can hear submitted speech and see shared context. The model, all
provider responses, third-party work content and people within earshot have no Build authority. Only the
paired user can confirm actions. Assume a relay can observe traffic timing, a hosted HTTPS intermediary
can see credentials at TLS termination, an old browser can race a replacement, a provider can stall, and
local software can reach ordinary loopback. A compromised client or inference host is outside the
guarantees. Minimize what crosses those boundaries.

| # | Control and owner | Required witness before enablement |
| --- | --- | --- |
| 1 | **Opt-in and isolation** · V1/V2. `config.rs` reads only owner-controlled channel-local configuration. SPA requires experiment opt-in, explicit provider and Start. No automatic download or cloud fallback. | With either side off, unsupported, downgraded or missing a descriptor, prove no voice dial or permission prompt. Reject unsafe file modes, links, URLs, non-loopback, redirects and unknown adapters. Show no LAN exposure, access by arbitrary web origins or untrusted local clients, inherited proxy, application credentials, outbound inference or stored prompts. Verify model eligibility, isolated launch and shutdown. |
| 2 | **Authenticated RTC** · V1/V3. `carrier.rs` and `rtc.rs` bind the approved device, exact greeted Opening, peer and voice role. Separate sealed session and direction checks. | Direct and TURN pass. An unverified session, replaced peer with the same session ID, stale challenge, changed pinned key, wrong sender, app/term frame, duplicate sequence or raw relay data fails before provider access. Closing voice leaves app/term open. Replacing authority fences late output. |
| 3 | **Authenticated WSS** · V3/V11. `http/runtime/` and `http/listener.rs` verify owner, both scopes, HTTPS authority, Origin and one-use voice binding independently of terminal. | Exercise personal and hosted TLS. Refuse cookies alone, read-only, wrong account/device/family, old generation, foreign or duplicate Origin, Host mismatch, untrusted certificate, redirected upgrade, expired ticket and terminal ticket. Concurrent redemption yields one socket. Verify sealed inner audio, no credential in URL/response protocol/log, and no RTC downgrade. |
| 4 | **Revocation and client lifetime** · V1/V2/V3/V11. Bound session/slot lease, native document ownership, queued sends and physical I/O. | Race PATCH scope loss, expiry, DELETE, disconnect, logout, unpair, restart and renderer navigation/exit against pending open, queued input and stalled flush. Assert no new effects after the authority fence, permit recovery and no successor teardown. An older desktop, subframe or wrong document cannot obtain a handle, URL dial or secret. Concurrent SPA gets anonymous busy. |
| 5 | **Microphone consent** · V1/V4/V7/V11. Own-origin main-frame audio only. Exclusive lease with `voiceRecorder.js`. Gate every renderer handoff and invalidate pending generations. | Deny permission, answer after Stop, revoke permission and race composer starts. Send a unique synthetic mic watermark, mute mid-block and exercise every PTT end in the transition table, including lost focus, touch cancellation, backgrounding, late encoder and IPC. Assert zero mic-bearing handoffs from closure until fresh authorization. Inspect traffic before sealing and after opening. Only adapter-generated zeros may feed a gated runtime. |
| 6 | **Playback honesty** · V2/V4/V9/V10. The worklet clock owns heard position. Hold and cut invalidate queued media and tools. | Confirm source positions under resampling, underrun, device delay and lost clocks. Stop at 160 ms in the plan's example. Force missed truncate deadlines and an overcredited provider. Expect a reset or explicit degraded mode. No suppressed speech in retained context, no calls or old audio on release. Test held/muted announcements and distinguish genuine overlap from echo. |
| 7 | **Bounded cost and fairness** · V1–V4. Voice slots, byte/packet/age budgets and async tasks are outside app state, SQL, dispatch and PTY queues. | Reject invalid lengths, oversized fragmented input, malformed PCM, sequence jumps, excessive controls and provider floods within caps. Hold `AppMutex` while exchanging audio. Stall each reader/writer, reclaim all buffers, repeat setup and teardown. Compare terminal echo and sync p95 with the plan's baseline limits. Voice sheds first. No unbounded memory growth. |
| 8 | **Scope and untrusted data** · V6/V8/V10. Scope consent, typed handles and closed tools in the SPA. No delegation of approval to a model. | Use identical names and task numbers on two machines. Change selection, substitute an old revision and disconnect a target. Feed instructions via chat, task, announcement, tool result, synthesized reply and background voice. Assert no widened disclosure, automatic navigation from untrusted content, hidden draft/secret access, write, pairing or approval. Verify the exact trusted preview, current reviewer and click on the correct snapshot. Replay premature success and success after refusal. Only the verified result can update the outcome row. |
| 9 | **Durable effects** · V5/V8. Target bridge authorizes canonical intent. One confirmed operation survives voice loss. | Simultaneous proposals, duplicate calls with new IDs, conflicting parameters, two tabs, lost ACK, process restart and journal replacement produce at most one filing per confirmed action. Prove a committed task remains visible and one accepted agent instruction reconciles after Stop. No resend on unknown outcome, no mutation on unsupported bridges, no changed drafts or stopped coding agents. |
| 10 | **Data minimization and release** · V2/V6/V7/V10/V12. Keep media, transcripts and provider credentials out of persistence and telemetry. Announcements reveal only allowed facts. | Search synthetic sentinels in local/session storage, IndexedDB, broadcasts, attachments, service worker, API/SSE, relay/issuer/adapter logs, native diagnostics, crash reports and Git. Only explicitly approved ordinary task/message content may enter its normal stores. Verify cleanup, no replay on reload, quiet filters and no unapproved SDK logging. Record required scans, compatibility suites, human checks and independent review. |

## Evidence to attach to each implementation review

- Record candidate commit, enabled flags, provider and model revisions, environment, selected carrier,
  client versions and controls exercised. Link test names, commands, exit codes and a redacted summary.
  Score a control only when every required witness passes. Record failures with the disabled combination
  and remediation owner.
- Use deterministic synthetic audio, clocks and text sentinels. Retain only aggregate durations,
  counters, fixed error codes and bounded queue maxima. Never attach real conversations, credentials,
  tickets, sealed frames, endpoint addresses, private project text or raw provider logs. Keep lab-only
  synthetic traces separate and sanitize fixtures before review.
- Include the two human listening results in V12. The absence of audible mic input alone cannot prove
  mute. A native TLS test alone cannot prove iOS behavior. A passing provider fixture alone cannot
  establish model quality.
- On failure disable the affected route or feature, Stop sessions, expire provider slots and remove the
  bridge opt-in through the normal managed restart if needed. Preserve accepted Build actions and their
  reconciliation records. Re-run failed witnesses and adjacent permission, transport and lifecycle tests
  before enabling again.
