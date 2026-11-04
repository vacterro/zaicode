#!/bin/sh
LOG="$GATE_LOG"
g="scripts/audio/verify-published-audio.mjs"
if git cat-file -e ":$g" 2>/dev/null; then
  cur=$(git rev-parse ":$g")
  new=$(git cat-file blob "$cur" | python "$GATE_PATCH" 2>>"$LOG" | git hash-object -w --stdin 2>>"$LOG")
  echo "commit=$GIT_COMMIT cur=$cur new=$new curtype=$(git cat-file -t "$cur" 2>&1)" >> "$LOG"
  if [ -n "$new" ] && [ "$cur" != "$new" ]; then
    git update-index --cacheinfo 100644 "$new" "$g" 2>>"$LOG"
    echo "  rc=$? -> $(git rev-parse ":$g" 2>&1)" >> "$LOG"
  fi
fi
