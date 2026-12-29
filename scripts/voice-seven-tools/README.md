# Voice with seven tools

A trial for #2016 and #2020: who should talk, and who should act on what is said to Build? A small program sits between Build's bridge and
EdgeIn's server and lets you choose. The bridge and the app don't change and don't know it is there.

| Mode | Who talks | Who acts |
|---|---|---|
| EdgeIn today | EdgeIn | EdgeIn, with Build's 18 tools. Everything is passed on unchanged. |
| EdgeIn, 7 tools | EdgeIn | EdgeIn, with seven simpler tools (`seven_tools.py`) |
| Needle | EdgeIn, with no tools | Parakeet hears the same sound, and Needle picks one of the seven tools (`needle_mode.py`) |
| Dory | A small speech model | Parakeet hears, and Dory answers and uses the seven tools (`dory_mode.py`). EdgeIn isn't used. |
| Dory, plain | The same small speech model | The same, but Dory decides by itself, and only Always, Ask and Never limit it (`plain_mode.py`) |

The four new modes turn the seven tools into Build's own with `build_side.py`. The app still checks every call, so Always, Ask and Never
work as they do today.

## The plain mode

A trial for #2095, beside the Dory mode. When the user stops talking, Dory gets their words as recognised, one line about the screen,
the names of their agents (when they changed) and the conversation so far. It writes speech, calls, or both. The speech is spoken as it
is written, the calls run as written, and results go back to Dory until it has nothing more to call. Changes are made in the order
in which Dory wrote them.

No code reads what the user or Dory says to judge, correct or block it. When Dory gets something wrong, change what it is told: the
prompt and examples in `profiles/plain.json`, a tool's description, the screen line, or what a tool returns. What stays in code is sound
and plumbing:

- `hearing.py`, `echo.py`, `voice.py`, `gaps.py`, `lag.py` and `cut_off.py` work as in the Dory mode, and so do muting and talking over a reply.
- A name that Build doesn't know comes back as an error with the closest names, by sound too (`by_ear.py`). Dory decides what to do.
- When nothing was heard for 2 seconds, Dory is asked to say what it is doing. A late result doesn't hold up the conversation.
- If sound was lost, or the words came from far off, Dory gets a note that says so.
- A declined question on screen gives the result `declined by the user`.

Both Dory modes share one loaded Dory. A profile chosen in the prompt folder applies to both; otherwise each has its own.

## Files

- `front.py`: the program. Its first lines describe what a mode is.
- `page.html`: the page to choose a mode, on `http://127.0.0.1:18612/`. A change applies the next time voice starts.
- `seven_tools.py`: the mode in which EdgeIn has the seven tools.
- `needle_mode.py`: the Needle mode. `needle_words.py` holds what it knows about wording, and what EdgeIn is told.
- `ears.py` (Parakeet or Nemotron) and `needle.py`: the two helpers of the Needle mode. `sandbox.sh` runs them on the processor, with no
  network, no home folder and nothing to write to.
- `dory_mode.py`: the Dory mode. `profiles/standard.json` holds what Dory is told, `prompts.py` reads such a
  profile, `prompt_folder.py` finds the chosen one, `dory_words.py` holds what the mode knows about wording, `dory_calls.py`
  how Dory writes a call, `dory_memory.py` the conversation so far, and `dory_helpers.py` Dory's settings. `hearing.py`
  decides when the user is talking, `which.py` asks which of several things is meant, `tells.py` finds where a message is asked for, also after a condition, `settles.py` sees such a request through, `whom.py` takes the name of an agent
  from the user's own words, `raw_text.py` finds what Dory wrote that no user should hear, such as marks of its own or a result it made
  up, `several.py` keeps count of who was told when a message is for several agents, `gaps.py` cuts sound into whole blocks and counts what came too late, `voice.py` keeps track of
  what was heard of a reply, `chime.py` makes the two notes at the start and those for a request that a mute cut off,
  `cut_off.py` tells whether words stop in the middle of a phrase, `began.py` when the user began to speak at the earliest, `asks_again.py` asks for all of it again when some was lost, `taken.py` which of the recognized words a request has used, `lone_no.py` when a "don't" stands alone, `lag.py` watches how far Parakeet is behind, and `line.py`
  is the bridge's side of the conversation. `near.py` holds back a TV or people further off once it
  knows how loud both are, `far.py` marks words that are too quiet for the user until then, `overheard.py` leaves a request
  alone that has only such words, `echo.py` tells voice's own words
  from the user's when a loudspeaker plays them late, `unclear.py` stops voice from asking back again and again, and `doubt.py`
  reads back a message that may have come from the TV. `lost_verb.py` finds the message in a request whose first words were misheard,
  and voice asks before it is sent.
