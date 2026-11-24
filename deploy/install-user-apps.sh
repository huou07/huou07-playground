#!/bin/sh
set -eu
# Install the owner's application containers under Kiri.
#
# Runs as root because Kiri's socket belongs to root:kiri and the owner is
# deliberately not in that group (a member can run containers as root, exactly
# like the old docker group). Everything that touches owner files or the owner's
# npm prefix runs through as_owner(), so file ownership and modes stay correct.
#
#   prepare    pinned CLIs, owner config, images, and a staging run
#   activate   install the units and start the applications
#   status     verify units, listeners and local health endpoints
#   deactivate stop the applications and hold the definitions aside

ACTION=${1:-prepare}
USER_NAME=huou07
HOME_DIR=/home/huou07
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
USER_UNITS="$HOME_DIR/.config/systemd/user"
SYSTEM_UNITS=/etc/systemd/system
KIRI_SOCKET=/run/kiri/docker.sock
KIRI_DOCKER=/usr/libexec/kiri/docker
APP_CONFIG="$HOME_DIR/.config/huou07-playground"
LITELLM_CONFIG="$HOME_DIR/.config/litellm"
OMNIROUTE_CONFIG="$HOME_DIR/.config/omniroute"
APP_DATA="$HOME_DIR/.local/share/huou07-playground"
TOOLS_DIR="$APP_DATA/tools"
READY_FILE="$APP_DATA/readiness.json"
PORTS="3080 4097 4000 20128 20129 20132"
DSH_VERSION=0.2.0-rc.2
ACP_VERSION=2.2.2
ADAPTER_VERSION=0.2.0-rc.2.9
PNPM_VERSION=11.7.0
LITELLM_IMAGE=ghcr.io/berriai/litellm:v1.104.2
POSTGRES_IMAGE=docker.io/library/postgres:16
OMNIROUTE_IMAGE=diegosouzapw/omniroute:3.8.51
REDIS_IMAGE=docker.io/library/redis:8.6.5-alpine
KIRI_UNITS="kiri-litellm-db kiri-litellm-proxy kiri-omniroute-redis kiri-omniroute kiri-wg-easy"
OWNER_UNITS="dsh.service opencode-web.service"

fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

as_owner() {
  runuser -u "$USER_NAME" -- /usr/bin/env \
    "HOME=$HOME_DIR" "USER=$USER_NAME" "LOGNAME=$USER_NAME" \
    "XDG_RUNTIME_DIR=/run/user/$(id -u "$USER_NAME")" \
    "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u "$USER_NAME")/bus" \
    "PATH=$HOME_DIR/.local/bin:/usr/local/bin:/usr/bin:/bin" \
    "$@"
}

owner_systemctl() {
  systemctl --machine="$USER_NAME@.host" --user "$@"
}

kiri() {
  DOCKER_HOST="unix://$KIRI_SOCKET" "$KIRI_DOCKER" "$@"
}

check_identity() {
  [ "$(id -u)" -eq 0 ] || fail "Run this installer as root (for example: sudo ./deploy/install-user-apps.sh $ACTION)."
  [ "$(id -un)" != "$USER_NAME" ] || fail 'This installer runs as root and drops to the owner for owner files.'
  [ -S "$KIRI_SOCKET" ] || fail "Kiri is not running: $KIRI_SOCKET is missing."
  [ -x "$KIRI_DOCKER" ] || fail "Kiri's docker CLI is missing: $KIRI_DOCKER"
  [ -x /usr/bin/curl ] || fail 'curl is required for local health checks.'
  [ -x /usr/bin/python3 ] || fail 'Python 3 is required for local protocol and health checks.'
  getent passwd "$USER_NAME" >/dev/null || fail "The $USER_NAME account is missing."
  [ "$(loginctl show-user "$USER_NAME" --property=Linger --value 2>/dev/null || true)" = yes ] \
    || fail "Enable lingering for $USER_NAME so user services survive logout and reboot."
  owner_systemctl show-environment >/dev/null 2>&1 \
    || fail "The $USER_NAME systemd user manager is unavailable."
  available_kib=$(df -Pk "$HOME_DIR" | awk 'NR == 2 {print $4}')
  [ -n "$available_kib" ] && [ "$available_kib" -ge 8388608 ] || fail 'At least 8 GiB of free space is required for the fresh images and app data.'
  if [ "$ACTION" != prepare ]; then
    for unit in dsh.service opencode-web.service; do
      unit_file="$ROOT/deploy/units/$unit"
      [ -f "$unit_file" ] || fail "Missing unit template: $unit_file"
    done
  fi
}

