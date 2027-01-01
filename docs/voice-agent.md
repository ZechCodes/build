# Voice agent (experimental)

Talk to Build instead of typing. The voice agent can look up tasks and agents, open pages, create
tasks and message agents, and it can tell you when work finishes. The model runs on one of your own
machines, next to the bridge.

Voice is an experiment, and it is **off by default**. To use it, someone sets up a model on one of your
machines, and you turn voice on in **App settings**. Until you do, Build never asks for your microphone
and shows no voice controls outside App settings.

## Before you start

- **Licence.** The model's weights are [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/),
  so you may use them for **noncommercial purposes only**. The model's code is Apache 2.0.
- **Who can hear you.** Audio goes from your browser to the bridge, then to the model on the same
  machine. WebRTC connections are encrypted end to end. On hosted HTTPS, audio is encrypted in
  transit, but TLS terminates at Cloudflare's edge, not at your Build bridge. Build does not save
  the audio.
- **Other programs on the machine.** Any program on this machine, including your coding agents, can
  use the voice model or block it. A malicious one could pose as the model and hear you. Only use
  voice on a device where you trust everything that runs. A [private socket](#keep-other-accounts-out)
  keeps out other accounts and websites, but not your own programs.
- **Hardware.** An NVIDIA GPU with about 9 GB of free memory. The model took 5 to 6 GB in most of
  our tests and 8.6 GB at its highest.
- **Browser or desktop app.** A current Chromium browser, or a Build desktop app newer than 0.1.4.
  Older desktop apps show "Voice requires a supported Chromium browser and HTTPS connection." Other
  browsers, including Safari on iPhone, have not been tested yet.
- **Bridge.** The machine with the model needs a bridge newer than 0.2.15.

## Set up the model

You need Python 3.10 to 3.14, a C++ compiler and the
[CUDA Toolkit](https://developer.nvidia.com/cuda-downloads). These steps install
[EdgeIn-Omni-2B](https://github.com/EdgeInstant/EdgeIn-Omni-2B) at the versions Build was tested
with. They run code from outside this project, so read it first if that matters to you.

```sh
git clone https://github.com/EdgeInstant/EdgeIn-Omni-2B.git
cd EdgeIn-Omni-2B
git checkout ce60d86f8f25127a1659fc9dfb05f5825c7750f4
python3 -m venv .venv && . .venv/bin/activate
pip install ".[server]" huggingface_hub
hf download EdgeInstant/EdgeIn-Omni-2B-INT8 \
  --revision 985c7d27bdb663719ab23a87a9b0c279714781c3 --local-dir model
edgeinstant-server --bundle ./model --host 127.0.0.1 --port 18611 --channels 1
```

Leave it running. In another terminal, wait until this prints `ok`:

```sh
curl -fsS http://127.0.0.1:18611/readyz
```

**The first start takes several minutes**, because the model compiles code for your GPU. In our test
it took 4 min 23 s, and later starts took about 24 s. Until then Build says the model is still
starting.

## Keep other accounts out

Optional, for Linux with systemd. The port above is open to every account on the machine. This service
gives the model a private network instead, so nothing outside can reach the port, and passes
connections through a socket file only your account can open. Your own programs, including coding
agents, can still open it, and so can an administrator.

**This service hasn't been run with the real model yet**, only with a stand-in server. The model may
need changes to it, for example to find your GPU.

1. Stop the model you started by hand with Ctrl-C. Install `bash` and `socat` from your system's
   packages.
2. Save this as `~/.config/systemd/user/build-voice.service`. Change `WorkingDirectory` if you put
   the model somewhere other than your home folder.

   ```ini
   [Unit]
   Description=Voice model for Build

   [Service]
   WorkingDirectory=%h/EdgeIn-Omni-2B
   PrivateNetwork=yes
   RuntimeDirectory=build-voice
   RuntimeDirectoryMode=0700
   ExecStart=/bin/bash -c '\
     if tail -n +3 /proc/net/dev | grep -qvE "^ *(lo|tunl0|gre0|gretap0|erspan0|ip_vti0|ip6_vti0|sit0|ip6tnl0|ip6gre0):"; then \
       echo "No private network, so the model was not started." >&2; exit 1; fi; \
     socat UNIX-LISTEN:%t/build-voice/m.sock,fork,unlink-early,mode=600 TCP4:127.0.0.1:18611 & \
     .venv/bin/edgeinstant-server --bundle ./model --host 127.0.0.1 --port 18611 --channels 1 & \
     wait -n; exit 1'
   Restart=on-failure

   [Install]
   WantedBy=default.target
   ```
3. Start it, then wait until the last command prints `ok`:

   ```sh
   systemctl --user daemon-reload
   systemctl --user enable --now build-voice.service
   curl -fsS --unix-socket "$XDG_RUNTIME_DIR/build-voice/m.sock" http://localhost/readyz
   ```
4. **Check that the old port no longer answers.** This must fail with "Could not connect":

   ```sh
   curl -fsS http://127.0.0.1:18611/readyz
   ```

   If it prints `ok`, the model you started by hand is still running and open to everyone.
5. Restart the machine, log in, and repeat both checks. **Nobody has tried this with the real model.**
   After a restart it may not find the GPU, because this service can't set up the NVIDIA devices itself.

If the service stops, read `journalctl --user -u build-voice.service`. "No private network, so the
model was not started" means this machine doesn't let your services have one. You can use the port
instead, which every account can reach.

The service doesn't read your shell's startup files. If the log says it can't find `nvcc` or CUDA, add
a line such as `Environment=PATH=/usr/local/cuda/bin:/usr/bin:/bin` under `[Service]`.

## Connect it to Build

1. On the same machine, as the user the bridge runs as, create `~/.build/voice.json`:

   ```sh
   (umask 077 && cat > ~/.build/voice.json) <<'JSON'
   {"enabled": true, "adapter": "edgeinstant", "model": "EdgeIn-Omni-2B-INT8", "port": 18611}
   JSON
   ```

   If you set up the private socket, give `socket` instead of `port`:

   ```sh
   (umask 077 && cat > ~/.build/voice.json) <<JSON
   {"enabled": true, "adapter": "edgeinstant", "model": "EdgeIn-Omni-2B-INT8", "socket": "$XDG_RUNTIME_DIR/build-voice/m.sock"}
   JSON
   ```

   Use one or the other, never both. `socket` is a full path, without `~`. The socket and the folder
   it is in must belong to the user the bridge runs as and be closed to everyone else (modes `600`
   and `700`). Build checks this on every connection, and refuses to connect if it isn't so.

   `model` is the name Build shows: up to 64 letters, digits, spaces, dots, dashes and underscores.
   The file must belong to the user the bridge runs as, be private to them (mode `600`) and not be a
   link. It can't hold any other settings. If something is wrong with it, voice stays off, the rest of
   the bridge works as usual, and `~/.build/log/bridge.err.log` says "Voice is off:
   voice.json was refused."
2. Restart the bridge, which reads the file only when it starts. **A restart ends every agent session
   and terminal on that machine**, so pick a quiet moment, and run this outside Build:

   ```sh
   systemctl --user restart build-bridge.service
   ```

   If you work on Build itself and run the dev bridge, its file is
   `~/.local/state/build-dev/voice.json` and its service is `build-bridge-dev.service`.
3. In Build, open **App settings → Voice agent** and choose the **Device** and **Service**. A
   device's service list shows its last known readiness, including when the device is offline.
4. Review **Permissions** on the same page. Each service keeps its own choices. Use **Copy
   permissions from** if you want to reuse another service's choices. **Always** acts without asking, **Ask** shows you a preview
   to confirm, and **Never** blocks the action. Looking things up and opening pages start as
   **Always**. Everything that changes something starts as **Ask**, because small models sometimes
   act on the wrong thing or without being asked. While looking things up is **Always**, the model is
   given the names of your devices, environments and projects as each session starts.
5. Turn on **Enable experimental voice**. The microphone opens only when you press **Start**.
   A slow microphone, such as some Bluetooth headsets, can still send the last moment of a mute.

## Use it

Press **Start voice** and allow the microphone. The voice controls are in the bottom bar, just left of
the connection indicator, or in a strip at the bottom of the screen on a phone. Use headphones if you
can, so the model does not hear itself.

- **Ask about one place**: "Which environments are on Goblin?", "Which agents are working in Kettle
  Recipes?" Names that repeat are told apart by project and device.
- **Say "this agent"** for the chat you have open: "Send this agent: run the tests." If you open another
  chat before the message goes, voice asks which one you meant.
- **Create a task** without naming a project and it goes in the one you have open. If you open another
  project while asking, voice asks which one you meant. It then says where it filed the task.
- **Interrupt** by talking over the answer.
- **Confirm** a preview by pressing **Continue**. Speaking cancels it. So does opening another
  page or chat, or a change to the selected code or the file list in **Changes**. A notice says so.
  Ask again if you still want it.
- **Answer a question** from a task or an agent after voice has read it to you. Voice says when a new
  one arrives, such as "Task 3 needs a decision", but that isn't the question: ask voice to read it.
  Voice reads the whole message the question came from, and won't answer if it can't read it or it's
  too long to read out. Open those in Build. Your answer ends that question and no other. If somebody
  answered it first, voice says so and doesn't send yours. On a bridge without alerts, one answer ends
  every question waiting on the task, and voice warns you.
- **Give a review verdict** by naming the task and revision, such as "Approve revision 2 of task 57."
  **Always** sends your verdict and any summary you give after checking that the revision is still
  current and open for your verdict. Your pending comments and any summary draft stay in the review.
  Build refuses a new voice verdict while an earlier submission for that revision is still pending.
  Give a reason when rejecting by voice. **Ask** shows the review dialog with your pending comments.
  The dialog also appears if Build has yet to hear you since its last spoken update.
- **Mute** stops sending your microphone. An answer already playing carries on.
- **Hold** stops the voice but keeps listening. It stays quiet until you release it.
- **Push to talk** is in the menu beside the microphone. Nothing is sent unless you hold the button. Start speaking when you hear the sound or see **Talk now**, about half a second after you press.
- **Stop** ends the session and releases the microphone. Agents and tasks it started carry on.

The model handles one session at a time and forgets the conversation when it ends. If you start
it on a second device or tab, Build offers to end the first, but only when both connect over HTTPS. If
either uses WebRTC, the second one just says the voice model is already in use. Stop voice on the
first, then start again.

## When something goes wrong

Click the red warning button beside the voice controls to see what happened and try again.

| Message | What to do |
| --- | --- |
| The voice model is still starting. | Wait until `readyz` prints `ok`, then press **Retry voice**. |
| The voice model is unavailable on the selected device. | The model is not running or not answering. Start it again. With a private socket, also check that the socket and its folder are [closed to everyone else](#connect-it-to-build). The bridge's log says if Build refused the socket. |
| The voice model is already in use. | It may be your own other device or tab, if either connects over WebRTC. Stop voice there, then try again. Otherwise another program or account is using it, or you pressed Start many times in a row. Wait a few seconds and try again. |
| Your other device or tab is using this voice model. | Choose **End the other session and start here**, or stop it there. |
| Voice ended because you started it on another device or tab. | Nothing is wrong. Start again to bring it back here. |
| The voice connection dropped. | Press **Retry voice**. The new session does not remember the old conversation. |
| Microphone access was denied. | Allow the microphone for this site in your browser, then try again. |
| Voice is unavailable until this device reconnects. | Reload the page. |

If a session drops just as it creates a task, check your tasks before asking again. The task may
already be there, and Build shows a notice when it is.

"Voice action outcome unknown. Check before asking again." means Build sent a message, answer, review
verdict or new task, but has not heard whether it arrived. It may still go through. Open the notice to
see where it was going, and look there before you ask again. If the result comes in later, a notice
with the result replaces this one.

### No voice model

A machine without a working `voice.json` runs as normal and logs nothing about voice if there is no
file. In **App settings → Voice agent**, it is listed as "(voice unavailable)" and can't be chosen. If
none of your machines has a model, the page says "Choose a device that has a voice model set up." If
you chose the machine earlier, it says "This device has no voice model that Build can use.", and
**Start voice** can't be pressed.

If you did set up a model there, check `voice.json` and the log, then restart the bridge.

## Turn it off

- **For you:** turn off **Enable experimental voice** in **App settings → Voice agent**.
- **For the machine:** set `"enabled": false` in `voice.json` or delete the file, then restart the
  bridge. Stop the model with Ctrl-C to free the GPU, or with
  `systemctl --user disable --now build-voice.service` if you made it a service.

Turning voice off does not change your tasks, agents or messages.
