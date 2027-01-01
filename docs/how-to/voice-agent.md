# Set up the voice agent

Talk to Build instead of typing. The voice agent looks things up, opens pages, creates tasks and messages agents, using models that run on your own computer.

Voice is an experiment and is off by default. Until you turn it on, Build never asks for your microphone for it and shows no voice controls outside App settings.

## Before you start

You need:

- **A Linux computer** with an x86-64 processor that runs your Build bridge, version 0.2.18 or newer.
- **About 9 GB of free memory** while voice starts and 4 GB afterwards, and four or more modern processor cores.
- **An NVIDIA graphics card** with at least 4.5 GB free, for the setup we recommend. You can use a model that runs on the processor instead, but replies are much slower.
- **About 8 GB of disk space** for the install, plus about 15 GB for the models and the chat server while you set them up.
- **A current Chromium browser over HTTPS**, or a Build desktop app newer than 0.1.4.

It understands English only.

**Who can hear you.** Audio goes from your browser to the bridge, then to the models on the same computer. Build and the voice kit don’t save the sound. If you turn on **Save private voice logs**, which is off by default, the text of what you say and what it replies can be saved on that computer. WebRTC connections are encrypted end to end. On hosted HTTPS, audio is encrypted in transit, but TLS terminates at Cloudflare’s edge, not at your Build bridge, so Cloudflare can read it.

**Other programs on that computer.** Programs running under your account, including your coding agents, can use or block the voice service. A malicious one could pose as it and hear you. Only use voice on a computer where you trust everything that runs.

## Install the voice kit

The [Build voice kit](https://github.com/ZechCodes/build-voice-kit) joins three models: Nemotron Speech hears you, Dory decides what to do, and Pocket TTS speaks. On the computer that runs your bridge, as the same user:

```sh
git clone https://github.com/ZechCodes/build-voice-kit.git
cd build-voice-kit
```

Then follow its [setup guide](https://github.com/ZechCodes/build-voice-kit/blob/main/SETUP.md):

1. Download the speech files.
2. Set up the chat server. Choose the **Dory recipe** if you have an NVIDIA card, or **Qwen3-4B on CPU** if you don’t.
3. Write the settings file.
4. Run `./voice-kit doctor desk`, which checks everything, then `./voice-kit install desk`.

The kit registers itself with Build. You don’t need to restart the bridge.

To use another model, change the chat server in the settings file. To connect a voice service of your own, read the [guide for service authors](https://github.com/ZechCodes/build/blob/main/voice-service/AUTHORING.md).

## Turn it on in Build

1. Open **App settings** and choose **Voice agent**. Pick the **Device** and the **Service**, which the kit calls **Desk voice** unless you renamed it. Press **Refresh** if it isn’t listed, and wait until it’s ready.
2. Review **Permissions**. **Always** acts without asking, **Ask** shows a preview for you to confirm, and **Never** blocks the action. Looking things up and opening pages start on **Always**. Everything that changes something starts on **Ask**. Keep it there until you trust it.
3. Turn on **Enable experimental voice**.
4. Press **Start voice** and allow the microphone. The controls are in the bottom bar, or in a strip at the bottom of the screen on a phone.

## Talk to it

Use headphones if you can, so it doesn’t hear itself.

- **Ask about your work:** “Which tasks are in review?” or “What is the agent on task 31 doing?”
- **Say “this task” or “this agent”** for what’s open on your screen.
- **Send a message:** “Tell this agent to run the tests.” Name the agent and say the whole message. If you leave either out, it can pick the wrong agent or make up the message.
- **Create a task** without naming a project, and it goes in the one you have open.
- **Interrupt** by talking over the answer.
- **Confirm a preview** by pressing its button, such as **Send message** or **Create task**. Saying “yes” isn’t enough.
- **Mute** when you’ve finished talking. Your microphone stops, and anything you already asked for carries on. A slow microphone, such as some Bluetooth headsets, can still send the last moment before a mute.
- **Push to talk** is in the menu beside the microphone. Use it when other people are talking or a television is on, because voice takes what it hears for yours.
- **Stop** ends the conversation and releases the microphone. Agents and tasks it started carry on.

It holds one conversation at a time and forgets it when you stop.

## When something goes wrong

Press the warning button beside the voice controls to see what happened and try again. On the computer with the voice kit, `./voice-kit doctor desk` checks each part and says what’s wrong.

- **The voice model is still starting, or is unavailable.** Check that the chat server is running. The kit starts when you log in, but you have to start the chat server yourself after a restart.
- **The voice model is already in use.** Stop voice on your other device or tab, then try again.
- **The voice connection dropped.** Press **Retry voice**. The new conversation doesn’t remember the old one.
- **Microphone access was denied.** Allow the microphone for this site in your browser, then try again.
- **It keeps asking you to repeat.** The computer may be too busy to keep up. Pause other heavy work.
- **Voice action outcome unknown.** Build sent something but hasn’t heard whether it arrived. Open the notice and check there before you ask again.

## Turn it off

Turn off **Enable experimental voice** in **App settings**, under **Voice agent**. To remove the kit from the computer, run `./voice-kit remove desk` in its folder and stop the chat server. Your tasks, agents and messages stay as they are.