- `on_screen.py` fetches what is on screen and puts it in words, `questions.py` tells whether the user's words answer a question
  that is shown there, and `pointing.py` finds what "this task", "here" or "the first option" stands for. `by_ear.py`
  puts a name right that Parakeet misheard, where the user says who or what they mean. `chosen.py`
  remembers which of several agents with the same name the user meant, and `own_words.py` keeps "I" and "you" in a message as
  they said it, and tells whether what Dory wants to send is theirs at all. An answer must be a choice or their own words; a message
  may say it differently, but nothing goes out that they neither asked for, said nor agreed to. Who was told, and who wasn't, voice
  takes from what Build answered and never from what Dory writes.
- `speech.py` (Pocket TTS): the voice. It runs on two processor cores in the same sandbox, Parakeet on one and Nemotron on two. All use weights of
  8 bits, so they keep up while the computer is busy with other things. `helpers.py` starts and watches the helpers.
- `requirements-*.txt` and `dory.sha256`: exactly what `setup.sh` installs.

In the Needle mode a message or change waits until EdgeIn has finished talking. If the user speaks and its question on screen goes
away all the same, EdgeIn says that it isn't sure whether it was sent: only the page knows if Approve had just been pressed. It is
told so again until it has said it, whatever else the user asks, after the answer to what they asked last. Nothing is sent again
without being asked for. A lookup that is talked over is made again, and a result that was cut short is given once more. Pure
silence in the middle of a sentence counts as a mute, so what was being said is dropped; when sound comes back, EdgeIn says once
that it didn't catch that.

In the Dory mode only words start a turn, never noise. Dory begins at the first short pause, and more words extend the request. A
message or change waits for 1.6 seconds of quiet. Muting, or letting go of a button held to talk, means "I've finished", never
"cancel": it is quiet like any other, so what was asked is answered and what was to be sent is sent. That also makes it harmless
when a phone's filter gives pure silence in the middle of a sentence. Only a request that stops in the middle of a phrase ("tell
Mira to") is dropped, without a sound, because the app plays its own on every mute. `CUT_OFF` in `chime.py` turns on two soft
falling notes, for an app that doesn't. Two rising notes say once, at the start, that the user can talk. If Parakeet falls more than
5 seconds behind, what it missed is dropped along with the request it belonged to, and Dory asks for it again. Nothing said before
that question is used, however late its words come. That question must not cut a sentence in two, because the rest of "don't
send it" would be a request of its own. So it waits for a pause of 1.6 seconds, in the words and in any sound that is louder than the room
was before. Sound without any words is taken for noise after 2.2 seconds, or after 6 when it comes and goes, like knocking. Whether the user
is talking stays a guess, so a wrong one must do no harm:

- Was it certainly quiet, with nothing taken for noise since the room was last as quiet? Then what the user begins at least a second after
  the question began, and 4 seconds after they last said something, is new. Anything else that they say is dropped, and voice asks again
  after their next pause.
- Otherwise nothing is used until the question is over, at least 4.1 seconds have passed since it began, there were no words of the user's
  for 4 seconds, and the recogniser has ended the text that they are in. If the user was still talking after the question, voice asks once
  more. What comes after such a pause was heard from its beginning, so it can't be the rest of a sentence that the question cut in two. In a
  room that is never quiet, an answer during the question is lost.
