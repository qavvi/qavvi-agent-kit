#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
umask 077

# Only candidate data comes from the workspace. Disallow nested paths so
# a symlinked parent cannot redirect either of the CLI's regular-file reads.
root_json() {
  [[ $1 =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}\.json$ ]]
}
if ! root_json "${PROJECT_HISTORY:-}" ||
   [[ ! ${PROJECT_MINT:-} =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ||
      -z ${PROJECT_CHECKPOINT:-} || ${#PROJECT_CHECKPOINT} -gt 4096 ||
      ${GITHUB_WORKSPACE:-} != /* || ${GITHUB_ACTION_PATH:-} != /* ||
      ${RUNNER_TEMP:-} != /* ]]; then
  echo 'Expected a mint, checkpoint, runner paths and a root JSON filename.' >&2
  exit 2
fi

candidate="$GITHUB_WORKSPACE/$PROJECT_HISTORY"
if [[ -L "$candidate" || ! -f "$candidate" ]]; then
  echo 'Expected a regular project export file.' >&2
  exit 1
fi

# Preserve the original standalone invocation when the policy is unset.
# An explicitly empty value (e.g. a missing workflow variable) must fail.
case ${PROJECT_POLICY-history} in
  history)
    if [[ -n ${PROJECT_AUTHORITY_FILE:-} || -n ${PROJECT_AUTHORITY_SHA256:-} ||
          -n ${PROJECT_MINIMUM_SLOT:-} ]]; then
      echo 'Account inputs require the signed-split policy.' >&2
      exit 2
    fi
    checks=(--require-unchanged)
    ;;
  signed-split)
    if ! root_json "${PROJECT_AUTHORITY_FILE:-}" ||
       [[ ! ${PROJECT_AUTHORITY_SHA256:-} =~ ^[0-9a-f]{64}$ ||
          ! ${PROJECT_MINIMUM_SLOT:-} =~ ^[1-9][0-9]{0,15}$ ]]; then
      echo 'Expected an account filename, SHA-256 digest and positive slot floor.' >&2
      exit 2
    fi
    snapshot="$GITHUB_WORKSPACE/$PROJECT_AUTHORITY_FILE"
    if [[ -L "$snapshot" || ! -f "$snapshot" || "$candidate" -ef "$snapshot" ]]; then
      echo 'Expected a separate regular account file.' >&2
      exit 1
    fi
    checks=(--require-signed-split --authority-file "$snapshot"
            --authority-sha256 "$PROJECT_AUTHORITY_SHA256"
            --minimum-slot "$PROJECT_MINIMUM_SLOT")
    ;;
  *)
    echo 'Expected the history or signed-split policy.' >&2
    exit 2
    ;;
esac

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
  --checkpoint approved.json "${checks[@]}"
