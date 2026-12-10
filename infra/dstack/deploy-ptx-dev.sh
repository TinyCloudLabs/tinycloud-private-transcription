#!/usr/bin/env bash
# Update the existing ptx-dev CVM from infra/dstack/app-compose.yaml and, unless --keep-sealed-env, the operator's
# sealed env file.
#
#   npm ci --ignore-scripts --no-audit --no-fund --prefix .github/scripts   # pinned phala CLI + SDK, once
#   PHALA_CLOUD_API_KEY=... infra/dstack/deploy-ptx-dev.sh [env-file]          # default infra/dstack/.env
#   PHALA_CLOUD_API_KEY=... infra/dstack/deploy-ptx-dev.sh --keep-sealed-env   # compose only
#
# --keep-sealed-env sends the compose file without `-e`: phala 1.1.22's update request then carries neither
# encrypted_env nor allowed_envs, so the CVM keeps its sealed variables and allowed_envs as they are, and the
# allowed_envs sync is skipped. The compose check renders with no env file, so only compose defaults apply. Use
# it for a compose-only change when nobody holds the env file; a change that needs a new or different sealed
# value needs the env file.
#
# Before any change it refuses an api image whose migrations include a destructive one ptx-dev has not run (TC-3490;
# scripts/migration-gate.ts), unless DESTRUCTIVE_MIGRATION_ACK names exactly those migrations, comma-separated. That
# ack needs its own GO: ptx-dev holds user recordings and transcripts. The live commit must be in this checkout.
#
# The OS image and the start-up script come from infra/phala-os.env (TC-962). Fails closed, before any change,
# unless infra/phala-prelaunch.sh is the pinned copy and the CVM runs the pinned production OS image, or exactly the
# previous pin (PHALA_OS_SWITCH_FROM). The same check runs again, against the resolved CVM id, right after
# `phala deploy` and after the allowed_envs sync (even if either failed); any failure exits non-zero. Every deploy
# sends the start-up script (--pre-launch-script). `phala deploy --image/--no-dev-os` is ignored for an existing
# CVM, so a CVM still on the previous pin is moved afterwards, once the new start-up script is in place:
# infra/phala-os.sh switch (PATCH /cvms/<id>/os-image; the CVM restarts, up to ~20 min), then a last check
# requires the pinned image. Run that during no meeting: the restart drops live meeting bots.
#
# phala 1.1.22's update request (`deploy --cvm-id`) already sends allowed_envs set to the env-file keys, so
# the allowed_envs sync that follows (the one deploy-batch.yml runs) is normally a no-op. It stays as a check:
# dstack drops sealed variables that are not on that list, and the sync fails if a key is still missing.
set -euo pipefail

CVM_NAME=ptx-dev

cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
# shellcheck source=infra/phala-os.env
. infra/phala-os.env
COMPOSE=infra/dstack/app-compose.yaml
if [ "${1:-}" = --keep-sealed-env ]; then
  KEEP_SEALED_ENV=true
  ENV_FILE=/dev/null
else
  KEEP_SEALED_ENV=false
  ENV_FILE="${1:-infra/dstack/.env}"
fi
PHALA="${PHALA:-$PWD/.github/scripts/node_modules/.bin/phala}"

fail() { echo "deploy-ptx-dev: $*" >&2; exit 1; }
[ -n "${PHALA_CLOUD_API_KEY:-}" ] || fail "PHALA_CLOUD_API_KEY is not set"
[ "$KEEP_SEALED_ENV" = true ] || [ -f "$ENV_FILE" ] || fail "env file $ENV_FILE not found"
[ -x "$PHALA" ] || fail "phala CLI not found at $PHALA; run: npm ci --ignore-scripts --no-audit --no-fund --prefix .github/scripts"

