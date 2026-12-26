# Voice with seven tools

A trial for #2016: who should act on what is said to Build? A small program sits between Build's bridge and
EdgeIn's server and lets you choose. The bridge and the app don't change and don't know it is there.

| Mode | Who talks | Who acts |
|---|---|---|
| EdgeIn today | EdgeIn | EdgeIn, with Build's 18 tools. Everything is passed on unchanged. |
| EdgeIn, 7 tools | EdgeIn | EdgeIn, with seven simpler tools (`seven_tools.py`) |
| Needle | EdgeIn, with no tools | Parakeet hears the same sound, and Needle picks one of the seven tools (`needle_mode.py`) |

Both new modes turn the seven tools into Build's own with `build_side.py`. The app still checks every call, so Always, Ask and Never
work as they do today.

## Files

- `front.py`: the program. Its first lines describe what a mode is.
- `page.html`: the page to choose a mode, on `http://127.0.0.1:18612/`. A change applies the next time voice starts.
- `seven_tools.py`: the mode in which EdgeIn has the seven tools.
- `needle_mode.py`: the Needle mode. `needle_words.py` holds what it knows about wording, and what EdgeIn is told.
- `ears.py` (Parakeet) and `needle.py`: the two helpers of the Needle mode. `sandbox.sh` runs them on the processor, with no
  network, no home folder and nothing to write to.

In the Needle mode a message or change waits until EdgeIn has finished talking. If the user speaks and its question on screen goes
away all the same, EdgeIn says that it isn't sure whether it was sent: only the page knows if Approve had just been pressed. It is
told so again until it has said it, whatever else the user asks, after the answer to what they asked last. Nothing is sent again
without being asked for. A lookup that is talked over is made again, and a result that was cut short is given once more. Pure
silence in the middle of a sentence counts as a mute, so what was being said is dropped; when sound comes back, EdgeIn says once
that it didn't catch that.

Neither sound nor words are kept. `log.jsonl` in the state folder holds times, tool names and outcomes.

## Setting up, switching over and going back

    ./setup.sh          # about 2.5 GB in ~/.local/share/build-voice-seven-tools; half a minute; doesn't touch the live voice
    ./switch-over.sh    # EdgeIn restarts, about half a minute; the bridge doesn't
    ./go-back.sh        # as it was before; EdgeIn restarts again

Both refuse while somebody is talking. If EdgeIn or the program doesn't answer after switching over, it goes back by itself. The mode
is "EdgeIn today" until another is chosen, and the choice is kept. After a restart of the computer, run `switch-over.sh` again.

The voice lab's own files stay as they are. `switch-over.sh` stops `build-voice-lab` and starts `build-voice-model` (the same model in
the same sandbox, without its port) and `build-voice-modes` (the program, with the port). They run from the copy that `setup.sh` made.
After a change here, run `setup.sh`, then `systemctl --user restart build-voice-modes` when nobody is talking.

## Trying it without touching the live voice

    PYTHON front.py --upstream EDGE_SOCKET --state FOLDER --port 18631 --page-port 18632

`PYTHON` is `~/.local/share/build-voice-seven-tools/needle/bin/python` after `setup.sh`, or any other with `aiohttp` 3.14.5. Point a test bridge at port 18631. EdgeIn holds one conversation at a time, so first check that
nobody is talking: `ss -Htn state established '( sport = :18611 )'` prints nothing.

## Tests

    python -m unittest
