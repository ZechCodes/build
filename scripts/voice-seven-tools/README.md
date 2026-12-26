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

Neither sound nor words are kept. `log.jsonl` in the state folder holds times, tool names and outcomes.

## Trying it without touching the live voice

    PYTHON front.py --upstream EDGE_SOCKET --state FOLDER --port 18631 --page-port 18632

`PYTHON` needs `aiohttp` 3.14.5. Point a test bridge at port 18631. EdgeIn holds one conversation at a time, so first check that
nobody is talking: `ss -Htn state established '( sport = :18611 )'` prints nothing.

## Tests

    python -m unittest
