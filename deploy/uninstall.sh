#!/bin/sh
set -eu

ROOT=/opt/turtle-shell
SERVICE=turtle-shell.service
POWER_SERVICE=turtle-shell-power.service
POWER_TIMER=turtle-shell-power.timer
GPU_SERVICE=turtle-shell-gpu.service
GPU_TIMER=turtle-shell-gpu.timer

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this script as root (for example: sudo ./deploy/uninstall.sh)." >&2
  exit 1
fi
if [ -e "/etc/systemd/system/$SERVICE" ] && ! grep -Fq 'ExecStart=/usr/bin/python3 /opt/turtle-shell/current/web/app.py' "/etc/systemd/system/$SERVICE"; then
  echo "An unrelated $SERVICE unit exists; refusing to remove it." >&2
  exit 1
fi
if [ -e "/etc/systemd/system/$POWER_SERVICE" ] && ! grep -Fq 'ExecStart=/usr/bin/python3 /opt/turtle-shell/current/deploy/power.py' "/etc/systemd/system/$POWER_SERVICE"; then
  echo "An unrelated $POWER_SERVICE unit exists; refusing to remove it." >&2
  exit 1
fi
if [ -e "/etc/systemd/system/$POWER_TIMER" ] && ! grep -Fq "Unit=$POWER_SERVICE" "/etc/systemd/system/$POWER_TIMER"; then
  echo "An unrelated $POWER_TIMER unit exists; refusing to remove it." >&2
  exit 1
fi
if [ -e "/etc/systemd/system/$GPU_SERVICE" ] && ! grep -Fq 'ExecStart=/usr/bin/python3 /opt/turtle-shell/current/deploy/gpu.py' "/etc/systemd/system/$GPU_SERVICE"; then
  echo "An unrelated $GPU_SERVICE unit exists; refusing to remove it." >&2
  exit 1
fi
if [ -e "/etc/systemd/system/$GPU_TIMER" ] && ! grep -Fq "Unit=$GPU_SERVICE" "/etc/systemd/system/$GPU_TIMER"; then
  echo "An unrelated $GPU_TIMER unit exists; refusing to remove it." >&2
  exit 1
fi
if [ -x "$(dirname "$0")/remove-wg-private-web-access.sh" ]; then
  "$(dirname "$0")/remove-wg-private-web-access.sh"
fi
if [ -x "$(dirname "$0")/remove-wg-udp-access.sh" ]; then
  "$(dirname "$0")/remove-wg-udp-access.sh"
fi
if systemctl is-active --quiet "$SERVICE"; then
  systemctl stop "$SERVICE"
fi
systemctl disable "$SERVICE" >/dev/null 2>&1 || true
rm -f "/etc/systemd/system/$SERVICE"
systemctl disable --now "$POWER_TIMER" >/dev/null 2>&1 || true
systemctl stop "$POWER_SERVICE" >/dev/null 2>&1 || true
rm -f "/etc/systemd/system/$POWER_SERVICE" "/etc/systemd/system/$POWER_TIMER"
systemctl disable --now "$GPU_TIMER" >/dev/null 2>&1 || true
systemctl stop "$GPU_SERVICE" >/dev/null 2>&1 || true
rm -f "/etc/systemd/system/$GPU_SERVICE" "/etc/systemd/system/$GPU_TIMER"
systemctl daemon-reload
rm -rf /var/lib/turtle-shell-gpu
rm -rf "$ROOT"
echo "Removed Turtle Shell code and service. The dedicated system account was retained."
