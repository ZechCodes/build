# Connect or write a local voice service

This guide covers English speech with a Linux x86-64 bridge and service. Use an app and
bridge that support [Build voice service v1](README.md). You can connect a service
you already have, run the independent example below, or use the
[voice kit 0.4.1 recipe](https://github.com/ZechCodes/build/blob/de812a5caaf53d8a37aabc91188fa4fcd5d68dfa/voice-kit/SETUP.md).
The kit recipe includes its own install, doctor, model selection and removal commands.

## Know what the service can see

Build captures the microphone, plays replies, and applies tool permissions. Your
service gets the audio Build sends while the input gate is open. It can receive
the selected tool definitions, eligible starting context, and the results of its
own calls. It returns PCM audio and can propose structured calls. The protocol
carries no Build credential and gives the service no direct RPC, filesystem,
terminal or approval access.

A process running under your user account can already have access outside the
protocol. Use trusted code, a private Unix socket, local backends, disabled
telemetry and request logging, and an isolated account or sandbox where possible.
A loopback TCP listener is reachable by other local users, who can also bind the
same port while your service is stopped. Use synthetic input and a disposable
project while testing. Treat audio from the room and text from tools as untrusted
input. Keep actions that change things on **Ask** for ordinary use.

The bridge-to-service link stays on the bridge machine. On hosted HTTPS,
Cloudflare can read the voice traffic between the app and bridge. A verified
WebRTC connection encrypts that leg end to end. Voice backends you run separately
can see what you send them regardless of which app transport you select.

## Connect a service you already have

These steps assume you have a paired Build device and a running bridge. To
start with a fresh account, bridge and browser profile, follow the
[disposable app trial](APP-TRIAL.md) in a full Build checkout.

1. Start the service on the bridge machine under the same OS account. Prefer an
   absolute Unix socket path in an owner-only directory. Check readiness before
   registering it. The Unix-socket HTTP Host is exactly `127.0.0.1`.

   ```sh
   curl --noproxy '*' --unix-socket "$VOICE_SOCKET" -fsS http://127.0.0.1/readyz
   ```

   A ready listener returns HTTP 200 with `versions` containing `1` and a list of
   its supported features. HTTP 503 says `starting` or `busy`. Start also
   checks `build.voice.service.v1` during the WebSocket upgrade and requires a
   successful setup echo. To use TCP, bind to IPv4 `127.0.0.1`, use an explicit
   port from 1024 to 65535, and send `Host: 127.0.0.1:<port>`.

2. Register it in the bridge's configured state root. Stock installations use
   `$HOME/.build` for production and `$HOME/.local/state/build-dev` for dev.
   Set `VOICE_BRIDGE_STATE` to the root of the bridge you intend to use and
   `VOICE_SOCKET` to the service's absolute socket path. These commands create
   the new registration `independent` and refuse to replace an existing one.

   ```sh
   (
     set -eu
     umask 077
     python3 - "$VOICE_BRIDGE_STATE" "$VOICE_SOCKET" <<'PY'
   import json
   import os
   from pathlib import Path
   import sys

   state, endpoint = map(Path, sys.argv[1:])
   if not state.is_absolute() or not state.is_dir() or not endpoint.is_absolute():
       raise SystemExit("Use the existing absolute bridge state root and an absolute socket path.")
   directory = state / "voice.d"
   directory.mkdir(mode=0o700, exist_ok=True)
   if directory.is_symlink() or directory.stat().st_uid != os.geteuid() or directory.stat().st_mode & 0o077:
       raise SystemExit("voice.d must be a private directory owned by the bridge user.")
   with (directory / "independent.json").open("x") as output:
       json.dump({"version": 1, "name": "Independent English",
                  "adapter": "build", "socket": str(endpoint)}, output)
   PY
   )
   ```

   For TCP, use an integer `"port"` in place of `"socket"`. The registration
   takes exactly one endpoint. See the [registration rules](README.md#local-registration-and-http)
   for ID, name, file ownership, permissions and size limits.

3. Open **App settings → Voice agent**. Choose the **Device**, click **Refresh**,
   and choose **Independent English** under **Service**. Review **Permissions**,
   then check **Enable experimental voice**. Press **Start voice**, confirm the
   selected service, and grant microphone access. The bridge discovers these
   registrations without a restart. A failed Start leaves you on the chosen
   service. Stop and explicitly select a different service if you want to switch.

### Permissions in a disposable project

Start a fresh conversation for each permission setting. Create a disposable project
named Orchard. To isolate the permission check, set the other tool rows to
**Never** in that disposable setup. Say “In the Orchard project, create a task
called Water the Plants.”
Finish the utterance with Mute or by releasing push-to-talk.

| Setting for **Create a task** | What to check in Build |
| --- | --- |
| **Ask** | Inspect the exact title and project in the preview. Say “yes” on a separate press while the preview is pending and check that no task appears. Click **Cancel** and check the project is still empty. In a fresh conversation, repeat and click **Create task**. Exactly one task should appear. |
| **Always** | The same eligible request should create one additional task without a preview. Check the actual project and the result shown by Build. |
| **Never** | The action is omitted from the tool offer. There should be no preview and the task count should stay the same. A previously offered action can also settle as `denied` if permission or eligibility changes. |

Build's preview and the actual task list establish what happened. A spoken “yes”,
a tool call or a service event cannot click a preview. Settings are bound to the
selected registration. An older app or bridge can support speech without v1
tools or starting context. The starting map requires tools, **Look things up**
on **Always**, and permitted device scope. Review **Share Build context from other
devices** before turning it on.

## Run the independent example

The [example](example/) uses Faster Whisper for recognition, a local Chat
Completions server for structured calls and replies, and Piper for speech. It
uses only its own Python modules and public packages. It processes one press or
unmuted segment at a time. Use push-to-talk, or unmute, speak one short request
and click Mute. It accepts up to 12 seconds of audio per segment, plays up to
30 seconds per reply, and starts each request without earlier speech history.
The model chooses from the actual negotiated tools. After one batch of calls the
same model receives their actual results and supplies a spoken reply. This
continuation has no tools, so it cannot repeat an uncertain action. While the
example is waiting for those results, settle the preview or use Hold before
starting another request.

### Supply models and tools locally

- Use Python 3.12 and the packages pinned in [requirements.txt](example/requirements.txt).
  Faster Whisper is MIT. NumPy and websockets are BSD-3-Clause. The example's code and the
  v1 contract are Apache-2.0. Review transitive dependency notices in your
  installed packages before redistribution. [Faster Whisper license](https://github.com/SYSTRAN/faster-whisper/blob/v1.2.1/LICENSE) · [NumPy license](https://github.com/numpy/numpy/blob/v2.5.5/LICENSE.txt) · [websockets license](https://github.com/python-websockets/websockets/blob/15.0.1/LICENSE)
- Obtain a CTranslate2 English Whisper model directory from a source you trust.
  The example was developed with [Systran faster-whisper-base.en](https://huggingface.co/Systran/faster-whisper-base.en)
  (MIT). Keep its `model.bin`, `config.json`, `tokenizer.json` and any companion
  files together. The program opens that local directory in CPU int8 mode with
  Hugging Face offline mode enabled.
- Obtain Piper 1.9.2 in its own Python environment and supply an English
  `.onnx` voice and adjacent `.onnx.json`. The example calls Piper as a separate
  process and sends reply text on stdin. Piper is GPL-3.0-or-later. The voice
  has separate terms in its model card. The Lessac medium voice used in the
  disposable trial has research-use restrictions in its source corpus. Read
  the card for your exact voice and choose one whose terms suit your use.
  [Piper licensing](https://github.com/OHF-Voice/piper1-gpl/blob/main/docs/LICENSING.md) · [Lessac medium model card](https://huggingface.co/rhasspy/piper-voices/blob/main/en/en_US/lessac/medium/MODEL_CARD)
- Run a local server bound to `127.0.0.1` on a free unprivileged port. It needs
  a non-streaming `POST /v1/chat/completions` endpoint and a model/template
  that returns structured function calls. Use the model ID your server reports
  and disable request logging. One option is [llama.cpp](https://github.com/ggml-org/llama.cpp)
  with a locally supplied [Qwen3-4B GGUF](https://huggingface.co/Qwen/Qwen3-4B-GGUF)
  (Apache-2.0), with the tool-capable chat template and thinking disabled.
  This example connects directly to the specified IPv4 loopback port.

For that llama.cpp setup, set `LLAMA_MODEL_FILE` to the GGUF you supplied and
`CHAT_PORT` to a free loopback port. In a separate terminal run:

```sh
CHAT_MODEL=qwen3-4b
CUDA_VISIBLE_DEVICES="" llama-server --model "$LLAMA_MODEL_FILE" \
  --host 127.0.0.1 --port "$CHAT_PORT" --alias "$CHAT_MODEL" \
  --offline --jinja --chat-template-kwargs '{"enable_thinking":false}' \
  --gpu-layers 0 --ctx-size 8192 --parallel 1 --threads 8 \
  --no-ui --no-slots --log-disable
```

From the service terminal, use the same port and alias. Check the running
server's model ID with `curl --noproxy '*' -fsS "http://127.0.0.1:$CHAT_PORT/v1/models"`.

On a heavily loaded computer, the CPU chat server can answer an HTTP
probe while recognition, reply generation or synthesis still misses its
voice deadline. Check CPU load with `uptime` and the available memory
column in `free -h`. Wait for capacity, rerun the kit's doctor command for your
service (for example, `./voice-kit doctor desk`), then try one short spoken
request through the app before relying on voice. For an independent service,
repeat its readiness check and the spoken request.

The source bundle contains no weights or audio. Obtain compatible files separately
from their publishers and check their provenance and terms. The service has no
model acquisition command.

From a clean copy of this directory, put the pinned packages in an environment
dedicated to the example. You can create a separate Piper environment with the commands below.

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r example/requirements.txt
python3.12 -m venv .piper
.piper/bin/python -m pip install piper-tts==1.9.2
```

Set `WHISPER_MODEL_DIR`, `PIPER_PYTHON`, and `PIPER_VOICE` to absolute local
paths. If you made the Piper environment above, set `PIPER_PYTHON` to
`$PWD/.piper/bin/python`. Set `CHAT_PORT` and `CHAT_MODEL` to match the running chat server. Run
the listener in the foreground from the copied `voice-service/` directory.

```sh
umask 077
voice_runtime=$(mktemp -d "${XDG_RUNTIME_DIR:-/tmp}/voice-v1.XXXXXX")
VOICE_SOCKET="$voice_runtime/s"
printf 'VOICE_SOCKET=%s\n' "$VOICE_SOCKET"
HF_HUB_OFFLINE=1 CUDA_VISIBLE_DEVICES="" .venv/bin/python -B example/serve.py \
  --socket "$VOICE_SOCKET" --whisper "$WHISPER_MODEL_DIR" \
  --piper-python "$PIPER_PYTHON" --piper-voice "$PIPER_VOICE" \
  --chat-port "$CHAT_PORT" --chat-model "$CHAT_MODEL"
```

Copy the printed socket path to the terminal you use for registration and set
`VOICE_SOCKET` there. Use a disposable bridge
for the first run, using the [app trial procedure](APP-TRIAL.md). In another
terminal, check `/readyz` after the listener prints
`ready`. That confirms the registration endpoint is reachable. Then try the
spoken requests in Build to qualify all three backends and the app's playback.

## Implement the connection

Use the [JSON schemas and state rules](README.md#schemas-and-offline-check) and
[synthetic conversations](VECTORS.md). Start without features and add tools
after you have a clean speech conversation.

1. Serve `GET /readyz` and a single conversation on `GET /v1/realtime`. Enforce
   the Host rule and reject every Origin. Version 1 uses JSON text messages
   up to 32,768 bytes, including fragmented messages after reassembly. Bound
   queues, use a one-second blocked-write deadline, and cap receive rate.
2. Send `session.created`. Select only an offered feature and echo exactly
   the version, features, tools and any negotiated debug ID from
   `session.update` in `session.updated`. Wait for the first gate before
   treating audio as a user request.
3. Read canonical padded base64 of 24 kHz mono signed little-endian PCM.
   Each input append is 960 samples (40 ms). Sample offsets count only
   delivered PCM, across gates and loss. Mute or push-to-talk release
   finishes clean input up to the close. Build sends no later samples while
   closed. On `input.gap`, discard affected unfinished audio and related
   inference. Keep the old utterance and any trailing fragment out of the
   next request. After a gap or an overlong segment, the example needs you
   to close and reopen the microphone before repeating the whole request.
4. Open a numbered response, send paced contiguous audio and end it once.
   For `conversation.item.truncate`, keep at most the reported rendered
   prefix if you maintain spoken history. A pure cut leaves already
   accepted calls live. `session.hold` retires output and calls while
   the mic continues to follow its gate. The example drops buffered input
   and any audio it receives during Hold. After release, speak a fresh
   request. The mic can stay open if the segment is still valid.
   `response.cancel` retires its named round, including a silent
   tool wait. Discard late work before it can send audio or open another turn.
5. For tools, translate the negotiated definitions into your model's
   schema. Send only complete proposals with fresh, session-unique IDs
   and an open turn. Limit arguments to 4,096 UTF-8 bytes of compact JSON,
   eight calls per turn and eight outstanding. Associate final results by
   ID, even after `response.done`. The result room is 4,096 bytes per turn
   including separation overhead. Bound your wait at 300 seconds. When you
   continue, start a new turn only after the old one has ended and settled.
   Treat `declined`, `denied`, `interrupted` and `unknown` as outcomes.
   Check the actual state before trying an uncertain effect again.

The old `voice.json` entry reserves the ID `legacy`. It and EdgeInstant
`voice.d` entries speak the existing EdgeInstant handshake, including
adapter-specific events. A service that speaks only EdgeInstant needs an
EdgeInstant registration. A v1 listener needs `"adapter":"build"` and the v1
readiness and setup described here. Keep separate registrations for a side-by-side trial.

## Check an adapter with scripted behavior

The checker uses synthetic PCM and fixed tool outcomes, so keep a real
listener, parser, session state and playback loop in the path and substitute
scripted recognition, chat and synthesis at their usual interfaces. For the
example, `scripted.py` supplies a backend for `finish_pre_mute`. The backend waits for the first
gate close, then recognizes the first block of the next clean segment through
the same listener and session code.

```sh
(
  set -eu
  umask 077
  scratch=$(mktemp -d /tmp/check-v1.XXXXXX)
  mkdir "$scratch/home"
  peer=
  trap 'if [ -n "$peer" ]; then kill "$peer" 2>/dev/null || true; wait "$peer" 2>/dev/null || true; fi; rm -rf "$scratch"' EXIT
  HOME="$scratch/home" .venv/bin/python -B example/scripted.py --socket "$scratch/s" &
  peer=$!
  for attempt in 1 2 3 4 5; do
    [ ! -S "$scratch/s" ] || break
    sleep 1
  done
  test -S "$scratch/s"
  HOME="$scratch/home" ./voice-check --socket "$scratch/s" --scenario finish_pre_mute
)
```

The first-use trial ran only `voice-check --scenario finish_pre_mute` for the
independent example. The real-model spoken results from that trial are for
voice kit 0.4.1.

A focused pass has `scope=scenario`. For a full run against your own adapter,
schedule the backend scripts in [CHECKER.md](CHECKER.md) on admitted sockets
in checker order, including the reset follow-ups. That document also has a
full standalone run against the bundled synthetic peer. The English example
deliberately waits for Mute or release and makes at most one batch of calls per
press. A full suite needs additional test scripts with the endpointing and
generation behavior of its other scenarios.

| Exit | How to read it |
| --- | --- |
| **0** | Every applicable check in this run passed. Check `scope` and the unsupported feature list to see what was exercised. |
| **1** | The checker observed a violation. Use the first `FAIL` scenario and field to reproduce it. Try `check_peer.py --features none --scenario minimal --fault echo` in place of the listener, and run the checker with `--scenario minimal` to see an echo failure. |
| **2** | Evidence was unavailable. Check for a busy or starting listener, unavailable scenario, timeout, bad package copy or missing debug consent. A clean run with no listener on the specified socket demonstrates exit 2. An observed failure takes precedence if a run also has incomplete checks. |

A service advertising `local_debug` can pass its other scenarios and return 2
with `INCONCLUSIVE local_debug` when consent is absent. Rerun with
`--allow-local-debug` only against a disposable instance whose local text
output you accept. The bundled all-features peer also needs that flag to
exercise the feature. This is checker consent. Build has its own per-service
debug setting for real conversations.

A complete checker pass covers the scripted socket observations. Also check
real input and playback in the [disposable app trial](APP-TRIAL.md), Mute and Hold, an actual rendered cut,
one clean request after loss, and real permission previews and effects. Use a
second synthetic phrase while muted to verify the capture boundary. Capture
and browser/device timing need separate evidence. Some slow microphones,
including some Bluetooth headsets, can deliver old audio near a mute boundary
despite app filtering. A service receives no reliable source timestamp for
such late audio. Use a different mic if it happens, wait for the input to open
before speaking, and repeat the whole request after a lost segment. When the
boundary is uncertain, stop the session and check the board before retrying.

## Diagnose and remove

| Symptom | What to check |
| --- | --- |
| Unavailable service, `service_gone` or `model_not_ready` | Check the chosen device, `voice.d` file, app **Refresh**, listener, model loading, ownership and socket directory, and the fixed Host in your probe. A 503 `busy` means a conversation holds the slot. End it through its active client before retrying. |
| `service_incompatible` or `protocol` | Compare the chosen adapter, readiness major, upgrade subprotocol, exact setup echo, features, event order, and baseline app and bridge versions. A v1 service doesn't fall back to EdgeInstant after failure. |
| `slow_connection`, `slow_peer` or a failed backend | Look for a blocked socket, slow microphone or inference process, input gaps, and full queues. Restart the conversation with **Start voice** after fixing the failing component. No prior audio or call is replayed. |
| Wrong words, wrong action or silence | Compare what recognition heard, the model's structured proposal, the Build preview or result, and emitted PCM. A correctly formed proposal with the wrong target is a model/recognition issue. An unexpected close or no negotiated tool definitions calls for a transport or settings check. A `denied` or `declined` result is a permission outcome. If the model says “done” despite that result, the model's wording is wrong. |
| `part_not_heard`, `invalid_arguments` or uncertainty | Repeat the whole incomplete request on fresh input. Inspect the offered schema for invalid fields before correcting a proposal with a fresh call ID. Check actual task state on an `unknown` outcome. |

In an isolated trial, the model said it created a task under **Never**. The
negotiated tool list contained no `create_task`, there was no call or result for
it, and the task count stayed the same. The spoken claim was a model mistake.
Under **Ask**, cancelling the preview yielded an actual `declined` result
for the call and left the same task count. When diagnosing a similar mismatch,
compare the negotiated tool list, any matching result, and the actual task list
before trusting what was said.

Leave text debugging off unless you need it. In **App settings → Voice agent**,
the selected registration's debug checkbox applies on the next Start. Turning it
off stops the session and drops pending text. Build can write bridge-side
records even if the service does not offer `local_debug`. The example only
prints fixed status codes. It keeps speech and model payloads in memory during
the session and has no service debug log.

For services that offer `local_debug`, a negotiated opaque ID joins local
records. Keep text bounded and private, exclude audio, credentials, raw
tool results and hidden reasoning, and document the service's retention and
deletion. A debug log may contain words you dictated. Build shows the bridge's
location in settings. The kit's
[read, export and delete commands](https://github.com/ZechCodes/build/blob/de812a5caaf53d8a37aabc91188fa4fcd5d68dfa/voice-kit/SETUP.md#private-voice-diagnostics)
also work for bridge logs alone by omitting the kit ID and identifying the
bridge with `--channel dev` or `--bridge-folder`. That scope includes all
registrations and rotations at the selected bridge. Stop logging before
deleting, and remove exports separately if you no longer need them.

To disconnect the example, press **Stop**, remove just the registration created
above, and **Refresh**. Stop the example with Ctrl+C in its terminal. Its socket
is removed on normal shutdown. Remove its empty runtime directory with
`rmdir "$voice_runtime"` and the example environment when you no longer want
them. The independently started chat server and model files have their own
lifecycle. For an older service, follow its own removal instructions.
