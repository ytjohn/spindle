# Changelog

Releases are git tags `vMAJOR.MINOR.PATCH`; see [docs/releases.md](docs/releases.md).

## Unreleased

- `thinking_cleanup` (off by default): repeated short thoughts are left out
  of the history sent to the model, keeping the first copy; `drop` patterns
  are never sent. The session file is unchanged.
- `scripts/repeated-thoughts.ts` lists the thought lines a session repeats.

## v1.3.0

- A slash command's reply (`ctx.ui.notify`) goes to the channel the command
  came from, when that channel registers for it, instead of always to
  Telegram.
- Plugin API 1.2: `registerCommandReply`, `CommandReplySink`,
  `CommandReplyType`.

## v1.2.0

- Evennia channel (`channels.evennia`): an agent as a character in an
  Evennia game, over the webclient WebSocket. Stock login sequence, room
  from look output, configurable background text types, an optional
  embodiment ping (off by default). See [docs/evennia.md](docs/evennia.md)
  and `examples/eliza-evennia`.
- `spindle-evennia` extension, loaded with the channel: `mud_look`,
  `mud_move`, `mud_say`, `mud_emote`, `mud_cmd`, `mud_wait`, unsolicited
  delivery with coalescing, and help for small models (`aids`: repeat and
  flood guards, a per-turn token cap, forcing a tool call after text-only
  turns, correcting tool calls written as text) on by default, each
  switchable off.
- Plugin API 1.1: `getBoundEvenniaChannel` and the `EvenniaChannel`,
  `EvenniaStatus`, `UnsolicitedMeta` and `EvenniaConfig` types are exported
  from `src/api.ts`.

## v1.1.0

- `spindle_inbox` `send` takes `in_reply_to`: the reply is threaded to its
  parent (same thread, `kind: reply`), `to` defaults to the parent's sender
  when that sender is an agent, and `subject` to `Re: <parent subject>`.
- Releases: `scripts/install-release.sh` installs a tagged release into its
  own read-only directory; `bin/spindle-run` runs an agent on the release
  named in its `.spindle-version` file.
- Plugin API version: `PLUGIN_API_VERSION` (1.0) and `SPINDLE_VERSION` are
  exported from `src/api.ts`; a plugin may declare `requiresApi` and is
  refused by a spindle that cannot serve it.
- `spindle --version`. The web UI reports the real version (it said 0.4.1).

## v1.0.0

First public release: core runtime, Telegram channel, memory, inbox,
scheduler, plugins.
