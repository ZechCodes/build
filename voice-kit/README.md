# voice-kit

A voice service for Build that runs on your own computer: you talk, it answers aloud, and it uses Build's tools with the permissions that
you gave it. Nemotron hears and Pocket speaks. You supply the speech models and a local Chat Completions server. Dory is an optional recipe. This folder has only
our own code and a list of the packages that it needs.

The kit’s own code is licensed under [Apache-2.0](LICENSE). The models and packages have their own licences.

**To set it up, read [SETUP.md](SETUP.md).** To see where each file came from, read [FILES.md](FILES.md).

## What it does and doesn't do

- It takes one conversation at a time from Build's bridge on the same computer, over a private socket or a port of `127.0.0.1`.
  Native chat uses Build voice service v1. Dory also supports EdgeInstant. See [the settings](SETUP.md#the-settings-file).
- The parts that hear and speak run in a sandbox with no network, no home folder and no graphics card. The program in front
  of them connects to Build and the chat server locally. See the setup guide for the app-to-bridge audio path.
- It saves no sound. The operational log has times, tool names and outcomes. Build can opt a registration into
  [private text diagnostics](SETUP.md#private-voice-diagnostics).
- It never decides what is allowed, and it passes through the model's reply text: Build checks each call, and shows you what needs your approval.
- It never downloads or changes a model, the chat server, llama.cpp or CUDA.
- It never changes, stops or deletes what it didn't make. The service says its name when it is asked, and the installer leaves everything
  else at that address alone. A unit or registration that somebody replaced stays as it is, and so does any file of yours.
- No command interrupts a conversation, and a version that works goes only when another one is known to work, or when you remove the service.

When sending messages by voice, “tell them” can pick the wrong agent. If you leave out what to say, the model can make up a message.
In Build's voice permissions, set **Message an agent** to **Ask** and check the recipient and message in the preview before approving.

## Folders

| | |
|---|---|
| `voice-kit` | the command, and `installer/`, its parts. It needs only Python, `uv`, `bwrap` and systemd. |
| `service/` | the installed program. `serve.py` listens locally, `plain_mode.py` handles EdgeInstant, and `v1_session.py` handles Build v1. Both use the kit's speech helpers. |
| `service/profiles/plain.json` | what Dory is told. A user's own file can take its place. |
| `locks/` | every Python package with its exact version and checksum. `sizes.json` says how large they are. |
| `VERSION` | goes up with each change that users should get. |

## One copy of the code for two programs

The voice program that Build's own trial runs (`scripts/voice-seven-tools`) uses the same `service/` folder. Nothing was copied:

- From the sources, the trial's `shared.py` puts `service/` on Python's path. Its `setup.sh` copies the files it needs from both folders into one.
- voice-kit installs `service/` without the tests.
- `serve.py`, `kit_helpers.py`, `one_profile.py` and the `v1_*.py` files are for the service on its own. The trial has its own front, its page to choose a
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
skipped without it. `test_plain_mode.py` holds whole conversations, and `test_talking.py` tries when a turn begins and ends.

For the v1 connection check, follow the [pinned checker procedure](SETUP.md#check-the-v1-connection-with-voice-check).
The test verifies the pinned manifest and connects to the kit's actual listener with scripted recognition, Dory replies and synthesis.

## Changing a package

Change the version in the list in `locks/` with the checksum of its wheel for Python 3.12 and x86-64, and put the new sizes in `sizes.json`.
Each package is named with its checksum, and nothing is chosen while installing. `ears-cpu.txt` and `speech-cpu.txt` are PyTorch without CUDA.
