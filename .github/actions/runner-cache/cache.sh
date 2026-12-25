#!/usr/bin/env bash
# runner-cache (see action.yml). Plain bash 3.2 (macOS) and Git Bash (Windows): no bash-4 features.
set -u
t0=$(date +%s)
ROOT="${RUNNER_CACHE_ROOT:-$(cd "$RUNNER_WORKSPACE/.." && pwd)/runner-cache}"
SAFE=$(printf '%s' "$KEY" | tr -c 'A-Za-z0-9._-' '_')
D="$ROOT/$SAFE"
mkdir -p "$ROOT"
# An install that was stopped halfway (a cancelled run, a restart) must not be kept: every later run would get it back.
# npm, pnpm and yarn each write a file of their own into node_modules when they are done, and only then.
whole() { case "$1" in node_modules|*/node_modules) [ -e "$2/.package-lock.json" ] || [ -e "$2/.modules.yaml" ] || [ -e "$2/.yarn-integrity" ] || [ -e "$2/.yarn-state.yml" ] ;; esac; }
case "$MODE" in
  restore)
    if [ -d "$D/data" ] && ! whole "$TARGET" "$D/data"; then echo "runner-cache: what was kept for $KEY was never finished, so it is thrown away"; rm -rf "$D"; fi
    if [ -d "$D/data" ]; then
      # A hit is said only once the folder is really there. Windows can refuse the move for a moment ("Permission denied",
      # Dec 24 2026 on R7: something had a file open); the job was told "hit", skipped npm ci and ran with no node_modules.
      ok=""
      for i in 1 2 3 4 5; do
        rm -rf "$TARGET" && mkdir -p "$(dirname "$TARGET")" && mv "$D/data" "$TARGET" && [ -d "$TARGET" ] && { ok=1; break; }
        [ "$i" = 5 ] || sleep "${RUNNER_CACHE_WAIT:-3}"
      done
      if [ -n "$ok" ]; then
        touch "$D"
        echo "hit=true" >> "$GITHUB_OUTPUT"
        echo "runner-cache: HIT $KEY — restored $TARGET from this runner's disk ($ROOT) in $(( $(date +%s) - t0 )) s; nothing downloaded"
        echo "::notice title=runner-cache restore::hit, $(( $(date +%s) - t0 )) s from local disk, 0 bytes downloaded ($KEY)"
      else
        rm -rf "$TARGET"
        echo "hit=false" >> "$GITHUB_OUTPUT"
        echo "::warning title=runner-cache restore::$KEY is on this runner, but it could not be moved into place (5 tries), so this counts as a miss"
      fi
    else
      echo "hit=false" >> "$GITHUB_OUTPUT"
      echo "runner-cache: miss $KEY (not on this runner yet)"
      echo "::notice title=runner-cache restore::miss ($KEY): built once here, then kept on this runner"
    fi ;;
  save)
    if [ ! -d "$TARGET" ]; then echo "runner-cache: nothing to save ($TARGET is not there)"; exit 0; fi
    if ! whole "$TARGET" "$TARGET"; then echo "::notice title=runner-cache save::$TARGET was not finished, so it is not kept"; exit 0; fi
    if [ -d "$D/data" ]; then echo "runner-cache: $KEY is already on this runner; left as it is"; exit 0; fi
    mkdir -p "$D" && mv "$TARGET" "$D/data" && touch "$D" || { echo "::warning title=runner-cache save::could not keep $TARGET (next run installs it again)"; exit 0; }
    # Prune: unused for AGE days, then at most KEEP entries (newest kept).
    find "$ROOT" -mindepth 1 -maxdepth 1 -type d -mtime +"$AGE" -exec rm -rf {} + 2>/dev/null
    n=0; for e in $(ls -1t "$ROOT"); do n=$((n + 1)); [ "$n" -gt "$KEEP" ] && rm -rf "$ROOT/$e"; done
    echo "runner-cache: saved $KEY to this runner's disk in $(( $(date +%s) - t0 )) s; nothing uploaded to GitHub ($(ls -1 "$ROOT" | wc -l | tr -d ' ') entries kept)"
    echo "::notice title=runner-cache save::$(( $(date +%s) - t0 )) s to local disk, 0 bytes uploaded ($KEY)" ;;
  *) echo "::error title=runner-cache::mode must be restore or save, not '$MODE'"; exit 1 ;;
esac
