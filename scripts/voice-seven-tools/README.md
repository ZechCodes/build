# Voice with seven tools

A trial for #2016 and #2020: who should talk, and who should act on what is said to Build? A small program sits between Build's bridge and
EdgeIn's server and lets you choose. The bridge and the app don't change and don't know it is there.

| Mode | Who talks | Who acts |
|---|---|---|
| EdgeIn today | EdgeIn | EdgeIn, with Build's 18 tools. Everything is passed on unchanged. |
| EdgeIn, 7 tools | EdgeIn | EdgeIn, with seven simpler tools (`seven_tools.py`) |
| Needle | EdgeIn, with no tools | Parakeet hears the same sound, and Needle picks one of the seven tools (`needle_mode.py`) |
| Dory | A small speech model | Parakeet hears, and Dory answers and uses the tools (`plain_mode.py`). EdgeIn isn't used. |

The three new modes turn their tools into Build's own with `build_side.py`. The app still checks every call, so Always, Ask and Never
work as they do today.

## The Dory mode

When the user stops talking, Dory gets their words as recognised, one line about the screen, the names of their agents (when they changed)
and the conversation so far. It writes speech, calls, or both. The speech is spoken as it is written, the calls run as written, and
results go back to Dory until it has nothing more to call. Changes are made in the order in which Dory wrote them.

No code reads what the user or Dory says to judge, correct or block it. When Dory gets something wrong, change what it is told: the
prompt and examples in `profiles/plain.json`, a tool's description, the screen line, or what a tool returns. What stays in code is sound
and plumbing:

- **Turns.** Only words start a turn, never noise. Dory begins at the first short pause, and more words extend the request. A message or
  change waits for 1.6 seconds of quiet. If the user talks again before it is sent, it isn't sent, and Dory is told.
- **Muting,** or letting go of a button held to talk, means "I've finished", never "cancel": it is quiet like any other, so what was asked
  is answered and what was to be sent is sent. That also makes it harmless when a phone's filter gives pure silence in the middle of a
  sentence. Only a request that stops in the middle of a phrase ("tell Mira to") is dropped, without a sound, because the app plays its own
  on every mute. `CUT_OFF` in `chime.py` turns on two soft falling notes, for an app that doesn't.
- **Talking over a reply** stops it, but "mm-hm" doesn't, and Dory is told how much was heard. The app stops a reply for any loud sound. If
  no words follow within a second, as after a cough, voice says the rest from the last comma. A reply stopped on screen or by muting stays
  stopped.
- **Its own voice,** when a loudspeaker plays it back, isn't taken for the user's (`echo.py`).
- **The screen.** With every request Dory is told what the user sees: the chat, the page and the questions there. It is fetched at the
  first words and waited for 0.2 seconds at most. All of it is other people's text, so it never tells Dory what to do. Fetching stops for
  the rest of the conversation once lookups went unanswered twice, as they do when "Look things up" is set to Ask.
- **Names.** One that Build doesn't know comes back as an error with the closest names, by sound too (`by_ear.py`). Dory decides what to do.
- **Notes to Dory.** Words that the recogniser wasn't sure of are named in front of the request (`UNSURE` in `hearing.py`). So it says when
  the user was much quieter than usual, because then it may be a television or somebody else (`distance.py`). No code acts on either.
- **Lost sound.** If Parakeet falls more than 5 seconds behind, what it missed is dropped. Dory gets the words around the gap and a note
  that some are missing. The conversation ends if Parakeet hasn't caught up 10 seconds later.
- **Waiting.** When nothing was heard for a while, Dory is asked to say what it is doing. A late result doesn't hold up the conversation.
- **A declined question** on screen gives the result `declined by the user`.

Two rising notes say once, at the start, that the user can talk. If Parakeet, Dory or the voice stops working, the conversation ends.
Choosing the mode loads Dory (3.6 GB on the graphics card, about 12 seconds), and choosing another one frees it.

## Files

Everything the Dory mode needs is in `voice-kit/service`, which can also be installed without this trial (see `voice-kit/README.md`).
There is one copy of it: `shared.py` finds it when the trial runs from the sources, and `setup.sh` copies both folders into one. So a
fix there reaches both. Files without a folder below are in this one.

- `front.py`: the program. Its first lines describe what a mode is.
- `page.html`: the page to choose a mode, on `http://127.0.0.1:18612/`. A change applies the next time voice starts.
- `seven_tools.py`: the mode in which EdgeIn has the seven tools.
- `needle_mode.py`: the Needle mode. `needle_words.py` holds what it knows about wording, and what EdgeIn is told.
- `own_dory.py` starts Dory for the Dory mode, with `serve-dory.sh`, and stops it.
- `transcript.py` keeps the text of conversations.
- `requirements-*.txt` and `dory.sha256`: exactly what `setup.sh` installs. `voice-kit/locks` has shorter lists for the service on its own.

In `voice-kit/service`:

- `ears.py` (Parakeet or Nemotron): what hears. `sandbox.sh` runs it on the processor, with no network, no home folder and nothing to
  write to. `needle.py` of this folder runs in the same way.
