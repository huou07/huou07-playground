#!/usr/bin/env bash
# Install the post-boot evidence check.
#
# After a reboot nobody is watching: the DDNS timer, the Kiri units and the
# tunnel have to come back without a human. This runs once per boot (90 s after
# boot, so the network has settled) and writes a report that also names what a
# client dials, so a regression is visible without re-deriving the topology.
#
# Usage: sudo deploy/boot-check/install.sh
set -euo pipefail

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
LIB=/usr/local/libexec/huou07-boot-check

[[ $(id -u) -eq 0 ]] || { echo "run as root (sudo $0)" >&2; exit 1; }

install -d -o root -g root -m 0755 "$LIB" /var/log/huou07-boot-check
install -o root -g root -m 0755 "$REPO/deploy/boot-check/verify.sh" "$LIB/verify.sh"

cat >/etc/systemd/system/huou07-boot-check.service <<'UNIT'
[Unit]
Description=Record post-boot evidence for the huou07 playground and its tunnel
After=network-online.target huou07-ddns.service
Wants=network-online.target

[Service]
Type=oneshot
# 45 s here plus the timer's 45 s keeps the sample after the tunnel re-handshake.
ExecStartPre=/bin/sleep 45
ExecStart=/usr/local/libexec/huou07-boot-check/verify.sh
UNIT

cat >/etc/systemd/system/huou07-boot-check.timer <<'UNIT'
[Unit]
Description=Capture the playground state once, 90 s after every boot

[Timer]
OnBootSec=90s
AccuracySec=5s
RemainAfterElapse=no
Unit=huou07-boot-check.service

[Install]
WantedBy=timers.target
UNIT

systemctl daemon-reload
systemctl enable --now huou07-boot-check.timer
echo "== done. Latest report: /var/log/huou07-boot-check/latest.txt"
