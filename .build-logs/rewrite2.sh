#!/bin/sh
git rm -q --cached --ignore-unmatch -- \
  "apps/zcode-cli/packages/browser-use-plugin/skills/saipen/.saipen_runtime.json" \
  "apps/zcode-cli/packages/browser-use-plugin/skills/saipen/bin/saipen" \
  "apps/zcode-cli/packages/browser-use-plugin/skills/saipen/bin/saipen.cmd"
for pair in \
  "apps/zcode-cli/packages/core/test/zaicodeFullAccess.test.ts:43e4c8aec6bb4dc1913530ffb1f481ed637087ef" \
  "packages/shared/src/zaicode-engines.ts:898d3fcae519000ad482f7635aa571ee35902f7d" \
  "packages/ui/test/zaicodeT220SharedAccounts.test.ts:b069121da7d5d0b6193ff44b34e0efe2b1faf765"
do
  p=${pair%%:*}
  b=${pair##*:}
  if git cat-file -e ":$p" 2>/dev/null; then
    git update-index --cacheinfo "100644,$b,$p"
  fi
done
g="scripts/audio/verify-published-audio.mjs"
if git cat-file -e ":$g" 2>/dev/null; then
  cur=$(git rev-parse ":$g")
  new=$(git cat-file blob "$cur" | python "$PWD/.build-logs/patch-gate.py" | git hash-object -w --stdin)
  if [ "$cur" != "$new" ]; then
    git update-index --cacheinfo "100644,$new,$g"
  fi
fi
