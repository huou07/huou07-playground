#!/usr/bin/env bash
# Convert the packaged multi-account Playground into a plain single-user install.
# Everything (dashboard, helper, DSH, OpenCode) runs as the login user; paths are
# standard XDG locations; worker accounts, ACLs, the root helper and the
# system-services are removed.
#
# Privilege: asks for the owner's sudo password once up front, then relies on
# sudo's credential cache. It never requires NOPASSWD.
set -euo pipefail

REPO=${REPO:-$HOME/Projects/H07P}
BIN=${BIN:-$REPO/target/release/h07p-server}
HOME_DIR=${HOME:?}
INSTALL=$HOME_DIR/.local/lib/huou07-playground
CONFIG=$HOME_DIR/.config/huou07-playground
STATE=$HOME_DIR/.local/share/huou07-playground
UNITS=$HOME_DIR/.config/systemd/user
STAMP=$(date +%Y%m%d-%H%M%S)
BACKUP=$STATE/backups/$STAMP
RELEASE=$INSTALL/releases/$STAMP
OLD_UNITS="/usr/lib/systemd/system/h07p-helper.service /usr/lib/systemd/system/h07p-dsh.service /usr/lib/systemd/system/h07p-opencode.service /usr/lib/systemd/system/huou07-playground.service"
OLD_USER_UNITS="dsh.service opencode-web.service"

