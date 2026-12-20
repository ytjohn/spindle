# Changelog

Releases are git tags `vMAJOR.MINOR.PATCH`; see [docs/releases.md](docs/releases.md).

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
