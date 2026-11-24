#!/bin/sh
# Actual kernel/UID checks inside a disposable mount namespace and synthetic chroot.
set -eu
if [ "${1:-}" != --inside ]; then
    [ "$(id -u)" = 0 ] || { echo 'Run this synthetic namespace test as root.' >&2; exit 1; }
    binary=$(realpath "${1:-target/release/h07p-server}")
    wrapper=$(realpath "$(dirname "$0")/../deploy/package/h07p-harness")
    fixture=$(mktemp -d /tmp/h07p-sandbox-fixture.XXXXXX)
    trap 'rm -rf "$fixture"' EXIT HUP INT TERM
    unshare --mount --fork "$0" --inside "$binary" "$fixture" "$wrapper"
    exit
fi
binary=$2
fixture=$3
wrapper=$4
mount --make-rprivate /
mkdir -p "$fixture/usr" "$fixture/proc" "$fixture/dev" "$fixture/etc" "$fixture/tmp" "$fixture/run" "$fixture/outside" "$fixture/var/lib/h07p-control" "$fixture/home/huou07/Projects" "$fixture/home/huou07/.local/bin" "$fixture/home/huou07/.dsh" "$fixture/home/huou07/.codex"
mount --bind /usr "$fixture/usr"
mount -o remount,bind,ro "$fixture/usr"
for directory in bin sbin lib lib64; do
    if [ -L "/$directory" ]; then
        ln -s "$(readlink "/$directory")" "$fixture/$directory"
    else
        mkdir "$fixture/$directory"
        mount --bind "/$directory" "$fixture/$directory"
        mount -o remount,bind,ro "$fixture/$directory"
    fi
done
mount -t proc proc "$fixture/proc"
mount -t tmpfs -o mode=0755 tmpfs "$fixture/dev"
mknod -m 666 "$fixture/dev/null" c 1 3
mknod -m 666 "$fixture/dev/urandom" c 1 9
mknod -m 666 "$fixture/dev/random" c 1 8
printf 'huou07:x:1000:1000:fixture:/home/huou07:/bin/sh\n' > "$fixture/etc/passwd"
printf 'huou07:x:1000:\n' > "$fixture/etc/group"
printf 'passwd: files\ngroup: files\n' > "$fixture/etc/nsswitch.conf"
printf '127.0.0.1 localhost\n' > "$fixture/etc/hosts"
[ ! -f /etc/ld.so.cache ] || cp /etc/ld.so.cache "$fixture/etc/ld.so.cache"
cp "$binary" "$fixture/h07p-server"
mkdir -p "$fixture/opt/huou07-playground/current/bin"
ln "$fixture/h07p-server" "$fixture/opt/huou07-playground/current/bin/h07p-server"
chmod 0755 "$fixture" "$fixture/home" "$fixture/home/huou07" "$fixture/tmp"
chmod 0700 "$fixture/home/huou07/.codex"
printf 'synthetic outside\n' > "$fixture/outside/secret"
printf 'synthetic peer\n' > "$fixture/home/huou07/.codex/private"
printf 'synthetic root descriptor\n' > "$fixture/inherited"
ln -s /outside/secret "$fixture/home/huou07/Projects/escape"
cat > "$fixture/home/huou07/.local/bin/dsh" <<'PY'
#!/usr/bin/python3
import os
from pathlib import Path
import sys

