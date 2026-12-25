# EdgeIn: what is open on the screen (trial, #1974)

`screen-note.patch` lets Build tell EdgeIn's server what is open on the user's screen, so EdgeIn can
answer "What project is this?" without a tool call. It is a trial: Build's releases don't use it, and
the server works as before when nothing sends a screen.

Apply it to a separate copy of EdgeIn, never to one that somebody is using. It is for EdgeIn-Omni-2B
2.0.1, commit `ce60d86f8f25127a1659fc9dfb05f5825c7750f4`:

    git checkout ce60d86f8f25127a1659fc9dfb05f5825c7750f4
    git am <this folder>/screen-note.patch
    python -m unittest tests.runtime.test_screen_note

Start that copy on this machine only, and on a port of its own. EdgeIn's default port, `18611`, may
already belong to another server:

    edgeinstant-server --bundle <model folder> --host 127.0.0.1 --port 18630

Then put the same port in `voice.json`.

## Messages

- `session.created` carries `session.edgeinstant.screen: true`. Build sends no screens to a server
  that doesn't say so.
- Build sends `{"type": "edgeinstant.screen.update", "id": <whole number>, "text": <text or null>}`.
  Each one replaces the last, and `null` removes it. There is no reply, and it never makes EdgeIn
  speak.
- When a spoken answer used a screen, its message in `response.output_item.added` carries that
  screen's `screen_id`, so Build can act on the same screen the model saw.

## How it behaves

- EdgeIn decides whether to answer without seeing the note. The note joins the user's turn only once
  it has decided to answer, and leaves the history after the reply, so notes never pile up.
- If the note can't fit, EdgeIn answers without it and gives no `screen_id`.
- Typed messages, unprompted updates and camera turns don't get the note.
- If the user talks over a reply, the decision to stop does see that reply's note.