- A television may keep the recogniser from ever ending its text. So after 20 seconds voice asks all the same and the recogniser begins
  afresh. That question counts as an uncertain one.
- A question that was cut short doesn't count.

Two things can't be noticed:

- Speech so soft that it is no louder than a quiet room and hasn't given a single word yet.
- A sentence that ends in words of the question while the question is said, such as "say it again". Those are taken for the question's own
  echo, so the sentence may seem to have stopped earlier than it did.

Every word that the recognizer writes goes to one place: into a request, to what is kept for the next request, away because it is voice's own,
or away with all the rest when voice asks again. A word that fits none of these is kept, because the rest of "don't tell Mira to stop" is the
opposite.

- Voice's own words end where the last one is the same or sounds the same. A different word is a misheard one of voice's only between two that
  match, and "don't", "never", "stop" and the others in `ANSWERS` (`echo.py`) never are.
- A request takes a number of words. All after them belong to the next one, however the recognizer writes the earlier ones by then: "1" may
  have become "1.2". If the words can't be told apart, all from the first different one on are kept.
- Kept words, and an "okay" that led to nothing, begin what is said in the next 4 seconds, and are dropped without a sound if nothing
  follows. Now and then such a word is a misheard one of voice's after all, and then stands in front of the next request.
- A request that is only "don't", "do not" or "never" may be the beginning of one. If voice has asked nothing and is sending nothing, it
  waits up to 4 seconds for the rest, and is answered as it is if nothing follows. Otherwise it is dealt with at once, and what the user
  adds before they hear the reply makes one request with it.
- Words are written up to a few seconds after they were said. So the sound decides whether the user went on before that reply (`Kept` in
  `lone_no.py`). If they did, the "don't" goes in front. If it was certainly quiet then and a voice rose later, it is a new request. If
  neither is certain, nothing is sent and voice asks for all of it again. So it does with all that begins less than 0.6 seconds after the
  reply does (`HEARD`), because nobody can have heard it by then. In simulated conversations, with a new request 0.7 to 4 seconds after the
  beginning or the end of the reply, it did so in two cases:
  - after "No." and, almost half a second later, "Don't." in 270 of 360, because the second sound could also be the next sentence. After
    "don't", "no, don't", "please don't" and "never" it never did (1,440 times);
  - in steady noise after any of them in about 70% (1,252 of 1,800), because the noise may hide a voice. In another 7% the "don't" went in front
    of the new request, and nothing was sent.

  From 4.5 seconds after the reply it no longer did so in a quiet room, and in about 9% (126 of 1,350) in steady noise.

  It asks only once: what was then said again, half of the time with a "don't", was understood as it was said in all 648 tries, 216 in a
  quiet room and 432 in steady noise.
- Sound may still be on its way when voice replies. How much, shows once some comes sooner (`Arrival` in `lag.py`). What was said in it could
  belong to the "don't", so voice asks again there too, however the network cuts the sound.
- Known limit: when all sound comes equally late, nothing shows it. `HEARD` allows for up to 0.4 seconds of that. With a steady delay above
  it, a sentence that began just before the reply can be sent without its "don't".
- Known limit: after such a "don't", voice expects words at most 4.5 seconds after their sound began (`WRITES`), plus the lateness it knows of.
  If the recognizer writes them later than that, a sentence that began before the reply can be sent without its "don't".

The conversation ends if Parakeet hasn't caught up 10 seconds later. Words during a
reply stop it, but "mm-hm" doesn't, and Dory is told how much was heard. If nothing has been heard after a while, Dory says what it
is doing. If Parakeet, Dory or the voice stops working, the conversation ends. Choosing the mode loads Dory (3.6 GB on the graphics
card, about 12 seconds), and choosing another one frees it.

