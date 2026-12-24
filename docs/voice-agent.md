# Voice agent (experimental)

Talk to Build instead of typing. The voice agent can look up tasks and agents, open pages, create
tasks and message agents, and it can tell you when work finishes. The model runs on one of your own
machines, next to the bridge.

Voice is an experiment. It is available only in the dev channel of the app.

## Before you start

- **Licence.** The model's weights are [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/),
  so you may use them for **noncommercial purposes only**. The model's code is Apache 2.0.
- **Who can hear you.** Audio goes from your browser to the bridge, then to the model on the same
  machine. WebRTC connections are encrypted end to end. Hosted HTTPS passes through Cloudflare,
  which can read the audio and everything else on that connection. Build does not save the audio.
- **Other programs on the machine.** The model's port has no password. Any program on that machine,
  including your coding agents, can connect to it or take its place. Use a machine you trust.
- **Hardware.** An NVIDIA GPU with about 9 GB of free memory. The model took 5 to 6 GB in most of
  our tests and 8.6 GB at its highest.
- **Browser.** A current Chromium browser. Other browsers, including Safari on iPhone, have not been
  tested yet.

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

## Connect it to Build

1. On the same machine, create `voice.json` in the bridge's state folder. For the dev bridge that is
   `~/.local/state/build-dev`.

   ```sh
   (umask 077 && cat > ~/.local/state/build-dev/voice.json) <<'JSON'
   {"enabled": true, "adapter": "edgeinstant", "model": "EdgeIn-Omni-2B-INT8", "port": 18611}
   JSON
   ```

   `model` is the name Build shows. The file must belong to the user the bridge runs as and be
   private to them (mode `600`). The bridge ignores a file with a mistake in it, and voice stays off.
2. Restart the bridge, which reads the file only when it starts. **A restart ends every agent session
   and terminal on that machine**, so pick a quiet moment, and run this outside Build:

   ```sh
   systemctl --user restart build-bridge-dev.service
   ```
3. In Build, open **App settings → Voice agent**. Turn on **Enable experimental voice**, then choose
   the **Inference device** and its model.
4. Check **Permissions** on the same page. **Always** acts without asking, **Ask** shows you a preview
   to confirm, and **Never** blocks the action. Looking things up, opening pages and creating tasks
   start as **Always**. The others start as **Ask**. While looking things up is **Always**, the model is
   given the names of your devices, environments and projects as each session starts.

## Use it

Press **Start voice** and allow the microphone. The voice controls are in the toolbar, or in a strip at
the bottom of the screen on a phone. Use headphones if you can, so the model does not hear itself.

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
- **Mute** stops sending your microphone. An answer already playing carries on.
- **Hold** stops the voice but keeps listening. It stays quiet until you release it.
- **Push to talk** is in the menu beside the microphone. Nothing is sent unless you hold the button.
- **Stop** ends the session and releases the microphone. Agents and tasks it started carry on.

The model handles one session at a time and forgets the conversation when it ends. If you start
it on a second device or tab, Build offers to end the first, but only when both connect over HTTPS. If
either uses WebRTC, the second one just says the voice model is already in use. Stop voice on the
first, then start again.

## When something goes wrong

Click the red alert button beside the voice controls to see what happened and try again.

| Message | What to do |
| --- | --- |
| The voice model is still starting. | Wait until `readyz` prints `ok`, then press **Retry voice**. |
| The voice model is unavailable on the selected device. | The model is not running or not answering. Start it again. |
| The voice model is already in use. | It may be your own other device or tab, if either connects over WebRTC. Stop voice there, then try again. Otherwise another program or account is using it, or you pressed Start many times in a row. Wait a few seconds and try again. |
| Your other device or tab is using this voice model. | Choose **End the other session and start here**, or stop it there. |
| Voice ended because you started it on another device or tab. | Nothing is wrong. Start again to bring it back here. |
| The voice connection dropped. | Press **Retry voice**. The new session does not remember the old conversation. |
| Microphone access was denied. | Allow the microphone for this site in your browser, then try again. |
| Voice is unavailable until this device reconnects. | Reload the page. |

If a session drops just as it creates a task, check your tasks before asking again. The task may
already be there, and Build shows a notice when it is.

If the settings page says the device has no voice model, check `voice.json`, then restart the bridge.

## Turn it off

- **For you:** turn off **Enable experimental voice** in **App settings → Voice agent**.
- **For the machine:** set `"enabled": false` in `voice.json` or delete the file, then restart the
  bridge. Stop the model with Ctrl-C to free the GPU.

Turning voice off does not change your tasks, agents or messages.