check_owner_tooling() {
  as_owner test -x "$HOME_DIR/.local/bin/opencode" || fail 'Install the native OpenCode CLI in ~/.local/bin first.'
  as_owner test -x "$HOME_DIR/.local/bin/codex" || fail 'Codex CLI is missing; install it through the official Codex instructions first.'
  command -v npm >/dev/null || fail 'npm is required to install DSH and ACP.'
  node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null) || fail 'Node.js is unavailable.'
  [ "$node_major" = 24 ] || fail 'Use the verified Node.js 24 runtime; the DSH adapter declares support for Node 22.19+ or 24+.'
}

check_clean_inputs() {
  # The existing owner OpenCode and Codex installations are deliberately reused.
  # Refuse container-name collisions in Kiri before anything is installed.
  for name in huou07-litellm-db huou07-litellm-proxy huou07-omniroute huou07-omniroute-redis; do
    if kiri container inspect "$name" >/dev/null 2>&1; then
      fail "A Kiri container already uses the new app name '$name'; inspect it before continuing."
    fi
  done
  for path in "$APP_CONFIG" "$APP_DATA" "$LITELLM_CONFIG" "$OMNIROUTE_CONFIG" "$USER_UNITS"; do
    [ ! -L "$path" ] || fail "Refusing a symlinked application path: $path"
  done
  for file in "$USER_UNITS/dsh.service" "$USER_UNITS/opencode-web.service"; do
    [ ! -L "$file" ] || fail "Refusing a symlinked app unit path: $file"
  done
}

check_package_version() {
  package_dir=$1
  expected=$2
  label=$3
  if [ -f "$package_dir/package.json" ]; then
    actual=$(node -e 'process.stdout.write(require(process.argv[1]).version || "")' "$package_dir/package.json" 2>/dev/null || true)
    [ "$actual" = "$expected" ] || fail "$label is already installed at a different version ($actual); review it before replacement."
  fi
}

install_cli_packages() {
  as_owner mkdir -p "$HOME_DIR/.local/lib/node_modules" "$HOME_DIR/.local/bin" "$TOOLS_DIR"
  check_package_version "$HOME_DIR/.local/lib/node_modules/@deepseek-ai/dsh" "$DSH_VERSION" 'DeepSeek Harness'
  check_package_version "$HOME_DIR/.local/lib/node_modules/@agentclientprotocol/codex-acp" "$ACP_VERSION" 'Codex ACP'
  if [ ! -f "$HOME_DIR/.local/lib/node_modules/@deepseek-ai/dsh/package.json" ] || \
     [ ! -f "$HOME_DIR/.local/lib/node_modules/@agentclientprotocol/codex-acp/package.json" ]; then
    as_owner npm install --global --prefix "$HOME_DIR/.local" --no-audit --no-fund \
      --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs \
      "@deepseek-ai/dsh@$DSH_VERSION" "@agentclientprotocol/codex-acp@$ACP_VERSION"
  fi
  # npm 11 otherwise skips these pinned dependencies' native/helper install scripts.
  as_owner npm rebuild --global --prefix "$HOME_DIR/.local" --no-audit --no-fund \
    --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs \
    @deepseek-ai/dsh-subprocess-local koffi node-pty @google/genai protobufjs

  pnpm_pkg="$TOOLS_DIR/node_modules/pnpm/package.json"
  if [ -f "$pnpm_pkg" ]; then
    actual=$(node -e 'process.stdout.write(require(process.argv[1]).version)' "$pnpm_pkg")
    [ "$actual" = "$PNPM_VERSION" ] || fail "The playground's scoped pnpm runtime is $actual, expected $PNPM_VERSION."
  else
    as_owner npm install --prefix "$TOOLS_DIR" --no-audit --no-fund "pnpm@$PNPM_VERSION"
  fi
  as_owner env "PATH=$TOOLS_DIR/node_modules/.bin:$HOME_DIR/.local/bin:/usr/local/bin:/usr/bin:/bin" \
    "$HOME_DIR/.local/bin/dsh" --version >/dev/null 2>&1 || true
  version=$(as_owner "$HOME_DIR/.local/bin/dsh" --version 2>/dev/null || true)
  [ "$version" = "$DSH_VERSION" ] || fail 'Installed DSH version did not match the pinned release.'
  as_owner "$HOME_DIR/.local/bin/codex-acp" --version >/dev/null
  pnpm_version=$(as_owner env "PATH=$TOOLS_DIR/node_modules/.bin:$HOME_DIR/.local/bin:/usr/local/bin:/usr/bin:/bin" pnpm --version 2>/dev/null || true)
  [ "$pnpm_version" = "$PNPM_VERSION" ] || fail 'The scoped pnpm runtime did not start at its pinned version.'

  profile="$HOME_DIR/.dsh/profiles/web/package.json"
  if [ -f "$profile" ]; then
    installed=$(node -e 'const p=require(process.argv[1]); process.stdout.write((p.dependencies||{})["@zaimokuza/dsh-acp-adapter"]||"")' "$profile")
    [ "$installed" = "$ADAPTER_VERSION" ] || fail "The existing DSH Web profile has a different ACP adapter spec ('$installed')."
  else
    as_owner env "DSH_HOME=$HOME_DIR/.dsh" "CODEX_HOME=$HOME_DIR/.codex" \
      "$HOME_DIR/.local/bin/dsh" plugin --profile web add "@zaimokuza/dsh-acp-adapter@$ADAPTER_VERSION"
  fi
  node - "$HOME_DIR/.dsh/profiles/web/node_modules/@zaimokuza/dsh-acp-adapter/package.json" "$ADAPTER_VERSION" <<'NODE'
const fs = require("node:fs");
const actual = JSON.parse(fs.readFileSync(process.argv[2], "utf8")).version;
if (actual !== process.argv[3]) process.exit(1);
NODE
  as_owner env "DSH_HOME=$HOME_DIR/.dsh" "CODEX_HOME=$HOME_DIR/.codex" \
    "$HOME_DIR/.local/bin/dsh" --profile web --dump-config >/dev/null 2>&1 \
    || fail 'DSH Web profile could not load its pinned plugin composition.'
}

