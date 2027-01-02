# Talk to your coding agents

Build now has an experimental voice agent. Ask what your agents are doing, send one a message or file a task, all out loud. The speech and chat models run on your own computer.

Coding agents leave you with a lot of short jobs. One has a question. Another has finished, and a third went off in the wrong direction. Each needs a sentence from you, and you have to find the right screen before you can type it.

So we made Build something you can talk to:

- “Which tasks are in review?”
- “What did the agent on the login page say?”
- “Tell that agent to keep the old menu.”
- “File a task to fix the broken link in the footer.”

It looks things up, opens pages, creates and assigns tasks, messages agents, answers their questions and gives review verdicts. It knows what’s on your screen, so “this task” means the one you have open. You can talk over it, and it stops to listen.

## Three small models

Our first version used one model that took in sound and gave back sound. We couldn’t rely on it, and when it got something wrong, we couldn’t easily tell whether it had misheard or misunderstood.

The version we use now splits the work in three:

1. **Hearing:** [Nemotron Speech](https://huggingface.co/nvidia/nemotron-speech-streaming-en-0.6b) turns your words into text as you speak, on the processor.
2. **Thinking:** [Dory](https://huggingface.co/nvidia/NVIDIA-Nemotron-Labs-Dory2.0-4B-GGUF) reads that text, decides what to do and writes the reply. It’s a 4-billion-parameter model that takes about 3.6 GB on an NVIDIA graphics card.
3. **Speaking:** [Pocket TTS](https://huggingface.co/kyutai/pocket-tts-without-voice-cloning) reads the reply aloud, also on the processor.

There’s plain text between each step. We can read what it heard, see which action it chose and fix the part that went wrong. You can also replace one model and keep the others.

In our logs, you typically hear the start of an answer about 2.6 seconds after you stop talking. Nine times out of ten it takes less than 5 seconds. Most of those were scripted test conversations, on a 16-core Threadripper 2950X with an RTX 4060 Ti.

## We took the guardrails out

Small models make mistakes, and our first answer was code that looked for them. We had checks for promises it hadn’t kept, names it might have got wrong, and whether you’d really asked for what it was about to do. There were about 25 files of this. In one real conversation, a check took a correct answer and turned it into a confused loop.

We deleted the checks that second-guessed it. Now, when the agent gets something wrong, we change what it’s told. We describe a tool better, give it more context or show it an example. Examples have worked better than rules.

One thing stands between the model and your work, and you control it. Each kind of action is set to **Always**, **Ask** or **Never**. Looking things up and opening pages start on **Always**. Everything that changes something starts on **Ask**, which shows you exactly what will happen and waits for your click. Build enforces that, whatever the model says.

## Where your voice goes

The models run on your computer, with no speech service in the cloud. Audio travels from your browser to the computer running Build’s bridge, and the sound is never saved.

How private that trip is depends on your connection. WebRTC encrypts it from end to end. Build’s hosted HTTPS uses a Cloudflare tunnel. Cloudflare tunnels encrypt traffic in transit, but TLS terminates at Cloudflare’s edge, not at your Build bridge.

Muting stops your microphone, and work you’ve already asked for carries on. Some slow microphones, such as Bluetooth headsets, can still send the last moment before a mute.

## What to expect

This is an experiment, and it’s off until you set it up.

- It understands English only, and holds one conversation at a time.
- The ready-made version needs a Linux computer with an x86-64 processor and about 9 GB of free memory while it starts. For Dory, add an NVIDIA card with at least 4.5 GB free.
- It can pick the wrong agent when you say “tell them”, so keep messages on **Ask** and read the preview.
- It can hear a television or someone else in the room and take their words for yours. Mute it, or use push to talk.

## Try it, or swap the parts

The [voice kit is on GitHub](https://github.com/ZechCodes/build-voice-kit) under the Apache 2.0 license. It includes the installer, the prompt and the code that joins the models together. You download the models from their makers, under their own terms.

You don’t have to use ours. The thinking step can be any local server that supports the Chat Completions API and tool calls. Qwen3-4B works without a graphics card, but it’s slow: in one test, a request took over half a minute to reach the approval step. If you’d rather write the whole thing yourself, [the connection to Build is documented](https://github.com/ZechCodes/build/blob/main/voice-service/AUTHORING.md) and comes with a tool to test your service.

To get started, follow [Set up the voice agent](/docs/voice-agent). If you make it better, [tell us on GitHub](https://github.com/ZechCodes/build-voice-kit/issues).
