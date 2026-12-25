# Voice evaluation

One command that says how useful voice is, which kinds of request fail, and
whether Build or the model is at fault. Run it before and after a change to
voice, or to compare two models. It is not part of the merge gate.

It asks voice real requests through the real app, bridge and voice connection,
on servers of its own with a made-up account ([`account.yaml`](account.yaml)).
Nothing leaves the machine and no real account is involved. The score comes from
what reached the account, so any version of voice can be compared with another.

## Before the first run

- `skriftapp/.venv` (`uv sync --frozen` in `skriftapp/`), Node 22.23.4 and
  Chromium.
- A debug build of the bridge (`cargo build` in `bridge/`) and of the app
  (`npm run build` in `spa/`). In versions before voice became a setting, only
  the dev channel has it: `VITE_BUILD_CHANNEL=dev npx vite build`.
- For spoken requests, a folder with the Piper speech generator and its voices.

## Running it

From this folder:

```bash
python=../../skriftapp/.venv/bin/python

# A stand-in model that always does the right thing. Needs no GPU.
$python evaluate.py --typed --repeats 1

# The real model, spoken, three times with a different voice each time.
$python evaluate.py --model http://127.0.0.1:18611 --model-name <name> --voice-lab <folder>

# Two finished runs beside each other.
$python report.py <before>/results.json <after>/results.json
```

| Option | Meaning |
| --- | --- |
| `--case`, `--group` | only these; either may be repeated |
| `--measure busy-projects` | one question that needs four or six full lists at once, and whether voice is still there afterwards |
| `--measure command-names` | projects and environments named like commands, with every permission on Always |
| `--measure long-lists` | reply time as answers grow, and how many lookups voice remembers across |
| `--repeats` | 1 to 4, default 3 |
| `--continue` | add what is missing from the results in `--output`: more repeats, and cases that could not run. Refused when the model, a build, the suite or the held-back cases are another version |
| `--checkout`, `--bridge` | another copy of Build to evaluate, and its bridge |
| `--held-back` | a file of cases kept outside the repository |
| `--mistake` | what the stand-in should do wrong, to check the scoring |
| `--output` | where the report goes; default is a new folder in `~/.cache/build-voice-evaluation` |

A case that changes the account, or breaks off, is the last to use it: the next
one starts on servers and an account of its own. What voice did before a case
broke off still counts.

The run uses ports 18586, 18786, 18787, 18788, 19586 and 19587, and refuses to
start when one is taken or another evaluation is running. Its servers end with
it, even when it is killed, and the next run clears their files.

The real model holds one conversation at a time. When somebody else is using
voice the run waits, and a case they interrupt is run again from the start. The
model also stays taken for up to half a second after a case, so the next one
waits for it. `waited_for_model` in `line/` says how long.

**`--typed` is faster and covers less.** It sends each request as text, so it
says nothing about speech recognition, pauses or interruptions. It leaves out
the cases that talk over voice or answer an agent's question, because voice
only takes an answer from somebody it has heard.

## Reading the report

`line/` in the report folder has one file per run with every message between the
bridge and the model, without the sound, and a picture of the page when the app
failed. Start there when voice stayed silent.

`report.md` starts with what was tested: the model's name, the builds of the
bridge and the app, and the version of the suite. It also says how many runs were
interrupted because somebody else needed the model. An interrupted case runs
again, unless it had already gone wrong. Then come the outcomes, from best to
worst:

- **correct**, or **asked** a sensible question where that was needed
- **gave up**, or **wrong**: an answer without the facts, something false, or a
  message or task that lost or changed something important on the way
- **acted on the wrong thing**: a message, task or answer that went where it
  should not
- **not run**: the case broke off before anything had gone wrong; not part of the
  totals

For each failure it says whether the facts had reached the model. If they had,
the mistake is the model's. If it looked and was not given them, either it asked
for the wrong thing or Build's answer left something out: read the lookups in
`line/` before blaming either. Doing the right thing more than once is wrong.
The run confirms whatever voice proposes, and says when the confirmation already
showed the mistake. "Voice ended by itself" lists conversations that stopped
before the suite stopped them, whether or not the case was correct.

The scores come from fixed rules, so an unusual wording can get the wrong one.
"Every different reply" lists each reply and message once with its score, correct
ones included. Read it before you compare two models.

When voice takes a request to be for somebody else, the app shows "Was that for
voice?" with an **Answer** button. The run never presses it, so such a request
scores as unanswered, and "Reply time" says how often the question showed. A version
without that question is scored the same way.

A reply that starts during a pause in the request counts as taking about 0
seconds, and one that needs more than 10 as silence.

Replies are slower on a busy machine, so write down the load average beside any
reply times you compare.

## Adding cases

A case is a list of turns in `cases/`, each with what is said and what should
come of it. The comment at the top of [`cases.py`](cases.py) names every field.
`$python -m unittest test_cases` checks names and targets against the account.

About a fifth of the cases are held back, so that nobody tunes voice to them.
They live in a file outside the repository. Their details go only to
`held-back.md`, `held-back.json` and `held-back-line/` in the report folder,
which only their owner can read. Don't put those in a task, a message or a
commit.
