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
# Packaged (system) units: current names plus the pre-rename h07p-* names that an
# existing host still carries, plus the even older per-owner user units.
OLD_UNITS="/usr/lib/systemd/system/huou07-playground-helper.service /usr/lib/systemd/system/dsh.service /usr/lib/systemd/system/opencode-web.service /usr/lib/systemd/system/huou07-playground.service /usr/lib/systemd/system/h07p-helper.service /usr/lib/systemd/system/h07p-dsh.service /usr/lib/systemd/system/h07p-opencode.service"
OLD_USER_UNITS="dsh.service opencode-web.service h07p-helper.service h07p-dsh.service h07p-opencode.service"

log() { printf '\n== %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

[[ $(id -u) -ne 0 ]] || die "run as the owner account (huou07), not root"
[[ -x $BIN ]] || die "missing release binary: $BIN"
sudo -v || die "this cutover needs sudo; enter the owner's password to continue"
command -v systemctl >/dev/null || die "systemctl missing"
sudo true 2>/dev/null || die "passwordless sudo is required for the cutover"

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

mkdir -p "$UNITS"
# Retire the pre-rename units first: the new dsh.service and opencode-web.service
# reuse those exact filenames, so removing them afterwards would delete our own units.
log "Retiring pre-rename user units"
for unit in $OLD_USER_UNITS; do
  systemctl --user disable --now "$unit" >/dev/null 2>&1 || true
  rm -f "$UNITS/$unit"
done

log "Writing user units"
# huou07-playground-helper.service is WantedBy=default.target. Ordering it After=
# default.target closes a cycle and makes systemd delete the start jobs of the
# helper, the dashboard and the OpenCode worker at every boot ("Found ordering
# cycle on huou07-playground.service/start"). Order after the network instead.
cat >"$UNITS/huou07-playground-helper.service" <<EOF
[Unit]
Description=Huou07 Playground control helper (single user)
After=network-online.target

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
After=huou07-playground-helper.service
Wants=huou07-playground-helper.service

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
cat >"$UNITS/dsh.service" <<EOF
[Unit]
Description=DeepSeek Harness web (single user)
After=huou07-playground-helper.service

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
cat >"$UNITS/opencode-web.service" <<EOF
[Unit]
Description=OpenCode web (single user)
After=huou07-playground-helper.service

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

# Refuse to install a unit that is started by a target it also orders after:
# systemd reports "Found ordering cycle" at boot and silently drops the job.
for written in "$UNITS"/huou07-playground-helper.service "$UNITS"/huou07-playground.service \
    "$UNITS"/dsh.service "$UNITS"/opencode-web.service; do
  wanted=$(sed -n 's/^WantedBy=//p' "$written" | tr ' ' '\n' | sort -u)
  after=$(sed -n 's/^After=//p' "$written" | tr ' ' '\n' | sort -u)
  cycle=$(comm -12 <(printf '%s\n' "$wanted") <(printf '%s\n' "$after") | tr -d ' ')
  if [[ -n $cycle ]]; then
    # Nothing was enabled or started yet, so drop the bad units and stop here.
    rm -f "$UNITS"/huou07-playground-helper.service "$UNITS"/huou07-playground.service \
      "$UNITS"/dsh.service "$UNITS"/opencode-web.service
    die "$(basename "$written") both installs into and orders after '$cycle' (ordering cycle)"
  fi
done

rollback() {
  log "Rolling back to the packaged services"
  systemctl --user disable --now huou07-playground.service dsh.service opencode-web.service huou07-playground-helper.service >/dev/null 2>&1 || true
  sudo systemctl enable --now huou07-playground.service dsh.service opencode-web.service huou07-playground-helper.service >/dev/null 2>&1 || true
  exit 1
}

log "Stopping packaged services"
sudo systemctl disable --now dsh.service opencode-web.service huou07-playground.service huou07-playground-helper.service \
  h07p-dsh.service h07p-opencode.service h07p-helper.service \
  huou07-playground-power.timer huou07-playground-gpu.timer huou07-playground-wg-status.timer || true
log "Giving the owner account worker-owned files under $HOME_DIR (container storage keeps its idmapped ownership)"
sudo find "$HOME_DIR" -xdev \
  \( -path "$HOME_DIR/.local/share/containers" -o -path "$HOME_DIR/.local/share/docker" \) -prune -o \
  -not -user "$(id -u)" -exec chown -h "$(id -u):$(id -g)" {} +

log "Removing worker ACLs (this takes a minute)"
sudo setfacl -Rb "$HOME_DIR"

log "Starting the single-user stack"
systemctl --user daemon-reload
systemctl --user enable huou07-playground-helper.service huou07-playground.service dsh.service opencode-web.service
systemctl --user start huou07-playground-helper.service
sleep 1
systemctl --user start huou07-playground.service dsh.service opencode-web.service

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
  /etc/systemd/system/dsh.service.d /etc/systemd/system/opencode-web.service.d \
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
systemctl --user start huou07-playground-helper.service huou07-playground.service >/dev/null 2>&1 || true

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

log "Done"
echo "State:   $STATE"
echo "Config:  $CONFIG"
echo "Install: $INSTALL/current"
echo "Backup:  $STATE/root-backup.tar.gz and $BACKUP/"
