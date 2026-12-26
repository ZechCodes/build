"""Needle, in its sandbox. Reads {"id", "text", "tools"?} lines and answers each with the calls it chose. `tools` comes with the first line."""
import json, os, sys, time


def main():
    out = os.fdopen(os.dup(1), "w", buffering=1)
    os.dup2(2, 1)  # Nothing the engine prints may reach the answers.
    from cactus import Cactus
    from cactus.agent import runtime
    runtime.set_threads(4)
    agent = None
    for line in sys.stdin:
        m = json.loads(line)
        begun = time.monotonic()
        if agent is None: agent = Cactus(tools=m["tools"], system=None, auto_date=False)
        agent.reset()  # Every request starts afresh.
        try: r = agent.complete(m["text"])
        except RuntimeError: r = {}
        answer = {"id": m["id"], "calls": r.get("function_calls") or [], "held": r.get("suppressed_calls") or [], "seconds": round(time.monotonic() - begun, 3)}
        out.write(json.dumps(answer) + "\n")


main()