check_acp_initialize() {
  as_owner python3 - "$HOME_DIR/.local/bin/codex-acp" "$HOME_DIR/.local/bin/opencode" <<'PY'
import json, select, subprocess, sys, time
request = json.dumps({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"huou07-readiness","version":"1"}}}) + "\n"
agents = (([sys.argv[1]], "Codex ACP"), ([sys.argv[2], "acp"], "OpenCode ACP"))
for command, label in agents:
    process = None
    try:
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   text=True, bufsize=1)
        assert process.stdin is not None and process.stdout is not None
        process.stdin.write(request)
        process.stdin.flush()
        deadline = time.monotonic() + 45
        response = None
        while time.monotonic() < deadline:
            ready, _, _ = select.select([process.stdout], [], [], 1)
            if not ready:
                if process.poll() is not None:
                    break
                continue
            line = process.stdout.readline()
            if not line and process.poll() is not None:
                break
            try:
                item = json.loads(line)
                if item.get("id") == 1:
                    response = item
                    break
            except json.JSONDecodeError:
                pass
        if not response or "error" in response or "result" not in response:
            raise RuntimeError
    except Exception:
        print(f"{label} ACP initialize failed (no model request was sent).", file=sys.stderr)
        raise SystemExit(1)
    finally:
        if process is not None:
            try:
                if process.stdin:
                    process.stdin.close()
                process.wait(timeout=5)
            except (OSError, subprocess.TimeoutExpired):
                process.terminate()
                process.wait(timeout=5)
            for stream in (process.stdout, process.stderr):
                if stream:
                    stream.close()
    print(f"{label} ACP initialize passed (no model request was sent).")
PY
}

