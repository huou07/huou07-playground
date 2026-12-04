#!/bin/sh
# Real dpkg lifecycle confined to a disposable root; never touches host services/data.
set -eu
# Fixed synthetic build timestamp; the disposable source copy need not contain .git.
SOURCE_DATE_EPOCH=1700000000
export SOURCE_DATE_EPOCH
TS_PACKAGE_FIXTURE=1
export TS_PACKAGE_FIXTURE
PATH=/usr/local/sbin:/usr/sbin:/sbin:$PATH
export PATH
repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
[ "$(uname -s)" = Linux ] || { echo 'Linux required' >&2; exit 1; }
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT HUP INT TERM
root="$fixture/root"
mkdir -p "$root/var/lib/dpkg" "$root/etc/systemd/system"
: > "$root/var/lib/dpkg/status"
printf '[Service]\nExecStart=/usr/bin/python3 /usr/local/libexec/ts/dsh-dashboard-launcher.py\nEnvironment=FIXTURE=retained\n' > "$root/etc/systemd/system/dsh.service"
printf '[Service]\nExecStart=/home/huou07/.local/bin/opencode web --hostname 127.0.0.1 --port 4097\n' > "$root/etc/systemd/system/opencode-web.service"
legacy_hash=$(sha256sum "$root/etc/systemd/system/dsh.service" "$root/etc/systemd/system/opencode-web.service")
# A harmless ELF verifies packaging mechanics; this is not real-service acceptance.
"$repo/tools/build-deb.sh" 0.0.1 /bin/true "$fixture/dist"
"$repo/tools/build-deb.sh" 0.0.1 /bin/true "$fixture/repeat"
cmp "$fixture/dist/turtle-shell_0.0.1_amd64.deb" "$fixture/repeat/turtle-shell_0.0.1_amd64.deb"
(cd "$fixture/dist" && sha256sum -c turtle-shell_0.0.1_amd64.deb.sha256)
"$repo/tools/build-deb.sh" 0.0.2 /bin/true "$fixture/dist"
dpkg_fixture() {
  dpkg --root="$root" --log="$fixture/dpkg.log" --force-script-chrootless --force-not-root --force-depends "$@"
}
dpkg_fixture --install "$fixture/dist/turtle-shell_0.0.1_amd64.deb"
[ ! -e "$root/etc/systemd/system/dsh.service" ]
# The dashboard UI is part of the package, not a checkout that happens to sit
# next to it. `STATIC_DIR=/opt/turtle-shell/current/web/static` is what the
# packaged `dashboard.env` hands the server, so a package without those files
# installs a service that answers no page at all. Checked against the installed
# root, and against the built archive before it is ever unpacked, because a
# missing file is only cheap to find here.
for asset in index.html app.js product.js product.css navigation.js navigation.css style.css terminal.js sw.js manifest.webmanifest vendor/xterm/xterm.js; do
  [ -f "$root/opt/turtle-shell/releases/0.0.1/web/static/$asset" ] || {
    echo "installed package is missing web/static/$asset" >&2
    exit 1
  }
  dpkg-deb --fsys-tarfile "$fixture/dist/turtle-shell_0.0.1_amd64.deb" \
    | tar -tf - | grep -Fqx "./opt/turtle-shell/releases/0.0.1/web/static/$asset" || {
      echo "package archive is missing web/static/$asset" >&2
      exit 1
    }
