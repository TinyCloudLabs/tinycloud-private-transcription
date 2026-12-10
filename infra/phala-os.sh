#!/usr/bin/env bash
# dstack OS and start-up script checks for ptx-dev and ptx-batch (TC-962). Values: infra/phala-os.env.
#
#   infra/phala-os.sh prelaunch         fail unless infra/phala-prelaunch.sh matches PHALA_PRELAUNCH_SHA256
#   infra/phala-os.sh check <when>      read `phala cvms get --json` on stdin; print `pinned` when the CVM runs
#                                       PHALA_OS_IMAGE, `switch` when it runs exactly PHALA_OS_SWITCH_FROM; else fail
#   infra/phala-os.sh switch <cvm-id>   move a CVM on PHALA_OS_SWITCH_FROM to PHALA_OS_IMAGE and wait until it runs
#                                       it (no-op when already pinned). Needs PHALA (CLI path) and PHALA_CLOUD_API_KEY.
#
# Order matters: deploy first (that installs the start-up script while the CVM still runs the old OS), then switch.
# A CVM switched before its start-up script can't log in to its registry on 0.6's read-only root filesystem.
# The switch is Phala's PATCH /cvms/<id>/os-image: it shuts the CVM down, swaps the image and starts it again. The
# app id, keys, sealed env and data disk carry over. Fails closed on anything unexpected.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/.." && pwd)"
# shellcheck source=infra/phala-os.env
. "$here/phala-os.env"

fail() { echo "phala-os: $*" >&2; exit 1; }

on_image() { # <name> <hash>, CVM JSON on stdin
  jq -e --arg name "$1" --arg hash "$2" \
    '.os | type == "object" and .is_dev == false and .name == $name and .os_image_hash == $hash' >/dev/null
}

state_of() { # <when>, CVM JSON on stdin
  local cvm os
  cvm="$(cat)"
  os="$(jq -c '.os // null' <<<"$cvm" 2>/dev/null)" || fail "unreadable CVM JSON $1"
  if on_image "$PHALA_OS_IMAGE" "$PHALA_OS_IMAGE_HASH" <<<"$cvm"; then
    echo pinned
  elif [ -n "${PHALA_OS_SWITCH_FROM:-}" ] && on_image "$PHALA_OS_SWITCH_FROM" "${PHALA_OS_SWITCH_FROM_HASH:-}" <<<"$cvm"; then
    echo switch
  else
    fail "the CVM is not on the production OS image $PHALA_OS_IMAGE ($PHALA_OS_IMAGE_HASH)$([ -z "${PHALA_OS_SWITCH_FROM:-}" ] || echo " or the image it moves from, $PHALA_OS_SWITCH_FROM ($PHALA_OS_SWITCH_FROM_HASH)") $1. Found: $os"
  fi
}

case "${1:-}" in
  prelaunch)
    actual="$(sha256sum "$root/$PHALA_PRELAUNCH" | cut -d' ' -f1)" || fail "cannot read $PHALA_PRELAUNCH"
    [ "$actual" = "$PHALA_PRELAUNCH_SHA256" ] || fail "$PHALA_PRELAUNCH is $actual, not the pinned $PHALA_PRELAUNCH_SHA256"
    ;;
  check)
    state_of "${2:-}"
    ;;
  switch)
    id="${2:-}"
    [ -n "$id" ] || fail "usage: phala-os.sh switch <cvm-id>"
    [ -x "${PHALA:-}" ] || fail "PHALA must name the phala CLI"
    cvm="$("$PHALA" cvms get "$id" --json)" || fail "could not read CVM $id before the switch"
    state="$(state_of "before the switch" <<<"$cvm")"
    if [ "$state" = pinned ]; then
      echo "phala-os: $id already runs $PHALA_OS_IMAGE"
      exit 0
    fi
    [ "$(jq -r '.status // "unknown"' <<<"$cvm")" = running ] || fail "$id is not running; switch only a running CVM"
    echo "phala-os: moving $id from $PHALA_OS_SWITCH_FROM to $PHALA_OS_IMAGE (it restarts)"
    "$PHALA" api -X PATCH "/cvms/$id/os-image" -F "os_image_name=$PHALA_OS_IMAGE" >/dev/null \
      || fail "Phala refused to move $id to $PHALA_OS_IMAGE; the CVM keeps $PHALA_OS_SWITCH_FROM"
    # Done only when the CVM reads running on the pinned image, after it was seen restarting, or after the minimum
    # wait if a fast restart fell between two reads. A stale `running` read right after the request never passes.
    started=$SECONDS
    deadline=$((SECONDS + ${PHALA_OS_SWITCH_TIMEOUT:-1200}))
    min_wait="${PHALA_OS_SWITCH_MIN_WAIT:-180}"
    restarted=false
    while :; do
      sleep "${PHALA_OS_SWITCH_POLL:-5}"
      if cvm="$("$PHALA" cvms get "$id" --json 2>/dev/null)"; then
        status="$(jq -r '.status // "unknown"' <<<"$cvm" 2>/dev/null || echo unreadable)"
        os="$(jq -c '.os // null' <<<"$cvm" 2>/dev/null || echo unreadable)"
        echo "phala-os: $((SECONDS - started))s status=$status os=$os"
        [ "$status" = running ] || restarted=true
        case "$status" in failed | error) fail "$id reports status $status during the switch" ;; esac
        if [ "$status" = running ] && on_image "$PHALA_OS_IMAGE" "$PHALA_OS_IMAGE_HASH" <<<"$cvm" \
          && { [ "$restarted" = true ] || [ $((SECONDS - started)) -ge "$min_wait" ]; }; then
          echo "phala-os: $id runs $PHALA_OS_IMAGE"
          exit 0
        fi
      else
        echo "phala-os: $((SECONDS - started))s could not read $id (retrying)"
      fi
      [ "$SECONDS" -lt "$deadline" ] || fail "$id did not come back on $PHALA_OS_IMAGE in time; check it before anything else"
    done
    ;;
  *)
    fail "usage: phala-os.sh prelaunch | check <when> | switch <cvm-id>"
    ;;
esac