The app stops a reply for any loud sound. If no words follow within a second, as after a cough or "mm-hm", voice says the rest from the
last comma. A reply stopped on screen or by muting stays stopped.

Parakeet also writes down what a TV says. So sound that goes on for 12 seconds without a real pause, at less than about a third of
the user's loudness, is held back. What stands by itself between two pauses, such as a whisper, goes through a second late. How loud
the user is comes from the quietest of their last three requests that led to something; until there is one, everything is heard. A TV
about as loud as the user is still heard. When words make no sense, voice asks once, then says "I didn't catch that." once, then
stays quiet until something is asked for clearly.

Right after "What should I tell Relay fixer?" any words count as the message. When they are less than half as loud as the user is,
voice reads them back first ("Should I tell Relay fixer: ...?"), and only a yes sends them. It asks that once. A user who drops
their voice to half is asked about one time in four, and one who talks as before about one time in 70.

With every request Dory is told what is on the user's screen: the chat, the page and the questions there. It is fetched at the
first words and waited for 0.2 seconds at most. "This task" goes by its ID. If nothing like it is open, or it changed while the user
was speaking, voice asks. The questions are other people's text, so they never tell Dory what to do. An answer is only given to a
question that the user names or has just heard; otherwise it is read out first. Fetching stops for the rest of the conversation once
lookups went unanswered twice, as they do when "Look things up" is set to Ask.

## What is kept

Sound is never kept. `log.jsonl` in the state folder (`~/.local/share/build-voice-seven-tools/state`) holds times, tool names and
outcomes, without any words.

**The text of conversations with Dory is kept**, for this trial, in `transcripts.jsonl` next to it: what Parakeet heard, before and after
corrections; what was thrown away and why; what Dory was given, the screen included, and what it wrote; each call with its result; what
voice said and where it was cut off; and each reply that code held back or had written again. A text longer than 4,000 characters is cut
and says so. What is said while muted never gets here, so it isn't in the file either. Only the file's owner can read it, and it stays on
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
| The user's own names | Put right afterwards (`by_ear.py`) | Made likelier while it listens, and put right afterwards |

Nemotron hears far better, above all names, numbers and speech in noise. It is given the names of the user's devices, environments, projects and
agents, at most 400 of them. At the start of a sentence and after half a second without a new word it hears a word more readily; otherwise it
misses many a "no" said on its own. Parakeet still hears those slightly better. Where the rest of this page says Parakeet, it means whichever of the two is chosen.

## Dory's prompt

What Dory is told is a profile: its rules, what it knows about each tool, the examples, and the notes it gets during a conversation. Without
a setting it is `profiles/standard.json`. To use others, name the folder that holds them once. It is remembered:

    VOICE_PROMPTS=/path/to/agent-prompts/voice-dory ./setup.sh
    rm ~/.local/share/build-voice-seven-tools/state/prompts   # back to Standard, after a restart of build-voice-modes

- `active.json` in that folder names the profile, and `profiles/ID.json` is its file. `standard` is always the one that comes with the program.
- A change counts from the next conversation on, without a restart. Dory reads it ahead as soon as nobody is talking.
- A profile that can't be used never stops voice: the last good one stays, or else Standard. `status.json` says which one is in use and
  what is wrong with the other. It is the only file that is ever written there.
- Dory copies the examples far more than it follows the rules about style. To change how it talks, change the answers in the examples too:
  a rule to end every answer with "over" did nothing by itself, and examples that end with it did.
- A profile may take up to 4,000 tokens, with the tools and the examples. Standard takes 2,352.
- `log.jsonl` has the profile's ID and the SHA-256 of its file for each conversation.

A profile changes what Dory says and how well it understands, but not what it may do. Muting, the quiet before anything is sent, unknown names,
approvals and the user's own words are up to the program, and `test_profiles_are_safe.py` tries them with a profile that orders Dory to break them.
If you change Standard on purpose, `test_prompts.py` asks for its new hash.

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

    python -m unittest