ensure_config_files() {
  as_owner mkdir -p "$APP_CONFIG" "$LITELLM_CONFIG" "$OMNIROUTE_CONFIG" "$APP_DATA"
  as_owner chmod 0700 "$APP_CONFIG" "$LITELLM_CONFIG" "$OMNIROUTE_CONFIG" "$APP_DATA"
  if [ ! -f "$APP_CONFIG/opencode-web.env" ]; then
    pass=$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')
    write_secret_file "$APP_CONFIG/opencode-web.env" "OPENCODE_SERVER_USERNAME=opencode" "OPENCODE_SERVER_PASSWORD=$pass"
    unset pass
  fi
  if [ ! -f "$LITELLM_CONFIG/postgres.env" ]; then
    pgpass=$(python3 -c 'import secrets; print(secrets.token_urlsafe(36))')
    write_secret_file "$LITELLM_CONFIG/postgres.env" "POSTGRES_DB=litellm" "POSTGRES_USER=litellm" "POSTGRES_PASSWORD=$pgpass"
    unset pgpass
  fi
  if [ ! -f "$LITELLM_CONFIG/litellm.env" ]; then
    master=$(python3 -c 'import secrets; print("sk-" + secrets.token_hex(32))')
    salt=$(python3 -c 'import secrets; print("sk-" + secrets.token_hex(32))')
    dbpass=$(sed -n 's/^POSTGRES_PASSWORD=//p' "$LITELLM_CONFIG/postgres.env")
    [ -n "$dbpass" ] || fail 'The PostgreSQL password file is incomplete.'
    write_secret_file "$LITELLM_CONFIG/litellm.env" \
      "LITELLM_MASTER_KEY=$master" "LITELLM_SALT_KEY=$salt" \
      "DATABASE_URL=postgresql://litellm:$dbpass@127.0.0.1:5432/litellm" "STORE_MODEL_IN_DB=True"
    unset master salt dbpass
  fi
  if [ ! -f "$OMNIROUTE_CONFIG/omniroute.env" ]; then
    password=$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')
    jwt=$(python3 -c 'import secrets; print(secrets.token_urlsafe(48))')
    api_key_secret=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
    ws_secret=$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')
    write_secret_file "$OMNIROUTE_CONFIG/omniroute.env" \
      'DASHBOARD_PORT=20128' 'API_PORT=20129' 'LIVE_WS_PORT=20132' \
      'DATA_DIR=/app/data' 'REDIS_URL=redis://127.0.0.1:6379' 'REQUIRE_API_KEY=true' \
      "INITIAL_PASSWORD=$password" "JWT_SECRET=$jwt" "API_KEY_SECRET=$api_key_secret" \
      "OMNIROUTE_WS_BRIDGE_SECRET=$ws_secret" 'OMNIROUTE_MEMORY_MB=2048'
    unset password jwt api_key_secret ws_secret
  fi
  if [ ! -f "$LITELLM_CONFIG/config.yaml" ]; then
    as_owner sh -c "umask 077; printf 'model_list: []\n' > '$LITELLM_CONFIG/config.yaml'; chmod 0600 '$LITELLM_CONFIG/config.yaml'"
  fi
  # Kiri containers run as 1000:1000, so the owner must own the data directories.
  for dir in /var/lib/kiri-apps/litellm-postgres /var/lib/kiri-apps/omniroute /var/lib/kiri-apps/omniroute-redis; do
    install -d -o "$USER_NAME" -g "$USER_NAME" -m 0700 "$dir"
  done
  for file in "$APP_CONFIG/opencode-web.env" "$LITELLM_CONFIG/postgres.env" "$LITELLM_CONFIG/litellm.env" "$OMNIROUTE_CONFIG/omniroute.env"; do
    [ -f "$file" ] && [ ! -L "$file" ] || fail "Required application configuration is missing or symlinked: $file"
    [ "$(stat -c '%a' "$file")" = 600 ] || fail "Secret file must have mode 0600: $file"
    [ "$(stat -c '%U' "$file")" = "$USER_NAME" ] || fail "Secret file must belong to $USER_NAME: $file"
  done
}

write_secret_file() {
  target=$1
  shift
  tmp="$target.tmp.$$"
  umask 077
  ( set -C; printf '%s\n' "$@" > "$tmp" )
  chmod 0600 "$tmp"
  chown "$USER_NAME:$USER_NAME" "$tmp"
  mv "$tmp" "$target"
}

install_owner_units() {
  as_owner mkdir -p "$USER_UNITS"
  for unit in $OWNER_UNITS; do
    source="$ROOT/deploy/units/$unit"
    target="$USER_UNITS/$unit"
    [ -f "$source" ] || fail "Missing unit template: $source"
    if [ -e "$target" ]; then
      [ -f "$target" ] && [ ! -L "$target" ] || fail "Existing application file is not a regular file: $target"
      if ! cmp -s "$source" "$target"; then
        as_owner install -m 0644 "$source" "$target"
      fi
    else
      as_owner install -m 0644 "$source" "$target"
    fi
  done
}