log() { printf '\n== %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

[[ $(id -u) -ne 0 ]] || die "run as the owner account (huou07), not root"
[[ -x $BIN ]] || die "missing release binary: $BIN"
command -v systemctl >/dev/null || die "systemctl missing"
sudo -v || die "this cutover needs sudo; enter the owner's password to continue"

log "Backing up the packaged layout to $BACKUP"
mkdir -p "$BACKUP" "$STATE"
sudo tar -C / -czf "$STATE/root-backup.tar.gz" \
  etc/huou07-playground var/lib/huou07-playground var/lib/h07p-control \
  var/lib/h07p-private opt/huou07-playground usr/lib/huou07-playground \
  usr/local/libexec/h07p etc/h07p-workers var/backups/h07p-harness-workers \
  2>/dev/null || true
sudo chown "$(id -u):$(id -g)" "$STATE/root-backup.tar.gz"
UNIT_PATHS=()
for u in $OLD_UNITS; do UNIT_PATHS+=("${u#/}"); done
sudo tar -C / -czf "$BACKUP/system-units.tar.gz" "${UNIT_PATHS[@]}" 2>/dev/null || true
sudo chown "$(id -u):$(id -g)" "$BACKUP/system-units.tar.gz"
getent passwd >"$BACKUP/passwd.txt"; getent group >"$BACKUP/group.txt"
sudo getfacl -p "$HOME_DIR" >"$BACKUP/acl.before" 2>/dev/null || true
sudo chown "$(id -u):$(id -g)" "$BACKUP/acl.before" 2>/dev/null || true

log "Installing release $STAMP"
mkdir -p "$RELEASE/bin" "$RELEASE/web/static" "$RELEASE/deploy" "$RELEASE/libexec"
install -m 755 "$BIN" "$RELEASE/bin/h07p-server"
cp -a "$REPO/web/static/." "$RELEASE/web/static/"
if [[ -f $REPO/deploy/gitleaks.toml ]]; then
  install -m 644 "$REPO/deploy/gitleaks.toml" "$RELEASE/deploy/gitleaks.toml"
else
  sudo cat /opt/huou07-playground/current/deploy/gitleaks.toml >"$RELEASE/deploy/gitleaks.toml"
fi
LAUNCHER=/usr/local/libexec/h07p/dsh-dashboard-launcher.py
if sudo test -f "$LAUNCHER"; then
  sudo cat "$LAUNCHER" >"$RELEASE/libexec/dsh-dashboard-launcher.py"
elif [[ -f $HOME_DIR/.local/share/huou07-playground/dsh-dashboard-launcher.py ]]; then
  cp "$HOME_DIR/.local/share/huou07-playground/dsh-dashboard-launcher.py" "$RELEASE/libexec/dsh-dashboard-launcher.py"
else
  die "DSH dashboard launcher not found"
fi
chmod 755 "$RELEASE/libexec/dsh-dashboard-launcher.py"
ln -sfn "$RELEASE" "$INSTALL/current"

log "Writing single-user configuration"
mkdir -p "$CONFIG" "$STATE/nas" "$STATE/run" "$STATE/control" "$STATE/backups"
cat >"$CONFIG/dashboard.env" <<EOF
HOST=127.0.0.1
PORT=8765
STATIC_DIR=$INSTALL/current/web/static
APPS_FILE=$STATE/apps.json
H07P_STATE_DIR=$STATE
H07P_NAS_DIR=$STATE/nas
H07P_CONTROL_DIR=$STATE/control
H07P_PRIVATE_SERVICES=$CONFIG/private-services.json
H07P_DSH_LAUNCHER=$INSTALL/current/libexec/dsh-dashboard-launcher.py
DSH_URL_FILE=$STATE/run/dsh-url
H07P_SCANNER_CONFIG=$INSTALL/current/deploy/gitleaks.toml
POWER_FILE=/var/lib/huou07-playground-power/sample.json
GPU_FILE=/var/lib/huou07-playground-gpu/sample.json
WG_STATUS_FILE=/var/lib/huou07-wg-easy-status/status.json
H07P_HTTPS=true
EOF
chmod 600 "$CONFIG/dashboard.env"
if sudo test -f /etc/huou07-playground/private-services.json; then
  sudo cat /etc/huou07-playground/private-services.json >"$CONFIG/private-services.json"
fi
chmod 600 "$CONFIG/private-services.json"
[[ -f $CONFIG/opencode-web.env ]] || touch "$CONFIG/opencode-web.env"
chmod 600 "$CONFIG/opencode-web.env"

log "Migrating registry, owner database and NAS"
if sudo test -f /var/lib/huou07-playground/apps.json; then
  sudo cat /var/lib/huou07-playground/apps.json >"$STATE/apps.json"
fi
if sudo test -f /var/lib/huou07-playground/owner.db; then
  sudo cat /var/lib/huou07-playground/owner.db >"$STATE/owner.db"
fi
if [[ -d /var/lib/h07p-private/nas ]]; then
  sudo cp -a /var/lib/h07p-private/nas/. "$STATE/nas/"
fi
sudo chown -R "$(id -u):$(id -g)" "$STATE" "$CONFIG"

log "Writing user units"
mkdir -p "$UNITS"
cat >"$UNITS/h07p-helper.service" <<EOF
[Unit]
Description=Huou07 Playground control helper (single user)
After=default.target

[Service]
Type=simple
EnvironmentFile=$CONFIG/dashboard.env
ExecStart=$INSTALL/current/bin/h07p-server helper
Restart=on-failure
RestartSec=3
UMask=0077

[Install]
WantedBy=default.target
EOF
cat >"$UNITS/huou07-playground.service" <<EOF
[Unit]
Description=Huou07 Playground dashboard (single user)
After=h07p-helper.service
Wants=h07p-helper.service

[Service]
Type=simple
EnvironmentFile=$CONFIG/dashboard.env
ExecStart=$INSTALL/current/bin/h07p-server
Restart=on-failure
RestartSec=3
UMask=0077

[Install]
WantedBy=default.target
EOF
cat >"$UNITS/h07p-dsh.service" <<EOF
[Unit]
Description=DeepSeek Harness web (single user)
After=h07p-helper.service

[Service]
Type=simple
EnvironmentFile=$CONFIG/dashboard.env
ExecStart=$INSTALL/current/bin/h07p-server worker dsh --web
Restart=on-failure
RestartSec=3
UMask=0077

[Install]
WantedBy=default.target
EOF
cat >"$UNITS/h07p-opencode.service" <<EOF
[Unit]
Description=OpenCode web (single user)
After=h07p-helper.service

[Service]
Type=simple
EnvironmentFile=$CONFIG/dashboard.env
EnvironmentFile=$CONFIG/opencode-web.env
ExecStart=$INSTALL/current/bin/h07p-server worker opencode --web
Restart=on-failure
RestartSec=3
UMask=0077

[Install]
WantedBy=default.target
EOF

rollback() {
  log "Rolling back to the packaged services"
  systemctl --user disable --now huou07-playground.service h07p-dsh.service h07p-opencode.service h07p-helper.service >/dev/null 2>&1 || true
  sudo systemctl enable --now huou07-playground.service h07p-dsh.service h07p-opencode.service h07p-helper.service >/dev/null 2>&1 || true
  exit 1
}

log "Stopping packaged services"
sudo systemctl disable --now h07p-dsh.service h07p-opencode.service huou07-playground.service h07p-helper.service \
  huou07-playground-power.timer huou07-playground-gpu.timer huou07-playground-wg-status.timer || true
for unit in $OLD_USER_UNITS; do
  systemctl --user disable --now "$unit" >/dev/null 2>&1 || true
  rm -f "$UNITS/$unit"
done

log "Giving the owner account worker-owned files under $HOME_DIR (container storage keeps its idmapped ownership)"
sudo find "$HOME_DIR" -xdev \
  \( -path "$HOME_DIR/.local/share/containers" -o -path "$HOME_DIR/.local/share/docker" \) -prune -o \
  -not -user "$(id -u)" -exec chown -h "$(id -u):$(id -g)" {} +

log "Removing worker ACLs (this takes a minute)"
sudo setfacl -Rb "$HOME_DIR"

log "Starting the single-user stack"
systemctl --user disable --now dsh.service opencode-web.service >/dev/null 2>&1 || true
systemctl --user daemon-reload
systemctl --user enable h07p-helper.service huou07-playground.service h07p-dsh.service h07p-opencode.service
systemctl --user start h07p-helper.service
sleep 1
systemctl --user start huou07-playground.service h07p-dsh.service h07p-opencode.service

log "Verifying health"
for i in $(seq 1 30); do
  health=$(curl -fsS -m 2 http://127.0.0.1:8765/api/health 2>/dev/null || true)
  [[ $health == *'"ok":true'* ]] && break
  sleep 1
done
[[ ${health:-} == *'"ok":true'* ]] || { echo "dashboard health failed: ${health:-none}" >&2; journalctl --user -u huou07-playground.service -n 40 --no-pager || true; rollback; }
printf 'dashboard: %s\n' "$health"
for port in 3080 4097; do
  ok=""
  for i in $(seq 1 45); do
    if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then ok=1; break; fi
    sleep 1
  done
  [[ -n $ok ]] || { echo "port $port did not come up" >&2; journalctl --user -n 40 --no-pager || true; rollback; }
  printf 'port %s: up\n' "$port"
done

log "Checking that every service runs as $(id -un)"
ps -o user=,pid=,cmd= -C h07p-server | sed 's/^/  /'
ps -u "$(id -un)" -o pid=,cmd= | grep -E 'h07p-server|dsh.web|opencode' | sed 's/^/  /' || true

log "Removing worker accounts and groups"
for user in huou07-playground h07p-lab dsh-worker codex-worker opencode-worker; do
  sudo userdel "$user" 2>/dev/null || true
done
for group in huou07-playground huou07-dsh-link dsh-worker codex-worker opencode-worker; do
  sudo groupdel "$group" 2>/dev/null || true
done

log "Removing packaged paths"
sudo rm -rf /etc/huou07-playground /etc/systemd/system/h07p-dsh.service.d \
  /var/lib/huou07-playground /var/lib/h07p-control /var/lib/h07p-private \
  /var/lib/h07p-lab-home /var/lib/huou07-playground-power \
  /var/lib/huou07-playground-gpu /var/lib/huou07-wg-easy-status \
  /opt/huou07-playground /run/h07p /run/huou07-dsh-link \
  /usr/lib/huou07-playground /usr/local/libexec/h07p /etc/h07p-workers \
  /var/backups/h07p-harness-workers /var/lib/huou07-playground-power \
  /var/lib/huou07-playground-gpu /var/lib/huou07-wg-easy-status
sudo rm -f $OLD_UNITS
sudo systemctl daemon-reload
systemctl --user daemon-reload
systemctl --user start h07p-helper.service huou07-playground.service >/dev/null 2>&1 || true

log "Installing hardware samplers (CPU power, Intel GPU, WireGuard status)"
sudo install -d -o root -g root -m 0755 /usr/local/libexec/h07p
sudo install -o root -g root -m 0755 "$REPO/deploy/power.py" /usr/local/libexec/h07p/power.py
sudo install -o root -g root -m 0755 "$REPO/deploy/gpu.py" /usr/local/libexec/h07p/gpu.py
for sampler in power gpu; do
  sed "s|/opt/huou07-playground/current/deploy/|/usr/local/libexec/h07p/|" \
    "$REPO/deploy/systemd/huou07-playground-$sampler.service" \
    | sudo tee /etc/systemd/system/huou07-playground-$sampler.service >/dev/null
  sudo install -m 0644 "$REPO/deploy/systemd/huou07-playground-$sampler.timer" \
    /etc/systemd/system/huou07-playground-$sampler.timer
done
sudo install -m 0644 "$REPO/deploy/systemd/huou07-playground-wg-status.service" /etc/systemd/system/huou07-playground-wg-status.service
sudo install -m 0644 "$REPO/deploy/systemd/huou07-playground-wg-status.timer" /etc/systemd/system/huou07-playground-wg-status.timer
sudo systemctl daemon-reload
sudo systemctl enable --now huou07-playground-power.timer huou07-playground-gpu.timer huou07-playground-wg-status.timer >/dev/null

log "Installing the relay guard"
# Without this the tunnel entry point is never checked: wg0 is re-created by the
# container unit, and a stale SO_BINDTODEVICE relay silently drops every packet.
install -m 0755 "$REPO/deploy/wg-relay-guard.py" "$HOME_DIR/.local/bin/huou07-wg-relay-guard.py"
cat >"$UNITS/huou07-wg-relay-guard.service" <<EOF
[Unit]
Description=Guard the Playground relays against wg0 being re-created
Documentation=https://github.com/huou07/huou07-playground/blob/main/docs/SECURITY.md
# Runs in the owner's user manager because the units it restarts live there.
After=huou07-playground.service huou07-playground-helper.service

[Service]
Type=simple
ExecStart=/usr/bin/python3 %h/.local/bin/huou07-wg-relay-guard.py --apply --interval 20
Restart=always
RestartSec=10
# The guard is a passive observer; it never needs to write anywhere.
NoNewPrivileges=yes
PrivateTmp=yes
UMask=0077

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now huou07-wg-relay-guard.service >/dev/null 2>&1 || true

log "Leaving the tunnel terminator and container units to their own installers"
echo "Templates: $REPO/deploy/caddy/Caddyfile and $REPO/deploy/kiri/*.service"
echo "They bind 10.8.0.1, so they are installed only after the WireGuard unit exists."

log "Done"
echo "State:   $STATE"
echo "Config:  $CONFIG"
echo "Install: $INSTALL/current"
echo "Backup:  $STATE/root-backup.tar.gz and $BACKUP/"
