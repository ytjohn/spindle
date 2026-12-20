#!/usr/bin/env bash
# Install one spindle release where agents can be pinned to it.
#
#   scripts/install-release.sh [--test] <tag>          e.g. v1.1.0
#
# The release is cloned from the tag into $SPINDLE_RELEASES/<tag>
# (default ~/.local/share/spindle/releases/<tag>), its dependencies are
# installed from the lockfile, and the whole tree is made read-only. An
# installed release is never changed: a fix is a new release. Agents run
# it through bin/spindle-run, which reads the tag from the agent's
# .spindle-version file.
#
# Why a directory per release and not a package each agent installs:
# spindle carries a patch to one of its dependencies (patches/), and bun
# applies patchedDependencies only in the project being installed. Here
# spindle is that project, so the patch is applied.
#
# Environment:
#   SPINDLE_RELEASES  where releases go (default ~/.local/share/spindle/releases)
#   SPINDLE_REPO      where to clone from (default: this checkout's origin;
#                     a local clone works too)
#   BUN               the bun binary (default: bun on PATH, then ~/.bun/bin/bun)
#
# Exit status: 0 installed, 1 failed (nothing is left behind), 2 usage.
set -euo pipefail

run_tests=0
if [ "${1:-}" = "--test" ]; then run_tests=1; shift; fi
tag="${1:-}"
[ -n "$tag" ] && [ $# -eq 1 ] || { echo "usage: $0 [--test] <tag>   (e.g. v1.1.0)" >&2; exit 2; }
case "$tag" in v[0-9]*.[0-9]*.[0-9]*) ;; *) echo "not a release tag: $tag (want vMAJOR.MINOR.PATCH)" >&2; exit 2 ;; esac

releases="${SPINDLE_RELEASES:-${XDG_DATA_HOME:-$HOME/.local/share}/spindle/releases}"
repo="${SPINDLE_REPO:-$(git -C "$(dirname "$0")" remote get-url origin 2>/dev/null || true)}"
[ -n "$repo" ] || { echo "no origin remote here; set SPINDLE_REPO to the repository to install from" >&2; exit 2; }
bun="${BUN:-$(command -v bun || echo "$HOME/.bun/bin/bun")}"
dest="$releases/$tag"

[ ! -e "$dest" ] || { echo "$dest already exists; an installed release is never changed" >&2; exit 1; }
mkdir -p "$releases"
tmp="$(mktemp -d "$releases/.install-$tag.XXXXXX")"
cleanup() { chmod -R u+w "$tmp" 2>/dev/null || true; rm -rf "$tmp"; }
trap cleanup EXIT

echo "cloning $tag from $repo"
git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$tag" "$repo" "$tmp/src"
src="$tmp/src"

# The tag must name a release: a tag, not a branch, on a commit whose
# package.json carries the same version.
git -C "$src" rev-parse --verify --quiet "refs/tags/$tag" >/dev/null ||
  { echo "$tag is not a tag in $repo" >&2; exit 1; }
version="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$src/package.json")"
[ "v$version" = "$tag" ] || { echo "package.json at $tag says version $version" >&2; exit 1; }

echo "installing dependencies"
(cd "$src" && "$bun" install --frozen-lockfile)
# Check the patch landed rather than trusting it did.
for p in "$src"/patches/*.patch; do
  [ -e "$p" ] || continue
  line="$(awk '/^\+[^+]/ && /[A-Za-z]/ { sub(/^\+/, ""); print; exit }' "$p")"
  file="$(sed -n 's|^+++ b/||p' "$p" | head -1)"
  pkg="$(basename "$p" .patch | sed 's/%2F/\//; s/@[^@]*$//')"
  grep -qF -- "$line" "$src/node_modules/$pkg/$file" ||
    { echo "patch $(basename "$p") is not applied to node_modules/$pkg/$file" >&2; exit 1; }
done

if [ "$run_tests" = 1 ]; then
  echo "running the test suite"
  (cd "$src" && "$bun" run typecheck && "$bun" run test)
fi

commit="$(git -C "$src" rev-parse HEAD)"
rm -rf "$src/.git"
printf 'tag=%s\ncommit=%s\nrepo=%s\ninstalled=%s\n' "$tag" "$commit" "$repo" "$(date -Is)" >"$src/.spindle-release"
# Moved first: a directory that is not writable cannot be renamed.
mv "$src" "$dest"
chmod -R a-w "$dest"
echo "installed $tag ($commit) at $dest"
