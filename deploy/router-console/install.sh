#!/usr/bin/env bash
# Install the VNPT router console helper as `login router` for the owner.
#
# The firmware (iGate GW040-H) rejects the first form submit of a session and
# only accepts the second one in the same browser context, so bookmarking the
# login page is not enough for repeatable access. This installs a helper that
# keeps a verified session and a `login router` shell function that drives it.
#
# Usage: sudo deploy/router-console/install.sh
#        then in a new shell: login router
set -euo pipefail

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
OWNER=${OWNER:-huou07}
OWNER_HOME=$(getent passwd "$OWNER" | cut -d: -f6)
ENVF=/etc/huou07-playground/router.env
LIB=/usr/local/libexec/h07-router
STATE=/var/lib/h07-router

[[ $(id -u) -eq 0 ]] || { echo "run as root (sudo $0)" >&2; exit 1; }
[[ -n $OWNER_HOME ]] || { echo "owner account $OWNER does not exist" >&2; exit 1; }

echo "== installing helper to $LIB"
install -d -o root -g root -m 0755 "$LIB" "$STATE" /var/log/h07-router
install -o root -g root -m 0755 "$REPO/deploy/router-console/login.mjs" "$LIB/login.mjs"
install -o root -g root -m 0755 "$REPO/deploy/router-console/page.mjs" "$LIB/page.mjs"
install -o root -g root -m 0750 "$REPO/deploy/router-console/h07-router" /usr/local/bin/h07-router
chmod 700 "$STATE"

if [[ ! -f $ENVF ]]; then
  echo "== writing $ENVF (fill in the real password)"
  install -d -o root -g root -m 0700 /etc/huou07-playground
  cat >"$ENVF" <<'ENV'
ROUTER_URL=https://192.168.1.1
ROUTER_USER=admin
ROUTER_PASS=change-me
ENV
  chmod 600 "$ENVF"
  echo "   edit $ENVF and set ROUTER_PASS before using 'login router'"
fi

echo "== adding the login router function to $OWNER_HOME/.bashrc"
BASHRC="$OWNER_HOME/.bashrc"
FUNC='login() {
    if [ "${1:-}" = "router" ]; then
        shift
        sudo -n /usr/local/bin/h07-router "${1:-open}"
        return $?
    fi
    echo "usage: login router [info|login|open|nat|wan]" >&2
    return 2
}'
if ! grep -q 'login router' "$BASHRC" 2>/dev/null; then
  {
    printf '\n# >>> huou07 router >>>\n'
    printf '%s\n' "$FUNC"
    printf '# <<< huou07 router <<<\n'
  } >>"$BASHRC"
  chown "$OWNER:$OWNER" "$BASHRC"
fi

echo "== done. Open a new shell and run: login router"
