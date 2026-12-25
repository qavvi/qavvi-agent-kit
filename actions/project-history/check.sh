#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
umask 077

# Only the candidate can come from the workspace. Reject nested paths so
# symlinked parent directories cannot redirect the CLI's regular-file read.
if [[ ! ${PROJECT_HISTORY:-} =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}\.json$ ||
      ! ${PROJECT_MINT:-} =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ||
      -z ${PROJECT_CHECKPOINT:-} || ${#PROJECT_CHECKPOINT} -gt 4096 ||
      ${GITHUB_WORKSPACE:-} != /* || ${GITHUB_ACTION_PATH:-} != /* ||
      ${RUNNER_TEMP:-} != /* ]]; then
  echo 'Expected a mint, checkpoint, runner paths and a root JSON filename.' >&2
  exit 2
fi

candidate="$GITHUB_WORKSPACE/$PROJECT_HISTORY"
if [[ ! -f "$candidate" || -L "$candidate" ]]; then
  echo 'Expected a regular project export file.' >&2
  exit 1
fi

# Run only code from the pinned action. Keep npm away from the candidate
# checkout and install the verifier's locked dependencies without scripts.
work=$(mktemp -d "$RUNNER_TEMP/qavvi-history.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
cd "$work"
cp "$GITHUB_ACTION_PATH"/{package.json,package-lock.json} .
cp -R "$GITHUB_ACTION_PATH"/../../{cli,src} .
printf '%s' "$PROJECT_CHECKPOINT" > approved.json
unset PROJECT_CHECKPOINT
if ! npm ci --ignore-scripts --no-audit --no-fund --silent; then
  echo 'Could not install the locked history verifier dependencies.' >&2
  exit 1
fi
node cli/project-history.mjs "$candidate" --mint "$PROJECT_MINT" \
  --checkpoint approved.json --require-unchanged
