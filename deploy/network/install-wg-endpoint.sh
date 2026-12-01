#!/usr/bin/env bash
# Install the wg-easy endpoint rewriter and its oneshot unit.
#
# wg-easy bakes the endpoint into every client config it generates, and it keeps
# that value in its own SQLite state. On this host that value was a literal WAN
# address, so a regenerated config dialled an address that had already moved.
# This unit rewrites the stored value to the DDNS hostname once per boot.
#
# Ordering matters: kiri-wg-easy.service is the unit that actually creates wg0
# here, and the drop-in orders this unit after it so the rewrite never races the
# container. Adjust the drop-in if the wg0-producing unit has another name.
#
# Usage: sudo deploy/network/install-wg-endpoint.sh vpn.example.com
set -euo pipefail

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
RECORD=${1:-}
LIB=/usr/local/libexec/huou07-net
ENVF=/etc/huou07-playground/ddns.env

[[ $(id -u) -eq 0 ]] || { echo "run as root (sudo $0)" >&2; exit 1; }
[[ -n $RECORD ]] || { echo "usage: sudo $0 <record name, e.g. vpn.example.com>" >&2; exit 1; }

echo "== installing $LIB/wg_endpoint.py"
install -d -o root -g root -m 0755 "$LIB"
install -o root -g root -m 0755 "$REPO/deploy/network/wg_endpoint.py" "$LIB/wg_endpoint.py"

install -d -o root -g root -m 0700 /etc/huou07-playground
if [[ ! -f $ENVF ]]; then
  printf 'DDNS_RECORD=%s\nWG_ENDPOINT_HOST=%s\nDDNS_IPV6_ONLY=1\n' "$RECORD" "$RECORD" >"$ENVF"
  chmod 600 "$ENVF"
elif ! grep -q '^WG_ENDPOINT_HOST=' "$ENVF"; then
  echo "WG_ENDPOINT_HOST=$RECORD" >>"$ENVF"
fi

echo "== writing unit and drop-in"
install -o root -g root -m 0644 \
  "$REPO/deploy/systemd/huou07-wg-endpoint.service" \
  /etc/systemd/system/huou07-wg-endpoint.service
install -d -o root -g root -m 0755 /etc/systemd/system/huou07-wg-endpoint.service.d
install -o root -g root -m 0644 \
  "$REPO/deploy/systemd/huou07-wg-endpoint.service.d/10-after-kiri-wg-easy.conf" \
  /etc/systemd/system/huou07-wg-endpoint.service.d/10-after-kiri-wg-easy.conf

systemctl daemon-reload
systemctl enable huou07-wg-endpoint.service

echo "== report (read-only)"
WG_ENDPOINT_HOST="$RECORD" /usr/bin/python3 "$LIB/wg_endpoint.py" || true
echo "== done. Apply once with: sudo systemctl start huou07-wg-endpoint.service"