# require_production_os <name or id> <when> [pinned]: sets CVM_ID from the checked CVM, and OS_STATE on the first
# call (`pinned`, or `switch` when it runs exactly PHALA_OS_SWITCH_FROM). Later calls require the same state, or
# `pinned` when the third argument says so.
require_production_os() {
  local cvm state id
  cvm="$("$PHALA" cvms get "$1" --json)" || fail "could not read CVM $1 $2"
  state="$(infra/phala-os.sh check "$2" <<<"$cvm")" || fail "$1 is not on an expected OS image $2"
  if [ -n "${3:-}" ]; then
    [ "$state" = "$3" ] || fail "$1 is not on $PHALA_OS_IMAGE $2 (state $state)"
  elif [ -z "${OS_STATE:-}" ]; then
    OS_STATE="$state"
  else
    [ "$state" = "$OS_STATE" ] || fail "$1 changed OS state from $OS_STATE to $state $2"
  fi
  id="$(jq -r '.id // empty' <<<"$cvm")"
  [ -n "$id" ] || fail "could not resolve the id of $1 $2"
  [ -z "${CVM_ID:-}" ] || [ "$id" = "$CVM_ID" ] || fail "$1 resolved to $id, expected $CVM_ID $2"
  CVM_ID="$id"
}

infra/phala-os.sh prelaunch || fail "the start-up script is not the pinned copy; nothing was changed"
CVM_ID=
OS_STATE=
require_production_os "$CVM_NAME" "before deploy"
[ "$OS_STATE" = pinned ] || echo "deploy-ptx-dev: $CVM_NAME runs $PHALA_OS_SWITCH_FROM; it moves to $PHALA_OS_IMAGE after this deploy"
docker compose -f "$COMPOSE" --env-file "$ENV_FILE" config --quiet

IMAGE_REPO=ghcr.io/tinycloudlabs/tinycloud-private-transcription/api
pinned="$(grep -E "^ +image: ${IMAGE_REPO}:[0-9a-f]{40}@sha256:[0-9a-f]{64}$" "$COMPOSE" | sed -E 's/.*:([0-9a-f]{40})@.*/\1/' | sort -u)"
[[ "$pinned" =~ ^[0-9a-f]{40}$ ]] || fail "$COMPOSE must pin every $IMAGE_REPO image to one commit and digest"
live="$(PHALA_CVM_ID="$CVM_ID" IMAGE_REPO="$IMAGE_REPO" node .github/scripts/phala-live-image.mjs)" \
  || fail "could not read the live api image of $CVM_NAME"
env -u PHALA_CLOUD_API_KEY bun scripts/migration-gate.ts deploy "$live" "$pinned" "${DESTRUCTIVE_MIGRATION_ACK:-}" \
  || fail "destructive-migration gate refused the deploy (TC-3490); nothing was changed"

env_args=(-e "$ENV_FILE")
[ "$KEEP_SEALED_ENV" = false ] || env_args=()
rc=0
"$PHALA" deploy --cvm-id "$CVM_ID" -c "$COMPOSE" "${env_args[@]}" --pre-launch-script "$PHALA_PRELAUNCH" \
  --no-public-logs --no-public-sysinfo --no-dev-os --image "$PHALA_OS_IMAGE" --wait || rc=$?
require_production_os "$CVM_ID" "after phala deploy"
[ "$rc" -eq 0 ] || fail "phala deploy exited $rc"

if [ "$KEEP_SEALED_ENV" = false ]; then
  PHALA_CVM_ID="$CVM_ID" ENV_FILE="$ENV_FILE" node .github/scripts/phala-sync-allowed-envs.mjs || rc=$?
  require_production_os "$CVM_ID" "after the allowed_envs sync"
  [ "$rc" -eq 0 ] || fail "allowed_envs sync exited $rc"
fi

# Only now, with the new start-up script installed, move a CVM still on the previous pin (TC-962).
if [ "$OS_STATE" = switch ]; then
  PHALA="$PHALA" infra/phala-os.sh switch "$CVM_ID" || fail "the OS switch did not finish; check $CVM_NAME"
fi
require_production_os "$CVM_ID" "after the OS step" pinned

echo "deploy-ptx-dev: $CVM_NAME ($CVM_ID) updated on $PHALA_OS_IMAGE$([ "$KEEP_SEALED_ENV" = false ] || echo ", sealed env kept")"