- `plain_mode.py`: the Dory mode. `profiles/plain.json` holds what Dory is told, `prompts.py` reads such a profile, `prompt_folder.py`
  finds the chosen one, `dory_words.py` says the tools and their results in words, `dory_calls.py` how Dory writes a call,
  `dory_memory.py` the conversation so far, and `dory_helpers.py` finds Dory's server. `raw_text.py` finds what Dory wrote that no user
  should hear, such as marks of its own or a result it made up.
- `hearing.py` decides when the user is talking, `loudness.py` how loud they are, and `distance.py` whether that is much quieter than
  usual. `taken.py` tells which of the recognised words a request has used, `cut_off.py` whether words stop in the middle of a phrase,
  `echo.py` voice's own words from the user's, and `lag.py` how far Parakeet is behind.
- `voice.py` keeps track of what was heard of a reply, `carry_on.py` says the rest after a noise, `gaps.py` cuts sound into whole blocks
  and counts what came too late, `chime.py` makes the notes, and `line.py` is the bridge's side of the conversation.
- `build_side.py` turns the tools into Build's own, `on_screen.py` fetches what is on screen and puts it in words, `questions.py` does so
  for the questions there, and `by_ear.py` finds names that sound like the one that was heard.
- `speech.py` (Pocket TTS): the voice. It runs on two processor cores in the same sandbox, Parakeet on one and Nemotron on two. All use weights of
  8 bits, so they keep up while the computer is busy with other things. `helpers.py` starts and watches the helpers.

In the Needle mode a message or change waits until EdgeIn has finished talking. If the user speaks and its question on screen goes
away all the same, EdgeIn says that it isn't sure whether it was sent: only the page knows if Approve had just been pressed. It is
told so again until it has said it, whatever else the user asks, after the answer to what they asked last. Nothing is sent again
without being asked for. A lookup that is talked over is made again, and a result that was cut short is given once more. Pure
silence in the middle of a sentence counts as a mute, so what was being said is dropped; when sound comes back, EdgeIn says once
that it didn't catch that.

## What is kept

Sound is never kept. `log.jsonl` in the state folder (`~/.local/share/build-voice-seven-tools/state`) holds times, tool names and
outcomes, without any words.

**The text of conversations with Dory is kept**, for this trial, in `transcripts.jsonl` next to it: what Parakeet heard; what was thrown
away and why; what Dory was given, the screen included, and what it wrote; each call with its result; and what voice said and where it was
cut off. A text longer than 4,000 characters is cut and says so. What is said while muted never gets here, so it isn't in the file either. Only the file's owner can read it, and it stays on
this computer. At 20 MB a new file is begun, and the last three are kept (`transcripts.1.jsonl` is older, `transcripts.2.jsonl` the oldest).

    ~/.local/share/build-voice-seven-tools/program/conversation [N]     # prints the latest conversation, or N as in log.jsonl
    echo off > ~/.local/share/build-voice-seven-tools/state/transcripts # turns it off from the next conversation on; "on" turns it on again
    rm ~/.local/share/build-voice-seven-tools/state/transcripts*.jsonl  # deletes all of it, at any time

`devices.txt` there holds the names of the user's devices, environments and projects from the last conversation, also only for the owner.
With it Dory has read them before the first conversation after a restart, which answers about 3 s sooner. It may be deleted at any time.

Each line of a transcript is one JSON object with `at` (seconds since 1970), `conversation` (the number in `log.jsonl`) and `event`. For trying another
model, `given` is what the model was told for each request, `wrote` its own words and calls, and `result` what each call gave. The other
modes have only the log's lines here.

## Setting up, switching over and going back

    ./setup.sh          # about 11 GB in ~/.local/share/build-voice-seven-tools; about a minute; doesn't touch the live voice
    ./switch-over.sh    # EdgeIn restarts, about half a minute; the bridge doesn't
    ./go-back.sh        # as it was before; EdgeIn restarts again

Both refuse while somebody is talking. If EdgeIn or the program doesn't answer after switching over, it goes back by itself. The mode
is "EdgeIn today" until another is chosen, and the choice is kept. After a restart of the computer, run `switch-over.sh` again.

The voice lab's own files stay as they are. `switch-over.sh` stops `build-voice-lab` and starts `build-voice-model` (the same model in
the same sandbox, without its port) and `build-voice-modes` (the program, with the port). They run from the copy that `setup.sh` made.
After a change here, run `setup.sh`, then `systemctl --user restart build-voice-modes` when nobody is talking.

## What voice listens with

The Dory and Needle modes hear with Parakeet unless `ears` in the state folder names the other model:

    echo nemotron > ~/.local/share/build-voice-seven-tools/state/ears    # `parakeet` goes back
    systemctl --user restart build-voice-modes                           # when nobody is talking

| | Parakeet | Nemotron |
|---|---|---|
| Size | 120 million weights | 600 million |
| Ready after | about 14 s | about 30 s, or 45 s while the computer is busy |
| Memory while running (at most, while it loads) | 0.9 GB (1.6) | 1.5 GB (5.5, and 2.5 on top for the unpacked file) |
| Processor cores while somebody talks | 0.3 | 1.8, on three threads |
| End of a sentence | It says so itself, or a short pause | A short pause |
| The user's own names | Compared afterwards (`by_ear.py`) | Made likelier while it listens, and compared afterwards |