done
# The service must be pointed at the UI the package installed, not at a path a
# developer's checkout would provide.
grep -Fqx 'STATIC_DIR=/opt/turtle-shell/current/web/static' "$root/etc/turtle-shell/dashboard.env" || {
  echo 'packaged dashboard.env does not point STATIC_DIR at the bundled UI' >&2
  exit 1
}
[ ! -e "$root/usr/local/sbin/ts-harness" ]
[ "$(readlink "$root/opt/turtle-shell/current")" = '/opt/turtle-shell/releases/0.0.1' ]
printf 'synthetic apps\n' > "$root/var/lib/turtle-shell/apps.json"
printf 'synthetic auth policy\n' > "$root/var/lib/ts-control/policy.db"
printf 'synthetic private bytes\n' > "$root/var/lib/ts-private/nas/retained.txt"
state_hash=$(sha256sum "$root/var/lib/turtle-shell/apps.json" "$root/var/lib/ts-control/policy.db" "$root/var/lib/ts-private/nas/retained.txt")
dpkg_fixture --install "$fixture/dist/turtle-shell_0.0.2_amd64.deb"
[ "$(readlink "$root/opt/turtle-shell/current")" = '/opt/turtle-shell/releases/0.0.2' ]
[ "$state_hash" = "$(sha256sum "$root/var/lib/turtle-shell/apps.json" "$root/var/lib/ts-control/policy.db" "$root/var/lib/ts-private/nas/retained.txt")" ]
# A deliberately invalid installed release marker makes real dpkg postinst fail.
"$repo/tools/build-deb.sh" 0.0.3 /bin/true "$fixture/dist"
dpkg-deb --raw-extract "$fixture/dist/turtle-shell_0.0.3_amd64.deb" "$fixture/broken"
printf 'invalid/version\n' > "$fixture/broken/usr/lib/turtle-shell/version"
dpkg-deb --root-owner-group --build "$fixture/broken" "$fixture/dist/broken.deb"
if dpkg_fixture --install "$fixture/dist/broken.deb"; then
  echo 'Invalid upgrade unexpectedly configured successfully.' >&2
  exit 1
fi
case "$(readlink "$root/opt/turtle-shell/current")" in /opt/turtle-shell/releases/rollback-*) ;; *) exit 1;; esac
[ "$state_hash" = "$(sha256sum "$root/var/lib/turtle-shell/apps.json" "$root/var/lib/ts-control/policy.db" "$root/var/lib/ts-private/nas/retained.txt")" ]
printf 'failed migration\n' > "$root/var/lib/ts-control/policy.db"
DPKG_ROOT="$root" python3 "$repo/deploy/package/lifecycle.py" rollback
case "$(readlink "$root/opt/turtle-shell/current")" in /opt/turtle-shell/releases/rollback-*) ;; *) exit 1;; esac
[ "$state_hash" = "$(sha256sum "$root/var/lib/turtle-shell/apps.json" "$root/var/lib/ts-control/policy.db" "$root/var/lib/ts-private/nas/retained.txt")" ]
# postrm removal still works when Python and other non-essential tools are absent.
mkdir "$fixture/essential-bin"
for command in sed rm cp grep; do ln -s "$(command -v "$command")" "$fixture/essential-bin/$command"; done
DPKG_ROOT="$root" PATH="$fixture/essential-bin" /bin/sh "$repo/deploy/package/postrm" remove
dpkg_fixture --remove turtle-shell
[ "$legacy_hash" = "$(sha256sum "$root/etc/systemd/system/dsh.service" "$root/etc/systemd/system/opencode-web.service")" ]
[ "$state_hash" = "$(sha256sum "$root/var/lib/turtle-shell/apps.json" "$root/var/lib/ts-control/policy.db" "$root/var/lib/ts-private/nas/retained.txt")" ]
printf 'Environment=OWNER_CHANGED_AFTER_REMOVE=retained\n' >> "$root/etc/systemd/system/dsh.service"
legacy_hash=$(sha256sum "$root/etc/systemd/system/dsh.service" "$root/etc/systemd/system/opencode-web.service")
dpkg_fixture --purge turtle-shell
[ "$legacy_hash" = "$(sha256sum "$root/etc/systemd/system/dsh.service" "$root/etc/systemd/system/opencode-web.service")" ]
[ "$state_hash" = "$(sha256sum "$root/var/lib/turtle-shell/apps.json" "$root/var/lib/ts-control/policy.db" "$root/var/lib/ts-private/nas/retained.txt")" ]
# A fresh adoption after removal must preserve the owner's newer original configuration.
dpkg_fixture --install "$fixture/dist/turtle-shell_0.0.1_amd64.deb"
dpkg_fixture --remove turtle-shell
[ "$legacy_hash" = "$(sha256sum "$root/etc/systemd/system/dsh.service" "$root/etc/systemd/system/opencode-web.service")" ]
[ "$state_hash" = "$(sha256sum "$root/var/lib/turtle-shell/apps.json" "$root/var/lib/ts-control/policy.db" "$root/var/lib/ts-private/nas/retained.txt")" ]
echo 'PASS: repeat-build checksum, bundled dashboard UI in the package and installed root, isolated dpkg install/upgrade/failed-upgrade automatic rollback/manual rollback/remove/purge retained synthetic state and original owner unit files; real server installation acceptance remains separate.'