install_kiri_units() {
  for unit in $KIRI_UNITS; do
    source="$ROOT/deploy/kiri/$unit.service"
    target="$SYSTEM_UNITS/$unit.service"
    [ -f "$source" ] || fail "Missing Kiri unit template: $source"
    if [ -e "$target" ]; then
      # Refuse to adopt an unrelated unit, but accept our own from an earlier run.
      grep -Fqx "$(sed -n '2p' "$source")" "$target" \
        || fail "An unrelated unit already exists at $target; refusing to replace it."
    fi
    install -o root -g root -m 0644 "$source" "$target"
    systemd-analyze verify "$target" 2>/dev/null || fail "Unit verification failed: $target"
  done
}

pull_images() {
  for image in "$LITELLM_IMAGE" "$POSTGRES_IMAGE" "$OMNIROUTE_IMAGE" "$REDIS_IMAGE"; do
    if kiri image inspect "$image" >/dev/null 2>&1; then
      printf 'Image ready: %s\n' "$image"
    else
      kiri pull "$image"
    fi
  done
}

write_readiness_marker() {
  commit=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || printf unknown)
  as_owner python3 - "$READY_FILE" "$commit" "$DSH_VERSION" "$ACP_VERSION" "$ADAPTER_VERSION" "$LITELLM_IMAGE" "$OMNIROUTE_IMAGE" <<'PY'
import json, os, sys, tempfile
path, commit, dsh, codex_acp, adapter, litellm, omniroute = sys.argv[1:]
data = {"commit": commit, "dsh": dsh, "codex_acp": codex_acp, "adapter": adapter, "litellm_image": litellm, "omniroute_image": omniroute}
fd, temporary = tempfile.mkstemp(prefix=".readiness-", dir=os.path.dirname(path))
try:
    with os.fdopen(fd, "w") as stream:
        json.dump(data, stream, sort_keys=True)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    os.chmod(temporary, 0o600)
    os.replace(temporary, path)
finally:
    if os.path.exists(temporary): os.unlink(temporary)
PY
}

prepare() {
  check_identity
  check_owner_tooling
  check_clean_inputs
  if login_status=$(as_owner "$HOME_DIR/.local/bin/codex" login status 2>&1) && printf '%s' "$login_status" | grep -qi 'logged in using chatgpt'; then
    printf 'Native Codex ChatGPT login detected (credentials hidden).\n'
  else
    printf 'OWNER_LOGIN_REQUIRED: native Codex CLI is not signed in.\n'
  fi
  if as_owner "$HOME_DIR/.local/bin/opencode" auth list >/dev/null 2>&1; then
    printf 'Native OpenCode authentication state is readable by its CLI (values hidden).\n'
  else
    printf 'OWNER_LOGIN_REQUIRED: OpenCode provider sign-in may be needed.\n'
  fi
  install_cli_packages
  check_acp_initialize
  ensure_config_files
  pull_images
  python3 "$ROOT/deploy/check-user-app-runtime.py"
  write_readiness_marker
  printf 'READY: packages, ACP initialize, owner config, images, and fresh container UI/persistence checks passed. Running services were not stopped.\n'
}

check_readiness_marker() {
  [ -f "$READY_FILE" ] && [ ! -L "$READY_FILE" ] || fail 'Readiness marker missing; run prepare from this checkout before activation.'
  commit=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || printf unknown)
  as_owner python3 - "$READY_FILE" "$commit" "$DSH_VERSION" "$ACP_VERSION" "$ADAPTER_VERSION" "$LITELLM_IMAGE" "$OMNIROUTE_IMAGE" <<'PY'
import json, sys
data = json.load(open(sys.argv[1]))
expected = dict(zip(("commit", "dsh", "codex_acp", "adapter", "litellm_image", "omniroute_image"), sys.argv[2:]))
if data != expected:
    print("Prepared state does not match this checkout and its pinned software versions.", file=sys.stderr)
    raise SystemExit(1)