# Single-user launcher: the harness runs as the owner with a scrubbed
# environment. No identity change, no Landlock rules, no private scratch dir.
assert os.environ.get('H07P_FIXTURE_SECRET') is None, 'ambient secret survived env_clear()'
assert os.environ['HOME'] == '/home/huou07'
assert os.environ['USER'] == 'huou07' and os.environ['LOGNAME'] == 'huou07'
assert os.environ['DSH_HOME'] == '/home/huou07/.dsh'
assert os.environ['CODEX_HOME'] == '/home/huou07/.codex'
assert os.environ['GIT_CONFIG_COUNT'] == '0'
assert os.environ['GIT_CONFIG_PARAMETERS'].startswith("'safe.directory=/home/huou07")
assert os.environ['TMPDIR'], 'TMPDIR must be set'
assert 'H07P_ALLOW' not in os.environ and 'NODE_OPTIONS' not in os.environ, 'unexpected ambient variable survived'
Path('/home/huou07/Projects/launched').write_text(' '.join(sys.argv[1:]))
PY
chmod 0755 "$fixture/home/huou07/.local/bin/dsh"
for preset in none minimal strict balance; do
    printf '{"preset":"%s","workspace":"/home/huou07/Projects","rules":[]}\n' "$preset" > "$fixture/var/lib/h07p-control/policy.json"
    H07P_FIXTURE_SECRET=must-not-survive chroot "$fixture" /h07p-server worker dsh "$preset" 9< "$fixture/inherited"
done
rm -f "$fixture/home/huou07/Projects/launched"
chroot "$fixture" /h07p-server worker dsh fixture 'literal$VALUE' 'arg with spaces'
grep -qx 'fixture literal.\{1\}VALUE arg with spaces\|fixture literal\$VALUE arg with spaces' "$fixture/home/huou07/Projects/launched"
echo 'PASS: single-user launcher clears the environment, keeps owner identity and forwards arguments unchanged.'
# /usr is a read-only bind. Shadow only /usr/local inside this private namespace.
mount -t tmpfs -o mode=0755 tmpfs "$fixture/usr/local"
mkdir -p "$fixture/usr/local/libexec/h07p"
cat > "$fixture/usr/local/libexec/h07p/dsh-dashboard-launcher.py" <<'PY'
import os
import sys
assert os.getuid() == 0, 'chroot fixture runs as root; the launcher must not change identity'
for byte in b'Authorization: Bearer synthetic-web-credential\nnormal startup\n':
    os.write(1, bytes([byte]))
os.write(2, b'-----BEGIN PRIVATE KEY-----\nsynthetic-private-body\n-----END PRIVATE KEY-----\nnormal diagnostic\n')
PY
chroot "$fixture" /h07p-server worker dsh --web > "$fixture/web-output" 2> "$fixture/web-error"
if grep -q 'synthetic-web-credential\|synthetic-private-body' "$fixture/web-output" "$fixture/web-error"; then
    echo 'Native secret reached web-service output.' >&2; exit 1
fi
grep -q 'normal startup' "$fixture/web-output"
grep -q 'normal diagnostic' "$fixture/web-error"
echo 'PASS: web harness output is redacted before parent output; normal diagnostics retained.'
cp "$wrapper" "$fixture/h07p-harness"
chmod 0755 "$fixture/h07p-harness"
cat > "$fixture/fake-systemd-run" <<'PY'
#!/usr/bin/python3
import os
import sys
args = sys.argv[1:]
assert '--wait' in args and '--collect' in args and '--expand-environment=no' in args
assert '--property=KillMode=control-group' in args
assert '--property=NoNewPrivileges=yes' in args
assert any(value.startswith('--unit=h07p-worker-dsh-') for value in args)
assert '--working-directory=/home/huou07/Projects' in args
assert ('--pty' in args) == (os.isatty(0) and os.isatty(1))
assert ('--pipe' in args) != ('--pty' in args)
assert args[-6:] == ['/opt/huou07-playground/current/bin/h07p-server', 'worker', 'dsh', 'fixture', 'literal$VALUE', 'arg with spaces']
print('PASS: owner CLI revocable cgroup arguments and ' + ('PTY' if '--pty' in args else 'pipe') + ' transport')
PY
chmod 0755 "$fixture/fake-systemd-run"
# Replace only this namespace's read-only runtime bind; no host binary is changed.
mount --bind "$fixture/fake-systemd-run" "$fixture/usr/bin/systemd-run"
chroot "$fixture" /h07p-harness dsh fixture 'literal$VALUE' 'arg with spaces'
script --return --quiet --command "chroot '$fixture' /h07p-harness dsh fixture 'literal\$VALUE' 'arg with spaces'" /dev/null
