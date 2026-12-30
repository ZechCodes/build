# Setting up the voice service

Run the kit on the Linux x86-64 computer that runs your Build bridge, as the same operating-system user. This guide starts
with English speech and an ordinary local chat model over Build voice service v1. Start from the approved kit checkout or
source bundle and run the commands from its `voice-kit/` directory using Bash.

Nemotron recognizes speech and Pocket reads replies aloud, both on the CPU. Your separately started chat server receives text
and any Build context, tool definitions and results allowed for that session. Inference runs on the bridge computer. Build
carries microphone audio and playback between the app and bridge. The app explains its transport before you start, including
that the hosted HTTPS path can expose audio to Cloudflare. Use a trusted bridge computer and chat server.

If you already have another voice program or want to write your own, follow the [independent service guide](https://github.com/ZechCodes/build/blob/74f576f73e940acb1891b02e4430a1f203e0969b/voice-service/AUTHORING.md).

Voice takes what it hears for yours. It can also hear someone farther away, or a television, and do what they seem to ask. Mute voice or use push to talk while others speak, and
have it ask first for what matters: see "Permissions" under "Let Build find it".

voice-kit installs our own program and the Python packages it needs. It never downloads a model, a chat server or a driver: you get those
yourself, as described here, under their makers' terms.

> A microphone that delivers its sound more than about 0.3 s late can still send the last moment of a mute if the browser hasn't reported
> the delay by the time the microphone opens, as on the first press of push to talk or just after you switch microphones. Safari and
> Firefox never report it. Even when the browser reports the delay, a microphone close to or beyond the 2 s limit can still send the end
> of a mute.

Use `desk` as the service ID throughout this guide. To choose a different ID, start with a lowercase letter and use at most
32 lowercase ASCII letters, digits, dashes or underscores. Build reserves `legacy`.

## Your computer

- Linux on an x86-64 processor, with systemd, and a login as the user that Build's bridge runs as. voice-kit never needs root and
  refuses to run as root.
- Python 3.12 or newer, [uv](https://docs.astral.sh/uv/), `bubblewrap`, and standard Linux utilities including `curl` and `sha256sum`
  for the manual file steps. The installer uses uv for its pinned Python and hash-locked CPU packages. Supply those from
  an existing cache when available. Missing operating-system prerequisites need an administrator if your distribution requires one.
- Users have to be allowed to make namespaces, because the parts that hear and speak run in a sandbox. Most distributions allow it. If
  doctor says that bwrap can't make a sandbox, your distribution's notes on "unprivileged user namespaces" say how to allow it for bwrap.
- About 9 GB of free memory while the service starts, and 4 GB afterwards. Four or more modern processor cores.
- About 8 GB of free disk space while installing the kit, in addition to the speech files, GGUF and llama.cpp. About 3.4 GB
  of kit files stay in use and the Python package download is about 0.8 GB. Allow additional space for a staged upgrade.
- A current voice-capable Build app and bridge for v1 tools. If you use the browser, use supported Chromium over HTTPS.
  Keep a working user login with `XDG_RUNTIME_DIR` set.

We tested it with systemd 262, bubblewrap 0.13.1, uv 0.13.4, Python 3.13 for voice-kit, and a 16-core processor with a 16 GB card. The
Python packages are fixed, with their checksums, in `locks/`.

What hears has to work through each 0.16 s of sound in less than 0.16 s. On that 16-core processor it took 0.11 s while the computer was
quiet (a load of about 10, the first number in `uptime`), 0.13 s at a load of about 20 and 0.15 s at about 30. Next to
programs that also keep the memory busy it took 0.35 to 0.5 s. Lag can delay speech or leave a gap in the input. If a reply
asks you to repeat, pause competing work and repeat the whole request on fresh input. `./voice-kit doctor desk` reports a
recognizer lag of 1.5 seconds or more in the last conversation.

## The speech files

| File | From | Bytes |
|---|---|---:|
| `nemotron-speech-streaming-en-0.6b.nemo` | [NVIDIA Nemotron Speech](https://huggingface.co/nvidia/nemotron-speech-streaming-en-0.6b), revision `ebe59e5a8171` | 2,473,041,920 |
| `model.safetensors` | [Kyutai Pocket TTS](https://huggingface.co/kyutai/pocket-tts-without-voice-cloning), revision `0fc18535ef60`, `languages/english` | 219,029,196 |
| `tokenizer.json` | the same | 245,020 |
| `alba.safetensors`, a voice | the same, in `embeddings` | 6,244,152 |

Read the makers' terms first: [NVIDIA's](https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/),
[Kyutai's conditions](https://huggingface.co/kyutai/pocket-tts-without-voice-cloning) and [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

The commands on this page never write over a file that is there already. If one stops because something has the name, look at what it is
first. The files go into a folder of their own, `~/models/build-voice`:

```sh
(
set -eu
umask 077
mkdir -p "$HOME/models/build-voice/english"
cd "$HOME/models/build-voice"
new=
trap 'rm -f "$new"' EXIT     # Only what isn't finished.
get() { test -e "$2" || { new=$(mktemp "$2.XXXXXXXX"); curl -fL --proto '=https' "$1" -o "$new"; mv -n "$new" "$2"; }; }
hub=https://huggingface.co
asr=$hub/nvidia/nemotron-speech-streaming-en-0.6b/resolve/ebe59e5a817142986528bbbee5dba8db7b38ed50
tts=$hub/kyutai/pocket-tts-without-voice-cloning/resolve/0fc18535ef60b43603130f82832a2b6dbbe6b04b/languages/english
get "$asr/nemotron-speech-streaming-en-0.6b.nemo" nemotron-speech-streaming-en-0.6b.nemo
get "$tts/model.safetensors" english/model.safetensors
get "$tts/tokenizer.json" english/tokenizer.json
get "$tts/embeddings/alba.safetensors" english/alba.safetensors
sha256sum -c - <<'SUMS'
283638054c44f6794e74fe9af9048d78a6d9d6c058c12131856c7859a62ac9cd  nemotron-speech-streaming-en-0.6b.nemo
4c56cbd171c63e8a26ea61f5d48b8a0cd8f3c51f4652c0ab9a19bfcced8c931d  english/model.safetensors
f498428e1eafee50492f7be13dc9bfafcfc12e508cd0eb1b01c92ecd5d8c6687  english/tokenizer.json
5850f417028fb2bf6de31e5e395e56ee7a21ac0e52ef31aebd4a6a2847d72e9c  english/alba.safetensors
SUMS
)
```

The service reads the files where they are. Don't move or delete them while it is installed. For another voice, put its file from the same
`embeddings` folder next to `alba.safetensors`, and name it in the settings file.

## The chat server

Run a local server that supports Chat Completions at `/v1/chat/completions` and lists its models at `/v1/models`. Supply the model ID shown
by your server. Choose a model and chat template that return structured function calls. The kit accepts complete JSON or streamed SSE.
For conversation without functions, set `tools = false` in `[chat]`.

Use a socket owned by your account in a private directory under `XDG_RUNTIME_DIR`. For a loopback server use an explicit
`base_url = "http://127.0.0.1:18742/v1"`. Other accounts on the computer can reach loopback ports. Run a server you trust with request
logging and telemetry disabled. The server receives recognized speech, available tool definitions and the tool results Build returns.

### Get llama.cpp

Use an existing compatible `llama-server`, or build the exact [llama.cpp revision](https://github.com/shan18/llama.cpp/tree/c7a2009584dce855eb7dece379010e89f1ceb521)
used for these recipes. The source is MIT-licensed. A user-local CPU build needs Git, CMake and a C++ build toolchain. Use a
fresh directory at `$HOME/models/build-voice/llama.cpp`. The commands below default to CPU. For Dory, export `LLAMA_CUDA=ON`
before running them. Dory uses the additional support from [pull request 32766](https://github.com/ggml-org/llama.cpp/pull/32766).

```sh
(
set -eu
cd "$HOME/models/build-voice"
git clone --no-checkout https://github.com/shan18/llama.cpp.git
cd llama.cpp
pin=c7a2009584dce855eb7dece379010e89f1ceb521
git checkout --detach "$pin"
test "$(git rev-parse HEAD)" = "$pin"
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DGGML_CUDA="${LLAMA_CUDA:-OFF}"
cmake --build build --config Release --target llama-server llama-quantize -j 4
)
```

If you supply a compatible binary yourself, use its absolute path in place of `./llama.cpp/build/bin/llama-server`. An
administrator may need to provide a compiler, system packages or driver. You can also use a compatible user-local build
that someone has already made for your Linux distribution.

### Qwen3-4B on CPU

Manually place [Qwen3-4B-Q4_K_M.gguf](https://huggingface.co/Qwen/Qwen3-4B-GGUF/blob/bc640142c66e1fdd12af0bd68f40445458f3869b/Qwen3-4B-Q4_K_M.gguf)
from revision `bc640142c66e1fdd12af0bd68f40445458f3869b` in `$HOME/models/build-voice`. It is distributed under Apache-2.0
and takes 2,497,280,256 bytes (about 2.5 GB). The tested server budget is one slot with an 8,192-token context and eight
CPU threads. Leave memory for the loaded model and context in addition to the kit's recognition and synthesis.

Check the GGUF before starting the server.

```sh
(
set -eu
cd "$HOME/models/build-voice"
sha256sum -c - <<'SUMS'
7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5  Qwen3-4B-Q4_K_M.gguf
SUMS
)
```

Run this in a separate terminal on the bridge computer. The example uses port 18742 for chat. If it is occupied, set
`CHAT_PORT` to a free unprivileged port in both this terminal and the one where you create the kit settings.

```sh
(
set -eu
cd "$HOME/models/build-voice"
./llama.cpp/build/bin/llama-server --model "$PWD/Qwen3-4B-Q4_K_M.gguf" \
  --host 127.0.0.1 --port "${CHAT_PORT:-18742}" --alias qwen3-4b \
  --offline --jinja --chat-template-kwargs '{"enable_thinking":false}' \
  --gpu-layers 0 --ctx-size 8192 --parallel 1 --threads 8 \
  --no-ui --no-slots --log-disable
)
```

Leave it running while you use voice. The kit's user unit starts at login. Start the separate chat server again after a
reboot and wait for the service to become ready. The server's `/v1/models` should list `qwen3-4b`. Disable thinking in the Qwen chat template as shown.
With a zero reasoning budget alone, thinking can appear as ordinary reply text. The kit reads that text as received.

The pinned model and template were exercised with a real tool call and a declined result. The separate Build app and bridge
trial used synthetic microphone audio and CPU recognition and synthesis. Heavy CPU and memory pressure can make this
recipe too slow for voice even if the server returns HTTP 200. Wait until the machine has capacity, rerun
`./voice-kit doctor desk`, and check a short spoken reply in Build.
Continue to [the settings file](#the-settings-file).

### Dory recipe

The Dory adapter uses its own llama.cpp API and private prompt. For this recipe, use an NVIDIA card with at least
4.5 GB of free GPU memory, a compatible driver and [CUDA Toolkit 12](https://developer.nvidia.com/cuda-toolkit-archive)
for the build. Use `LLAMA_CUDA=ON` in the llama.cpp build above. Reserve the two server slots for voice.

The toolkit is needed only to build. There are two ways to prepare the build without installing the toolkit system-wide.
The user-local toolkit installation has not been tried for this guide.

- NVIDIA's installer, the `runfile` on the page above, can put the toolkit alone into a folder of your own:
  `sh cuda_….run --silent --toolkit --toolkitpath="$HOME/cuda"`. If it complains about `/tmp` or wants to write elsewhere, it also has
  `--tmpdir` and `--defaultroot`. Then add `-DCMAKE_CUDA_COMPILER="$HOME/cuda/bin/nvcc"` to the first `cmake` line above.
- Copy a build of this exact version from another computer with the same Linux distribution: the whole folder `build/bin`, to the same place.
  `ldd build/bin/llama-server | grep "not found"` prints the libraries that are still missing. It should print nothing.

#### Get the Dory model

NVIDIA offers [Dory 2.0 4B](https://huggingface.co/nvidia/NVIDIA-Nemotron-Labs-Dory2.0-4B-GGUF) in one size, 8,243,634,912 bytes, under
[these terms](https://openmdw.ai/license/1-1/). We tested it made smaller (`Q5_K_M`, about 3 GB), which takes about 3.6 GB on the card:

```sh
(
set -eu
umask 077
cd "$HOME/models/build-voice"
test ! -e dory.gguf || { echo "dory.gguf is there already."; exit 1; }
new=
trap 'rm -f "$new"' EXIT     # Only what isn't finished.
get() { test -e "$2" || { new=$(mktemp "$2.XXXXXXXX"); curl -fL --proto '=https' "$1" -o "$new"; mv -n "$new" "$2"; }; }
dory=https://huggingface.co/nvidia/NVIDIA-Nemotron-Labs-Dory2.0-4B-GGUF/resolve/a08b6fd522cfca5b2a5d63cb075073da944125c9
get "$dory/NVIDIA-Nemotron-Labs-Dory2.0-4B-BF16.gguf" BF16.gguf
echo '9cbc59e3100d768affe4372fb0cc5cbc2ed28c3e19529171aadd254f344ccd17  BF16.gguf' | sha256sum -c -
new=$(mktemp -d ./dory.XXXXXXXX)
trap 'rm -rf "$new"' EXIT
./llama.cpp/build/bin/llama-quantize BF16.gguf "$new/dory.gguf" Q5_K_M 6
mv -n "$new/dory.gguf" dory.gguf
)
```

When it works, you can delete `BF16.gguf` in that folder.

#### Start Dory

```sh
(
set -eu
umask 077
cd "$HOME/models/build-voice"
here=$XDG_RUNTIME_DIR/dory-for-build
mkdir "$here"     # Stops if there is one, perhaps with a server that runs already.
trap 'rm -f "$here/server.sock"; rmdir "$here"' EXIT
LLAMA_ARG_OFFLINE=1 ./llama.cpp/build/bin/llama-server -m dory.gguf --alias dory \
  --host "$here/server.sock" --no-ui --no-slots --log-disable \
  -ngl 999 --batch-size 512 --ubatch-size 512 --flash-attn on --no-context-shift --jinja \
  --ctx-size 16384 --parallel 2 --kv-unified --reasoning off --checkpoint-min-step 0 \
  --no-cache-idle-slots --cache-ram 0 --cache-type-k f16 --cache-type-v f16 \
  --override-kv dory2.num_loops=int:3,dory2.recurrent_kv_cache_mode=str:last_loop
)
```

It is ready after about 12 seconds and runs until you stop it with Ctrl-C. After a restart of the computer, start it again: the voice
service starts by itself when you log in, and waits for it. Until then Build can't begin a conversation. If the server was killed, its
folder may still be there: make sure that no `llama-server` runs, then delete `$XDG_RUNTIME_DIR/dory-for-build`.

## The settings file

Create the settings for Qwen and the Alba voice. This writes an owner-only file and stops if it already exists. The shell
expands your home directory and chat port when it writes the file. For Dory, edit the chat table afterwards as shown below.

```sh
(
set -euC
umask 077
settings="${XDG_CONFIG_HOME:-$HOME/.config}/build-voice"
mkdir -p "$settings"
cat > "$settings/desk.toml" <<TOML
version = 1

[stt]
adapter = "nemotron"
file = "$HOME/models/build-voice/nemotron-speech-streaming-en-0.6b.nemo"

[chat]
base_url = "http://127.0.0.1:${CHAT_PORT:-18742}/v1"
model = "qwen3-4b"

[tts]
adapter = "pocket"
folder = "$HOME/models/build-voice/english"
voice = "alba"

[prompts]
profile = "standard"

[service]
name = "Desk voice"
TOML
)
```

Use absolute local paths in TOML. For a private chat server socket, replace `base_url` with `socket` and its absolute
path, for example `/run/user/1000/local-chat/server.sock` if that is the directory your server uses. `XDG_RUNTIME_DIR`
gives the actual runtime directory. Keep the immediate socket directory owner-only. The kit's own **service** socket
is separate from the **chat** server socket or port. The default service socket is
`$XDG_RUNTIME_DIR/build-voice-desk/service.sock`. To expose the kit's listener on IPv4 loopback instead, set a free
`port` in `[service]`. Other local users can reach that port.

For Dory, replace the entire `[chat]` table with the one below and substitute the actual runtime directory. Use the
`url` field with an explicit loopback address such as `http://127.0.0.1:8080` if your Dory server listens on TCP.

```toml
[chat]
adapter = "dory"
socket = "/run/user/1000/dory-for-build/server.sock"
model = "dory"
```

New native chat installs use the Build v1 adapter. New Dory installs default to EdgeInstant. To use Dory over Build v1,
set `adapter = "build"` in `[service]`. An installed service keeps its Build adapter when that field is omitted.

## Your own prompt

Each chat adapter has its own Standard. For native chat, save JSON such as
`{"format":1,"instructions":"Speak in brief, natural English."}` in a private regular file with mode 0600 or 0400. Use a dedicated,
owner-controlled directory and set `file` in `[prompts]` in place of `profile`. The file limit is 64 KiB and instructions are limited to
4,096 UTF-8 bytes.

Dory Standard is what Dory is told when you choose nothing else. It is the file `service/profiles/plain.json`. To change it, copy that into a **folder of its
own** and change the copy. The service can read everything in that folder. Nobody else may be able to change the file or the folder. This
stops if you have a copy already:

```sh
(
set -euC
umask 077
settings="${XDG_CONFIG_HOME:-$HOME/.config}/build-voice"
mkdir -p "$settings/prompt"
cat service/profiles/plain.json > "$settings/prompt/mine.json"
)
```

Name it with `file` under `[prompts]`, and run `./voice-kit update desk`. Later changes to the file count from the next conversation on. If
the file is broken, the last good one is used, or Standard; `doctor` says what is wrong with it. A prompt can't change what needs your
approval: Build decides that.

If you wrote yours for version 0.1.12 or earlier, begin again with a copy of the new file. The tools and notes that Dory gets have changed.
For Build v1, the profile supplies the speech and recognition guidance. Build supplies the available functions and their argument definitions
at each Start. Plain can use the offered `get_context` function for the current screen. Tool results go back to the model in the form Build returned.
Announcements stay in Build's visual feed. If some microphone audio is lost, Plain can ask you to repeat the request. A new push-to-talk press
supersedes the earlier repeat reply.

## Install

Start your chat server first. From the kit checkout, run doctor, install when doctor passes, and check the installed listener.

    ./voice-kit doctor desk
    ./voice-kit install desk
    ./voice-kit doctor desk

`doctor` checks settings, the sandbox, speech files and chat. For native chat it checks `/v1/models` and uses a
synthetic completion, including a sample tool round trip when tools are enabled. The probe stays off the Build board.
After installation it checks the user unit, readiness and registration. `install` reports the Python download size
and writes the registration once the service is ready. If interrupted, rerun with the same inputs and follow the recovery message.

In the earlier second-computer trial, a cold install took about 2.5 to 3.5 minutes, update and back took about 30
to 40 seconds, and removal took under half a minute. Allow more time under load.

| | |
|---|---|
| `./voice-kit update desk` | Installs this copy of voice-kit, with the settings as they are now. If the new version doesn't work, the old one goes on. If the computer went off in the middle, run it again. |
| `./voice-kit back desk` | Restores the previous version, its settings, its listener and its managed registration. |
| `./voice-kit remove desk` | Removes the managed registration, user unit, installed kit and service logs. |

Use the same options for the first doctor and install commands. Add `--channel dev` for a dev bridge, or pass
`--bridge-folder` with the actual state root. The bridge needs to have initialized that folder as your user.

| Option | Without it | Remembered |
|---|---|---|
| `--config FILE` | `${XDG_CONFIG_HOME:-$HOME/.config}/build-voice/desk.toml` | The installed location is remembered. To choose a different file, give it to `update`. |
| `--folder FOLDER` | `${XDG_DATA_HOME:-$HOME/.local/share}/build-voice` | The managed user unit identifies the install root. Repeat this option after an interrupted first install or if doctor cannot find it. |
| `--bridge-folder FOLDER` | `$HOME/.build`, or `$HOME/.local/state/build-dev` with `--channel dev` | The installed bridge root is remembered. To choose a different bridge, remove and reinstall the service. |

For a custom layout, set `KIT_ROOT`, `SETTINGS_FILE` and `BRIDGE_STATE` to the absolute paths of an install root,
a private TOML file and an existing bridge state root. Run
`./voice-kit doctor desk --folder "$KIT_ROOT" --config "$SETTINGS_FILE" --bridge-folder "$BRIDGE_STATE"`
and `./voice-kit install desk --folder "$KIT_ROOT" --config "$SETTINGS_FILE" --bridge-folder "$BRIDGE_STATE"`.

None of them interrupts a conversation: they say so and do nothing while somebody is talking, or if the service doesn't say whether
somebody is. `./voice-kit remove desk --even-if-talking` removes it without asking.

If a new version fails after it was ready, somebody may have begun to talk with it already. Then it goes on, nothing is deleted, and
voice-kit says what to run later.

## Let Build find it

The kit writes `voice.d/desk.json` under the selected bridge root. The native recipe uses adapter `build` and records a
name and local endpoint in an owner-only file. A current bridge finds it without a restart.

1. In **App settings → Voice agent**, turn on **Enable experimental voice**, select the bridge computer and choose
   **Desk voice**. Use **Refresh** if needed. Wait for the service to show **Ready**.
2. Review **Permissions** for this registration. **Ask** needs a click on the exact preview, even after you say
   “yes”. **Always** runs eligible requests without the click. **Never** excludes the tool from the offer and blocks
   the action. Keep changes on **Ask** during setup. Review **Share Build context from other devices** before enabling it.
3. Press **Start**, open the mic or use push-to-talk, and ask a short question in English. Listen for the reply. In a
   disposable project, try task creation under **Ask**. Cancel the preview and check that the task count stays the
   same. For a second test, approve a preview and check for one matching task. Press **Stop** when finished.

With Qwen3-4B on CPU, an **Ask** approval card can take about half a minute to appear. In one synthetic trial it
appeared 32.6 seconds after Mute, with 31.9 seconds spent in a single local model call. Timing varies with hardware
and load. Avoid sending a duplicate while you wait, and review the preview before approving.

The model picks among the offered tool definitions. Under **Ask**, cancelling returns `declined`. For native chat, the kit
adds the result to the model's history as a `role: "tool"` message paired with the original `tool_call_id`. A malformed or
unknown model call can be rejected locally and return a paired error to the model in the same conversation. A local rejection
has no Build preview or effect. Check the preview, the actual result and the board if the model's speech is misleading.
If a result is `unknown`, check the board for an effect before retrying.

An older bridge can offer v1 speech without v1 tools or starting context. If the app cannot select a v1 registration,
use a current app and bridge or keep an EdgeInstant service for the older bridge.

## Change a model or voice

For a new native model, first start its compatible local server. Keep the old alias and endpoint available for
rollback, for example by starting the candidate on another free loopback port. Edit `[chat]` to use the new endpoint
and exact model ID from `/v1/models`. For a text-only model, set `tools = false` in that table. Run
`./voice-kit doctor desk` to probe the candidate, finish the active conversation, then run
`./voice-kit update desk --migrate-chat` and `./voice-kit doctor desk`. Use the same migration flag to switch
chat adapters on an existing Build v1 installation.

To change the speaking voice, get an English Pocket embedding whose terms fit your use. Place the regular
`.safetensors` file next to `alba.safetensors` and set `[tts]` `voice` to its filename without `.safetensors`.
Run `./voice-kit doctor desk`, finish any conversation, then run `./voice-kit update desk`. Start again in Build
and check that you hear the new voice. Keep the previous embedding available for rollback.

### Upgrade, roll back and recover

From the approved newer kit checkout, run `./voice-kit update desk` while idle. The update stages the code and a
snapshot of your TOML. Run doctor afterwards to check readiness. The installed kit version is in
`desk/current/about.json` under the install root.

Run `./voice-kit back desk` to switch to the previous installed code and settings, including the managed listener
and registration. A second `back` switches to the version you just left. If you had edited the TOML for the
candidate, restore its contents to match the previous model and voice before running doctor and before the next
update. Doctor reads the editable file. Keep the previous chat server and speech files available throughout,
then start in Build and test again after the rollback.

If the candidate fails to get ready, the installer tries to restore the previous working service. If power loss
or forced termination cuts off an update, run doctor and repeat the update when idle. Follow the recovery
instructions printed by the command. Wait for any conversation on the candidate to finish before retrying cleanup.

Changes keep the existing permission binding when the registration ID, adapter and listener stay the same.
Changing the adapter or listener, or removing the registration and letting Build observe its absence, can create
a new binding. Select the service again and review its permissions before starting.

### Move a managed registration to Build v1

1. Check that the app and bridge support Build voice service v1. Add `adapter = "build"` to `[service]` in the existing TOML.
2. Run `./voice-kit doctor desk`. It shows the installed adapter and reports the requested migration. End any conversation on this service.
3. Run `./voice-kit update desk --migrate-adapter`. Then run `./voice-kit doctor desk` again to verify v1 readiness and the registration.
4. Select the service in Build, review its permissions, and press **Start**. To reverse the migration, finish the conversation and run
   `./voice-kit back desk`. The TOML is yours to edit. Set it back to the restored adapter or omit the setting before the next ordinary update.

If an enabled `voice.json` also uses the installed service's listener, keep that service on EdgeInstant. Install v1 using a separate settings file
and service ID, for example `./voice-kit install desk-v1 --config /path/to/desk-v1.toml`. This gives it its own private socket. If you use a port,
choose a different one. Build may assign a new permission binding when an adapter or listener changes. Review the permissions before starting.

### Remove a service

Stop the conversation in Build, run `./voice-kit remove desk`, then click **Refresh**. The install root supplied
with `--folder` remains even if empty. Keep personal files outside the service and runtime directories. If another
program replaced a unit or registration, follow the ownership message before retrying.

Give Build time to observe removal before reinstalling. The reinstalled service starts with the default permissions even
if you use the same ID. Review them again before you talk.

Stop the separately started chat server with Ctrl+C once its users are finished. Your TOML, model files, prompt, any
external uv cache and exported logs need their own cleanup. Current kit package work uses private temporary space
under the install root. An older kit install could leave a `uv-setuptools-*.lock` file in its temporary directory.
Check which install made it before removing an old lock.

For the default layout, omit any file or build directory you had before or still share with another service, then
remove the remaining guide files.

```sh
(
settings="${XDG_CONFIG_HOME:-$HOME/.config}/build-voice"
rm -f "$settings/desk.toml" "$settings/prompt/mine.json"
cd "$HOME/models/build-voice" || exit
rm -f nemotron-speech-streaming-en-0.6b.nemo english/model.safetensors english/tokenizer.json english/alba.safetensors Qwen3-4B-Q4_K_M.gguf BF16.gguf dory.gguf
rm -rf llama.cpp
# These go only if nothing else is in them.
rmdir english "$HOME/models/build-voice" "$settings/prompt" "$settings"
)
```

### A second service

Use another ID, such as `den`, and write a separate `den.toml` using the same private settings recipe. Under `[service]`,
set a distinct `name` such as `Den voice`. With the default socket each service ID gets its own path. If you use service
ports, choose a different `port`. Run the following with any first-install overrides for Den.

    ./voice-kit doctor den
    ./voice-kit install den

Each has its own version, settings, log and permissions. Each also takes its own 3.4 GB on the disk and about 4 GB of memory, also while
nobody talks with it.

Both can use the same speech files and the same chat server. A Build bridge offers one voice conversation at a time.
In the app, stop Desk, select Den, review its separate permissions, and start it. Stop Den before switching back.
With the Qwen recipe's single chat slot, keep other chat clients idle during voice use. Use a separate chat server
and endpoint to avoid sharing its capacity. Finish conversations before package or model startup work on the same machine.

### What is installed where

- `~/.local/share/build-voice/desk`: the program, its packages and its logs. The operational log, `state/log.jsonl`, holds times,
  tool names and outcomes. Opted-in text diagnostics are kept separately under `state/logs/`.
- `~/.config/systemd/user/build-voice-desk.service`: starts it when you log in.
- `voice.d/desk.json` in the bridge's folder (`~/.build`): tells Build about it.

## Older EdgeInstant bridges

The single-service `voice.json` procedure is for a Dory service configured with the EdgeInstant adapter and
an older bridge without `voice.d` selection. If you deliberately replace the old single-service selection, back
up the existing file first. On a current bridge you can use `voice.d` alongside the existing legacy entry.

    mv -n ~/.build/voice.json ~/.build/voice.json.before-desk

Then make your own. This stops if there is one still:

```sh
(
set -euC
umask 077
cat > "$HOME/.build/voice.json" <<JSON
{"enabled": true, "adapter": "edgeinstant", "model": "Desk voice", "socket": "$XDG_RUNTIME_DIR/build-voice-desk/service.sock"}
JSON
)
```

This works only while the service has its private socket: with a `port`, voice-kit takes the file for another service's. When your bridge
knows `voice.d`, delete the file.

The bridge reads the file only when it starts. **A restart ends every agent session and terminal on this computer**, so pick a quiet
moment and run this outside Build:

    systemctl --user restart build-bridge.service

`remove` doesn't touch `voice.json`. If you made it as above, delete it afterwards, and put the one from before back:

    mv -n ~/.build/voice.json.before-desk ~/.build/voice.json

If doctor says that the bridge's folder isn't there, Build's bridge hasn't run yet as this user, or you need `--channel dev`.

## Check the v1 connection with voice-check

`voice-check` checks the connection between a service listener and Build's protocol. It sends synthetic PCM and expects
scripted replies and outcomes. Use doctor and the app check above for your installed models. Use the kit's scripted
listener in a disposable directory for protocol conformance.

Set `BUILD_CHECKOUT` to the absolute path of a local Build Git checkout containing commit
`d2eee10cdfb535ff6411d955a38fc6d10fe8a42e`. Run this from the kit directory using Python with the kit's
`locks/front.txt` packages available, for example in a dedicated test environment. It exports the checker and tests
the kit listener on a temporary Unix socket, with synthetic speech and outcomes.

```sh
(
set -eu
umask 077
: "${BUILD_CHECKOUT:?Set BUILD_CHECKOUT to the local Build checkout}"
scratch=$(mktemp -d /tmp/voice-kit-check.XXXXXX)
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/home" "$scratch/tmp"
git -C "$BUILD_CHECKOUT" archive d2eee10cdfb535ff6411d955a38fc6d10fe8a42e voice-service > "$scratch/checker.tar"
tar -xf "$scratch/checker.tar" -C "$scratch"
cd service
HOME="$scratch/home" TMPDIR="$scratch/tmp" VOICE_CHECK_PACKAGE="$scratch/voice-service" \
  python3 -B -m unittest -v test_v1_checker
)
```

The kit test checks the package manifest to select the exact protocol vectors it was written for. A package from
a newer checkout can include added authoring files and fail the manifest check before opening a socket. Use the
pinned export above for this test. The [independent author guide](https://github.com/ZechCodes/build/blob/74f576f73e940acb1891b02e4430a1f203e0969b/voice-service/AUTHORING.md)
explains how to check another implementation.

A direct checker run returns **0** for passed observations, **1** for an observed protocol violation and **2** for
incomplete evidence, such as a busy listener or missing log consent. The bundled kit test expects exit 2 without
debug consent and exit 0 with consent. Only use the checker's `--allow-local-debug` flag on a disposable listener
whose test text may be written to disk. Build's setting below controls real conversations independently.

## Private voice diagnostics

Voice text logging starts off. In **App settings → Voice agent**, select your registration and turn on **Save private voice logs** before
starting a conversation. Turning the setting off ends the active session and drops pending text. A clean request from before Mute
or push-to-talk release can still lead to tool calls and a spoken answer. The kit can record selected dictated arguments, fixed
outcomes and text that it sent for speech. It records recognized words only if recognition finished while the microphone gate was
open. Only a later playback cut reports a rendered sample count. The kit estimates any corresponding words from its speech timing.
Sound is never saved.

Run the commands on the bridge machine as the user who runs the bridge and kit. They report the resolved locations on stderr.

```sh
./voice-kit logs show desk
mkdir -p -m 700 "$HOME/private-voice"
./voice-kit logs export desk --output "$HOME/private-voice/voice.jsonl"
./voice-kit logs delete desk
```

These commands cover all registrations' debug logs on the selected bridge and, when you name an installed service, that service's kit
logs. They include both older rotations. For bridge logs alone, omit `desk`. A kit ID defaults to its registered bridge. Without one,
select `--channel dev` for the dev bridge or `--bridge-folder` for a custom bridge state root. Use `--folder` for a custom kit
installation root when needed.

The bridge writes `voice-logs/voice.jsonl` under its state root. A supported kit writes `state/logs/voice.jsonl` under its install
folder. The records share a `session_id`. Each writer keeps at most three files of 20 MB each. The output is JSON Lines, with each
writer's files read oldest first. A new export file must have an absolute path in an existing owner-only (0700) directory, such as
`$HOME/private-voice` in the example. The file is mode 0600. The commands keep the data local.

If the kit's operational log (`state/log.jsonl`) shows `voice_debug_storage_unavailable`, an unmapped owner on a parent
directory can cause the kit to refuse `state/logs/voice.jsonl` before it creates `state/logs`. The kit checks ownership as
seen inside the service sandbox. Each parent must appear owned by root (UID 0) or the service UID, and the state directory
itself must belong to the service UID.

Find the `--state` path with `systemctl --user show build-voice-desk.service -p ExecStart`. In the service's mount and user
namespaces, run `id -u` as the service account and use `namei -l -n` on that path to list its components. Use
`stat -c '%u %a %n'` on each component to see its numeric owner and mode. If a parent owner is unmapped, have the sandbox
administrator correct the UID mapping or reinstall with `--folder` under a trusted path with correctly mapped owners.

Before erasing, switch off debugging and wait until the conversation ends and the bridge records its session end. Review the
bridge-wide scope before running `delete`. Erasing removes
the active files and rotations for the selected scope. Exports are separate copies. Debug files can contain dictated words and
model speech. Credential filtering can miss a secret in an unusual form.

## When something is wrong

Start with `./voice-kit doctor desk`. It never records or prints what you say. Then:

| What you see | What to do |
|---|---|
| "The chat server isn't there" | Start it. The service notices within a few seconds. |
| "What hears and what speaks don't start" | Often there is too little free memory. `helpers_failed` in `~/.local/share/build-voice/desk/state/log.jsonl` says which one ended (`ears` hears, `speech` speaks) and its exit code. `errors.txt` beside it has what the service itself couldn't handle. |
| "Doesn't run" | `systemctl --user start build-voice-desk`, then `systemctl --user status build-voice-desk`. |
| It isn't ready right after you log in | Wait a minute or two: Nemotron takes 30 to 70 seconds to load. |
| "Somebody is talking with it" | End the conversation in the app, then try again. |
| "Doesn't answer, so somebody may be talking with it" | If you are sure that nobody is, stop the service as below, then try again. |
| "Isn't as voice-kit made it" | Somebody changed or replaced that file. Move it elsewhere if you want to keep it, then try again. |
| "Another program uses port …" | Choose another `port` in the settings file, or leave it out: then the service has a private socket. |
| "Has the same address" | Another voice service has this port, even if it is stopped. Choose another `port`, or remove the service that you don't use. |
| "Is a link, and has to be a folder" | voice-kit doesn't touch what the link leads to. Move the link elsewhere, then try again. |
| "What runs now can't be stopped" | Do what it says when nobody is talking any more. Until then the version that runs now goes on. |
| "What hears was up to … seconds behind" | Other programs kept the processor or the memory too busy. Run fewer of them while you talk. See "Your computer" for what it needs. |
| Voice answers slowly | Look at what doctor says about "Hearing". Otherwise something else may be using the card or the chat server. The service goes before other work on the processor; the chat server does too if you start it with `systemd-run --user --scope -p CPUWeight=2000` before its command. |
| A preview was cancelled but the model says something else | Check the app result and board. A cancelled Ask can return `declined` even if the model speaks an inaccurate explanation. A local native tool error can be corrected by the model without a Build preview. |
| The connection fell behind or the provider changed | Stop and check the board for effects from the last request. Pause competing work, refresh the chosen service, run doctor, and start a fresh conversation when it is ready. The earlier trial saw each message once under load. |
| A mic opens late, a request was partly lost, or a reply is cut | For missing input, wait for the mic to open and repeat the whole request on fresh input. Try another mic if late audio crosses a mute boundary. Mute ends capture and a clean earlier request can still finish. Hold retires pending work. Check the app's state before retrying a change. |

To stop it for now: `systemctl --user stop build-voice-desk`. Build then says that voice isn't running, and everything else in Build goes on.

The earlier trial used synthetic microphone input, custom directories and the same kit version in both directions.
The guide's command tests cover default and custom directories and rollback between distinct kit versions with
stand-ins. Physical microphone timing and automatic startup after a real login still need an app check.