PY
  [ -f "$HOME_DIR/.local/bin/dsh" ] && [ -f "$HOME_DIR/.local/bin/codex-acp" ] || fail 'Prepared CLI packages are missing.'
  for image in "$LITELLM_IMAGE" "$POSTGRES_IMAGE" "$OMNIROUTE_IMAGE" "$REDIS_IMAGE"; do
    kiri image inspect "$image" >/dev/null 2>&1 || fail "Prepared container image is missing: $image"
  done
  for file in "$APP_CONFIG/opencode-web.env" "$LITELLM_CONFIG/postgres.env" "$LITELLM_CONFIG/litellm.env" "$OMNIROUTE_CONFIG/omniroute.env"; do
    [ -f "$file" ] && [ ! -L "$file" ] || fail "Prepared application configuration is missing: $file"
  done
}

ports_free() {
  python3 - "$PORTS" <<'PY'
import socket, sys
busy = []
for port in map(int, sys.argv[1].split()):
    with socket.socket() as sock:
        try:
            sock.bind(("127.0.0.1", port))
        except OSError:
            busy.append(port)
if busy:
    print("After legacy retirement, ports still occupied: " + ", ".join(map(str, busy)), file=sys.stderr)
    raise SystemExit(1)
PY
}

activate() {
  check_identity
  check_readiness_marker
  ports_free
  install_owner_units
  install_kiri_units
  systemctl daemon-reload
  owner_systemctl daemon-reload
  # Kiri's units are ordinary system units, so they start like any other.
  systemctl enable kiri-litellm-db.service kiri-litellm-proxy.service kiri-omniroute-redis.service \
    kiri-omniroute.service kiri-wg-easy.service
  systemctl start kiri-litellm-db.service kiri-omniroute-redis.service
  systemctl start kiri-litellm-proxy.service kiri-omniroute.service
  systemctl start kiri-wg-easy.service
  owner_systemctl enable --now dsh.service opencode-web.service
  status
}

wait_for_http() {
  # The real OpenCode listens on 4097. Port 4096 is the helper's authenticated
  # forward, which needs an owner session rather than the app login, so a plain
  # readiness probe must ask 4097 directly.
  as_owner python3 "$ROOT/deploy/check-user-app-health.py" \
    --opencode-env "$APP_CONFIG/opencode-web.env" \
    --opencode-url "http://127.0.0.1:4097/global/health" \
    --dsh-token-file "$APP_DATA/run/dsh-url" \
    --litellm-url "http://127.0.0.1:4000/health/liveliness" \
    --omniroute-url "http://127.0.0.1:20128/api/health"
}

status() {
  check_identity
  for unit in $KIRI_UNITS; do
    systemctl is-active --quiet "$unit.service" || fail "System service is not active: $unit.service"
  done
  for unit in $OWNER_UNITS; do
    owner_systemctl is-active --quiet "$unit" || fail "User service is not active: $unit"
  done
  wait_for_http
  printf 'All application units and local health checks passed.\n'
}

deactivate() {
  check_identity
  hold="$APP_DATA/rollback/kiri-units"
  [ ! -e "$hold" ] && [ ! -L "$hold" ] || fail "Rollback holding path already exists: $hold"
  for unit in kiri-wg-easy kiri-omniroute kiri-omniroute-redis kiri-litellm-proxy kiri-litellm-db; do
    state=$(systemctl show --property=LoadState --value "$unit.service") || fail "Could not inspect unit: $unit.service"
    [ "$state" = not-found ] && continue
    systemctl stop "$unit.service" || fail "Could not stop: $unit.service"
    systemctl disable "$unit.service" >/dev/null 2>&1 || true
  done
  for unit in $OWNER_UNITS; do
    state=$(owner_systemctl show --property=LoadState --value "$unit") || fail "Could not inspect user unit: $unit"
    [ "$state" = not-found ] && continue
    owner_systemctl stop "$unit" || fail "Could not stop user unit: $unit"
    owner_systemctl disable "$unit" >/dev/null 2>&1 || true
  done
  mkdir -m 0700 -p "$hold"
  for unit in $KIRI_UNITS; do
    target="$SYSTEM_UNITS/$unit.service"
    [ ! -e "$target" ] || mv -- "$target" "$hold/"
  done
  systemctl daemon-reload
  printf 'Applications are stopped. Their Kiri units are held at %s; application data remains intact.\n' "$hold"
}

case "$ACTION" in
  prepare) prepare ;;
  activate) activate ;;
  status) status ;;
  deactivate) deactivate ;;
  *) fail 'Usage: deploy/install-user-apps.sh [prepare|activate|status|deactivate]' ;;
esac
