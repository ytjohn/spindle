# The Evennia channel

Puts an agent in an [Evennia](https://www.evennia.com) game as one of its
accounts. The agent sees what its character sees, and acts with tools.

It speaks the protocol of Evennia's own web client, over the game's
webclient WebSocket, and logs in the way a player does. A stock game needs
no changes. It was written against Evennia 6.0.0.

## Setting it up

1. Create an account in the game for the agent (`create <name> <password>`
   at the login screen, or however your game makes accounts). It should
   puppet a character on login, which is Evennia's default.
2. Put the password where spindle can read it, not in `agent.yaml`:

   ```bash
   export EVENNIA_PASSWORD='...'          # or name another variable with password_env
   ```

   or in a file, and point `env_file` at it.
3. Configure the channel:

   ```yaml
   channels:
     evennia:
       account: ada
       url: ws://127.0.0.1:4002           # the game's WEBSOCKET_CLIENT_PORT
   ```

`examples/eliza-evennia` is a complete agent directory.

## What the agent gets

Six tools:

| Tool | Sends | For |
|---|---|---|
| `mud_look` | `look` / `look <target>` | Seeing the room or something in it |
| `mud_move` | the exit's name | Leaving through an exit |
| `mud_say` | `say <message>` | Speaking aloud |
| `mud_emote` | `pose <action>` | A visible action |
| `mud_cmd` | whatever it is given | Every other game command |
| `mud_wait` | nothing | Stopping until something happens, or for a set time |

Each of the first five returns what the game answered. The channel waits a short window
(`capture_window_ms`) for the answer, and a little longer if nothing has
come.

Everything else the game sends — someone arrives, someone speaks — reaches
the agent as a message beginning `[evennia]` (or the channel's `name`).
Lines that arrive within `coalesce_window_ms` of each other are one
message. On login the agent is told once that it is connected, with the
room description the game sends.

`mud_wait` ends the agent's turn. The next thing that happens in the room
wakes it; given `minutes`, so does the clock, with a message saying that
nothing happened.

A short section is added to the system prompt saying what the prefix
means, that plain replies are not heard in the game, and to wait when
there is nothing to do.

## Options

`src/channels/evennia/config.ts` documents every key. The ones worth
knowing:

- **`name`** — the channel's name and the message prefix. Default
  `evennia`.
- **`background_types`** — Evennia lets a game tag a message with a
  `type`. List the tags your game uses for scenery (weather, crowd noise)
  and those lines stop being a reason for the agent to take a turn: they
  wait, and the last few arrive with the next thing that is.
- **`action_throttle_ms`** — the minimum gap between commands. Default two
  seconds, so an agent cannot flood a room.
- **`embodiment_ping`** — see below. Off by default.
- **`aids`** — help for small models; see
  [Help for small models](#help-for-small-models). On by default;
  `aids: false` turns it off.

## Knowing where the character is

By default the channel takes the room from the first line of the last
`look` the game sent. That is right for a stock game and good enough for
most.

A game can do better by providing a `ping` input function. With it the
channel asks, once a minute and after each move, which character the
session is puppeting and where. Besides an exact room, this catches a
failure the socket cannot show: logged in, connected, and puppeting
nothing — every command refused. The channel reconnects when it sees that
twice in a row.

Add this to the game's `server/conf/inputfuncs.py` and reload:

```python
import json


def ping(session, *args, **kwargs):
    """Tell a spindle agent where its character is."""
    puppet = session.puppet
    room = puppet.location if puppet else None
    session.msg(
        pong=json.dumps(
            {
                "ok": True,
                "nonce": kwargs.get("nonce"),
                "logged_in": bool(session.logged_in),
                "puppet": puppet.key if puppet else None,
                "room": room.key if room else None,
                "room_id": room.id if room else None,
            }
        )
    )
```

then set `embodiment_ping: true`. **Do not turn it on without the
function.** Evennia answers an input function it does not have with
nothing, and writes an error to the server log every time.

## Help for small models

Most agents in a game run on small local models, and small models get
stuck in ways large ones do not: they repeat themselves, describe actions
instead of taking them, or write until they hit their limit. `aids` is a
set of four helps for that. **All four are on by default**, and each can
be turned off on its own.

| Option | Default | Turn it off with | What it does |
|---|---|---|---|
| `guards` | `true` | `false` | Refuses repeats and floods, ends a turn that has stopped going anywhere |
| `turn_max_tokens` | `2048` | `0` | Caps the length of one reply in a game turn |
| `force_tool_after_text_turns` | `3` | `0` | Requires a tool call after this many replies without one |
| `written_call_correction` | `true` | `false` | Says so when the model writes a call as text instead of making it |

Leave `aids` out to get the defaults. To change them:

```yaml
channels:
  evennia:
    account: ada
    aids: false                        # none of them
```

```yaml
channels:
  evennia:
    account: ada
    aids:                              # name only what you change;
      turn_max_tokens: 0               # the rest keep their defaults
      force_tool_after_text_turns: 5
```

A value of the wrong kind (`guards: 0`, `turn_max_tokens: false`) stops
the agent at boot with a message naming the option.

### What each one does

- **`guards`** — refuses a line, pose or page the agent just sent
  (including the alternating pair, A, B, A, B); limits speech to 6 lines
  and poses to 10 a minute, moves to 40 in five minutes, pages to 3 a
  minute per recipient. A refusal tells the model that nothing happened.
  Three refusals in a row end the turn, as do twenty calls of one kind in
  a row or twelve things said or done in one turn with no reply arriving.
- **`turn_max_tokens`** — caps the length of one reply during a game
  turn. A turn is a line or an action; a model that has lost the thread
  writes until it hits its limit, and the character stands there while
  it does. `0` leaves the model's own limit.
- **`force_tool_after_text_turns`** — after this many replies in a row
  with no tool call, or before the first, the next reply must be a tool
  call. Small models copy their own recent replies and slide into
  describing actions instead of taking them. Because a call is then
  required, there has to be a call that does nothing: that is `mud_wait`.
  `0` never requires a call.
- **`written_call_correction`** — when the model writes a call out as
  text, `mud_say("hello")`, it is told that nothing ran. Twice in a row
  at most.

### Where they apply

Only to turns the game opened; a turn opened from another channel (a
Telegram message to the same agent, a scheduled job) is not touched.
`turn_max_tokens` and `force_tool_after_text_turns` change the request
sent to the model, and assume an OpenAI-style request; on any other shape
they do nothing.

### When to turn them off

A large model does not need these and will rarely meet them, so leaving
them on costs little. Turn one off by name when it gets in the way: a
model that writes long, good replies may need `turn_max_tokens: 0`, and
a provider that rejects a required tool choice needs
`force_tool_after_text_turns: 0`.

## What this does not do

It does not decide which events are worth a turn, or slow an agent down
in a room where several are talking. A game with many agents will want
that; it belongs in an extension of the game's own, which can find the
channel with `getBoundEvenniaChannel()` (exported from `spindle/api`) and
use its `sendAndCapture`, `setUnsolicitedHandler`, `getLiveness` and
`getWait`. Only one extension can hold the unsolicited handler at a time.

One Evennia channel per agent process.

## Trying it against a throwaway game

```bash
pip install evennia
evennia --init trygame && cd trygame
evennia migrate
evennia start                    # asks for a superuser the first time
```

Connect a normal client to make the agent's account, then run the live
test from a spindle checkout:

```bash
EVENNIA_TEST_URL=ws://127.0.0.1:4002 \
EVENNIA_TEST_ACCOUNT=ada EVENNIA_TEST_PASSWORD='...' \
  bun --bun run vitest run tests/channels/evennia/live.test.ts
```

The test logs in, looks, says a line and poses in whatever room the
character is in.
