#!/usr/bin/env bash
# Install the IPv6 DDNS publisher and its timer.
#
# The WireGuard endpoint is published as a DNS-only AAAA record, so clients dial
# `vpn.<zone>` and survive a prefix change. The timer checks every 60 s: a
# PPPoE flap or power cut hands out a new prefix, and the tunnel only recovers
# once DNS follows it.
#
# Usage: sudo deploy/network/install-ddns.sh vpn.example.com
set -euo pipefail

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
RECORD=${1:-}
LIB=/usr/local/libexec/huou07-ddns
ENVF=/etc/huou07-playground/ddns.env
TOKEN=/etc/huou07-playground/cloudflare-ddns.token

[[ $(id -u) -eq 0 ]] || { echo "run as root (sudo $0)" >&2; exit 1; }
[[ -n $RECORD ]] || { echo "usage: sudo $0 <record name, e.g. vpn.example.com>" >&2; exit 1; }
[[ -s $TOKEN ]] || {
  echo "missing $TOKEN (a Cloudflare token with Zone.DNS:Edit on that zone)" >&2
  exit 1
}

echo "== installing $LIB/cloudflare_ddns.py"
install -d -o root -g root -m 0755 "$LIB"
install -o root -g root -m 0755 "$REPO/deploy/network/cloudflare_ddns.py" "$LIB/cloudflare_ddns.py"

install -d -o root -g root -m 0700 /etc/huou07-playground
if [[ ! -f $ENVF ]]; then
  cat >"$ENVF" <<ENV
# IPv6-only by design: this uplink's IPv4 sits behind carrier NAT, so an A
# record can only point at an address no client can reach.
DDNS_RECORD=$RECORD
WG_ENDPOINT_HOST=$RECORD
DDNS_IPV6_ONLY=1
ENV
  chmod 600 "$ENVF"
fi

echo "== writing units"
cat >/etc/systemd/system/huou07-ddns.service <<'UNIT'
[Unit]
Description=Publish the current IPv6 address to Cloudflare DDNS for the WireGuard endpoint
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
StateDirectory=huou07-ddns
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
StartLimitIntervalSec=0
EnvironmentFile=-/etc/huou07-playground/ddns.env
ExecStart=/usr/bin/python3 /usr/local/libexec/huou07-ddns/cloudflare_ddns.py --apply
UNIT

cat >/etc/systemd/system/huou07-ddns.timer <<'UNIT'
[Unit]
Description=Check the IPv6 address and republish the WireGuard endpoint every 60s

[Timer]
OnBootSec=20s
OnUnitActiveSec=60s
AccuracySec=1s
RandomizedDelaySec=0
Unit=huou07-ddns.service

[Install]
WantedBy=timers.target
UNIT

systemctl daemon-reload
systemctl enable --now huou07-ddns.timer

echo "== first run (read-write)"
systemctl start huou07-ddns.service || {
  echo "the first run failed; check: journalctl -u huou07-ddns -n 30" >&2
  exit 1
}
journalctl -u huou07-ddns -n 5 --no-pager
echo "== done. Verify with: dig +short AAAA $RECORD"