Nemotron hears far better, above all names, numbers and speech in noise. It is given the names of the user's devices, environments, projects and
agents, at most 400 of them. At the start of a sentence and after half a second without a new word it hears a word more readily; otherwise it
misses many a "no" said on its own. Parakeet still hears those slightly better. Where the rest of this page says Parakeet, it means whichever of the two is chosen.

## Dory's prompt

What Dory is told is a profile: its rules, what it knows about each tool, the examples, and the notes it gets during a conversation. Without
a setting it is `profiles/plain.json`. To use others, name the folder that holds them once. It is remembered:

    VOICE_PROMPTS=/path/to/agent-prompts/voice-dory ./setup.sh
    rm ~/.local/share/build-voice-seven-tools/state/prompts   # back to that one, after a restart of build-voice-modes

- `active.json` in that folder names the profile, and `profiles/ID.json` is its file. The ID `standard` always means the one that comes with the program.
- A change counts from the next conversation on, without a restart. Dory reads it ahead as soon as nobody is talking.
- A profile that can't be used never stops voice: the last good one stays, or else the one that comes with the program. `status.json` says which one is in use and
  what is wrong with the other. It is the only file that is ever written there.
- Dory copies the examples far more than it follows the rules about style. To change how it talks, change the answers in the examples too:
  a rule to end every answer with "over" did nothing by itself, and examples that end with it did.
- A profile may take up to 4,000 tokens, with the tools and the examples.
- `log.jsonl` has the profile's ID and the SHA-256 of its file for each conversation.

What Dory may do isn't up to a profile. Always, Ask and Never are Build's, and so are muting and the quiet before anything is sent.

## Dory and its llama.cpp

`setup.sh` copies them from `~/.cache/build-voice-seven-tools/dory`, or from the folder in `DORY_FROM`, and checks them against
`dory.sha256`. The folder holds `dory.gguf` and `lib/`, and they were made like this:

- **llama.cpp**, commit `c7a2009584dce855eb7dece379010e89f1ceb521` of the branch `nemotron-academia` in
  `github.com/shan18/llama.cpp` (pull request 32766 of llama.cpp), built with `-DCMAKE_BUILD_TYPE=Release -DGGML_CUDA=ON` and CUDA 12.
  `lib/` is `llama-server` with its libraries and CUDA's `libcudart`, `libcublas` and `libcublasLt`.
- **Dory**: `NVIDIA-Nemotron-Labs-Dory2.0-4B-BF16.gguf` from `huggingface.co/nvidia/NVIDIA-Nemotron-Labs-Dory2.0-4B-GGUF`, revision
  `a08b6fd522cfca5b2a5d63cb075073da944125c9` (sha256 `9cbc59e3100d768affe4372fb0cc5cbc2ed28c3e19529171aadd254f344ccd17`), made
  smaller with `llama-quantize BF16.gguf dory.gguf Q5_K_M 6`.

On 28 requests the 5-bit model chose as well as the 8-bit one (27 right) and was a little faster. With one loop instead of two, only
22 were right.

## Licences

| What | Licence |
|---|---|
| Dory 2.0 4B | OpenMDW 1.1 (`openmdw.ai/license/1-1`) |
| llama.cpp | MIT |
| Parakeet (`nvidia/parakeet_realtime_eou_120m-v1`) | NVIDIA Open Model License Agreement, as below |
| Nemotron (`nvidia/nemotron-speech-streaming-en-0.6b`, revision `ebe59e5a`) | NVIDIA Open Model License Agreement, 24 October 2025 (`nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license`) |
| Pocket TTS, the program | MIT |
| Pocket TTS, the model | CC BY 4.0. Its page forbids some uses, such as imitating a real person without their consent. |
| The voice "Alba", by Alba MacKenna | CC BY 4.0 |

NVIDIA's model licence allows commercial use ("Models are commercially usable"), and passing a model on, changed or not, with a copy of the licence and
a "Notice" file that says "Licensed by NVIDIA Corporation under the NVIDIA Open Model License". It ends for whoever sues over the model for breach of
copyright or patents, or takes out its safety limits without putting in similar ones.

Before any of this goes out with Build, CUDA's libraries need a look too: NVIDIA's own licence covers them.

## Trying it without touching the live voice

    PYTHON front.py --upstream EDGE_SOCKET --state FOLDER --port 18631 --page-port 18632

`PYTHON` is `~/.local/share/build-voice-seven-tools/needle/bin/python` after `setup.sh`, or any other with `aiohttp` 3.14.5. Point a test bridge at port 18631. EdgeIn holds one conversation at a time, so first check that
nobody is talking: `ss -Htn state established '( sport = :18611 )'` prints nothing.

## Tests

    python -m unittest                                 # in this folder, for the trial
    cd ../../voice-kit/service && python -m unittest   # for the Dory mode
