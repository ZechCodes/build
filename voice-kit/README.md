# voice-kit

A voice service for Build that runs on your own computer: you talk, it answers aloud, and it uses Build's tools with the permissions that
you gave it. Nemotron hears, Dory thinks, and Pocket speaks. You supply these models and the chat server for Dory. This folder has only
our own code and a list of the packages that it needs.

**To set it up, read [SETUP.md](SETUP.md).** To see where each file came from, read [FILES.md](FILES.md).

## What it does and doesn't do

- It takes one conversation at a time from Build's bridge on the same computer, over a private socket (or a port of `127.0.0.1`), as
  EdgeInstant does: a WebSocket on `/v1/realtime`, and `/readyz`.
- It uses no network. The parts that hear and speak run in a sandbox with no network, no home folder and no graphics card. The program in front of
  them sees its own files, yours that you named, and the chat server.
- It keeps no sound and no words. Its log has times, tool names and outcomes.
- It never decides what is allowed: Build checks each call, and shows you what needs your approval.
- It never downloads or changes a model, the chat server, llama.cpp or CUDA.
- It never changes, stops or deletes what it didn't make. The service says its name when it is asked, and the installer leaves everything
  else at that address alone. A unit or registration that somebody replaced stays as it is, and so does any file of yours.
- What you had begun to say before it answered your "don't" is never carried out without that "don't", as long as your sound comes no more
  than 0.4 seconds late all the time and your words are written within 4.5 seconds. Where it can't tell, it does nothing and asks for all of it again. SETUP.md says when that happens, and
  how often ("Your computer"). Once it has answered, the "don't" is dealt with: a sentence that you begin after that is a new request and can
  be carried out.
- No command interrupts a conversation, and a version that works goes only when another one is known to work, or when you remove the service.

## Folders

| | |
|---|---|
| `voice-kit` | the command, and `installer/`, its parts. It needs only Python, `uv`, `bwrap` and systemd. |
| `service/` | the program that is installed. `serve.py` begins it, and `dory_mode.py` holds a conversation. Where the code says Parakeet, it means whichever model hears: here Nemotron. |
| `service/profiles/standard.json` | what Dory is told. A user's own file can take its place. |
| `locks/` | every Python package with its exact version and checksum. `sizes.json` says how large they are. |
| `VERSION` | goes up with each change that users should get. |

## One copy of the code for two programs

The voice program that Build's own trial runs (`scripts/voice-seven-tools`) uses the same `service/` folder. Nothing was copied:

- From the sources, the trial's `shared.py` puts `service/` on Python's path. Its `setup.sh` copies the files it needs from both folders into one.
- voice-kit installs `service/` without the tests.
- `serve.py`, `kit_helpers.py` and `one_profile.py` are for the service on its own, and the trial doesn't use them. The trial has its own front, its page to choose a
  mode, its way to start Dory, and its record of conversations. The service has none of these.

So a fix in `service/` reaches both: run the tests of both, then `setup.sh` for the trial and `voice-kit update` for the service. If the trial
needs a new file, name it in `setup.sh` too; a test fails otherwise. When this folder moves to a repository of its own, the trial
has to take `service/` from a fixed version of it.

## Tests

    python -m unittest discover -s voice-kit                      # the installer, with stand-ins for uv, systemd and the service
    cd voice-kit/service && python -m unittest                    # the service, with a stand-in for each model

`test_careful.py` has the installs and updates that go wrong half-way, and the files and services of others. `test_setup_notes.py` runs the
commands in SETUP.md for a made-up user.

The service's tests need the packages in `locks/front.txt`. A few also need an environment of `locks/ears.txt` or `locks/speech.txt`, and are
skipped without it. `test_recovery.py` has the two tests for what must not go wrong: a request after a spoken update is an ordinary one
again, and when sound was lost, the words around the gap never change anything ("don't" may have been in it).
`test_one_text.py` and `test_beside_echo.py` make sure that no request begins behind a word of the user's that was dropped, neither when voice
asks again nor when its own voice comes back through a loudspeaker.
`test_every_word.py` gives every word that the user says a place to end up: in a request, or voice has asked for all of it again.
`test_lone_no.py` hesitates after "don't": the rest is never a request without it, unless it began after voice's answer. In `test_uneven.py`
the network cuts the same sound into frames of any size, which come on time, late or many at once, or all equally late.

## Changing a package

Change the version in the list in `locks/` with the checksum of its wheel for Python 3.12 and x86-64, and put the new sizes in `sizes.json`.
Each package is named with its checksum, and nothing is chosen while installing. `ears-cpu.txt` and `speech-cpu.txt` are PyTorch without CUDA.
