# Releases and pinning

A service should run a release, not a checkout. With every agent started
from one working tree, any change to that tree reaches every agent at its
next restart, whether it was meant for them or not. A release is fixed;
each agent names the one it runs.

## What a release is

A git tag `vMAJOR.MINOR.PATCH` on a commit whose `package.json` carries
the same version. `spindle --version` prints it.

- **patch**: fixes, no new behaviour to opt into.
- **minor**: new channels, tools, options; existing agents behave the same.
- **major**: something an existing agent or plugin relies on changed.

The plugin API has its own version (`PLUGIN_API_VERSION` in
`src/version.ts`), which moves only when `src/api.ts` or the plugin
contract changes. See [plugins.md](plugins.md#which-spindle-a-plugin-needs).

### Cutting one

```bash
# on main, tests green
#   1. set "version" in package.json, add the entry to CHANGELOG.md
git commit -am "release v1.2.0"
git tag -a v1.2.0 -m "v1.2.0"
git push origin main v1.2.0
```

## Installing a release

```bash
scripts/install-release.sh v1.2.0           # or --test to run the suite first
```

This clones the tag into `~/.local/share/spindle/releases/v1.2.0`
(`SPINDLE_RELEASES` to put it elsewhere), installs dependencies from the
lockfile, checks that the dependency patch in `patches/` was applied,
records the tag and commit in `.spindle-release`, and makes the tree
read-only. An installed release is never changed; a fix is a new release.
Installing the same tag twice is refused.

Releases are installed as their own project rather than as a package
each agent depends on because of that patch: bun applies
`patchedDependencies` only in the project being installed.

## Pinning an agent

The agent directory gets a `.spindle-version` file:

```
v1.2.0
```

and is started with `bin/spindle-run`, which reads the pin and runs that
release:

```bash
spindle-run <agent-dir> [run options]      # e.g. spindle-run ~/agents/eliza -c
```

Install the launcher once, by copying it (not linking it to a checkout
that changes):

```bash
install -m 755 bin/spindle-run ~/.local/bin/spindle-run
```

A systemd unit then reads:

```ini
[Service]
WorkingDirectory=%h/agents/eliza
ExecStart=%h/.local/bin/spindle-run %h/agents/eliza
```

Upgrading or rolling back one agent is an edit to its `.spindle-version`
and a restart; no other agent moves. Commit the pin with the agent's
config so the two travel together.

To try an unreleased change on one agent by hand, `SPINDLE_DIR=<checkout>
spindle-run <agent-dir>` runs that checkout and ignores the pin. Not for a
service.

## Old releases

Nothing removes a release on its own. Once no agent's pin names it:

```bash
chmod -R u+w ~/.local/share/spindle/releases/v1.1.0 && rm -rf ~/.local/share/spindle/releases/v1.1.0
```
