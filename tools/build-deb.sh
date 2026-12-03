#!/bin/sh
# Build an already-compiled Linux amd64 release; never builds or installs on the host.
set -eu
repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
version=${1:?Usage: tools/build-deb.sh VERSION [BINARY] [OUTPUT_DIR]}
binary=${2:-$repo/target/release/ts-server}
out=${3:-$repo/dist}
case "$version" in *[!0-9A-Za-z.+~:-]*|'') echo 'Invalid Debian version' >&2; exit 2;; esac
dpkg --validate-version "$version"
case "$(file -b "$binary")" in *ELF*64-bit*x86-64*) ;; *) echo 'Expected Linux amd64 ELF binary' >&2; exit 2;; esac
glibc=$(objdump -T "$binary" | sed -n 's/.*(GLIBC_\([0-9.]*\)).*/\1/p' | sort -V | tail -n 1)
glibc=${glibc:-2.34}
SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-$(git -C "$repo" show -s --format=%ct HEAD)}
export SOURCE_DATE_EPOCH
audit_dir=${TS_RELEASE_AUDIT_DIR:-$repo/artifacts/release-audit}
if [ "${TS_PACKAGE_FIXTURE:-0}" != 1 ] && { [ ! -f "$audit_dir/THIRD_PARTY_LICENSES.txt" ] || [ ! -f "$audit_dir/sbom.cdx.json" ]; }; then
  echo 'Generate release audit artifacts first (or set TS_RELEASE_AUDIT_DIR).' >&2
  exit 2
fi
if [ "${TS_PACKAGE_FIXTURE:-0}" != 1 ]; then
  python3 - "$audit_dir/report.json" "$repo/Cargo.lock" <<'PY'
import hashlib, json, pathlib, sys
report = json.loads(pathlib.Path(sys.argv[1]).read_text())
assert report.get('status') == 'pass', 'Release audit is incomplete or failed'
assert report.get('lockfile_sha256') == hashlib.sha256(pathlib.Path(sys.argv[2]).read_bytes()).hexdigest(), 'Release audit does not match Cargo.lock'
PY
fi
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT HUP INT TERM
release="$stage/opt/turtle-shell/releases/$version"
install -d "$release/bin" "$release/web" "$release/deploy" "$stage/DEBIAN" "$stage/usr/lib/systemd/system" "$stage/usr/lib/turtle-shell" "$stage/etc/turtle-shell"
install -m 0755 "$binary" "$release/bin/ts-server"
strip --strip-unneeded "$release/bin/ts-server"
cp -R "$repo/web/static" "$release/web/static"
find "$release/web/static" -type f \( -name '._*' -o -name '.DS_Store' \) -delete
# Minify the packaged copy only: the repository keeps readable sources, while
# the artifact a phone downloads over 4G gets the smaller equivalent. Missing
# terser is not a failure, the script then leaves the files untouched.
if command -v node >/dev/null 2>&1; then
  node "$repo/tools/minify-web-assets.mjs" "$release/web/static"
fi
for collector in power.py gpu.py wg_status.py; do install -m 0755 "$repo/deploy/$collector" "$release/deploy/$collector"; done
install -m 0644 "$repo/deploy/private-services.json" "$release/deploy/private-services.json"
install -m 0644 "$repo/deploy/private-services.json" "$stage/etc/turtle-shell/private-services.json"
install -m 0644 "$repo/deploy/package/dashboard.env" "$stage/etc/turtle-shell/dashboard.env"
install -m 0644 "$repo/deploy/package/"*.service "$stage/usr/lib/systemd/system/"
install -m 0755 "$repo/deploy/package/lifecycle.py" "$stage/usr/lib/turtle-shell/lifecycle.py"
install -d "$stage/usr/sbin" "$stage/usr/share/applications"
install -m 0755 "$repo/deploy/package/setup.py" "$stage/usr/lib/turtle-shell/setup.py"
install -m 0755 "$repo/deploy/package/ts-setup" "$stage/usr/sbin/ts-setup"
install -m 0644 "$repo/deploy/package/ts-setup.desktop" "$stage/usr/share/applications/ts-setup.desktop"
install -d "$stage/usr/share/man/man8"
gzip -n -9 -c "$repo/deploy/package/ts-setup.8" > "$stage/usr/share/man/man8/ts-setup.8.gz"
chmod 0644 "$stage/usr/share/man/man8/ts-setup.8.gz"
printf '%s\n' "$version" > "$stage/usr/lib/turtle-shell/version"
chmod 0644 "$stage/usr/lib/turtle-shell/version"
for script in preinst postinst prerm; do
  {
    printf '#!/bin/sh\nset -eu\nTS_MAINT_SCRIPT=%s\nexport TS_MAINT_SCRIPT\n' "$script"
    if [ "$script" = preinst ]; then
      printf 'exec /usr/bin/python3 - "$@" <<\047TS_PACKAGE_PY\047\n'
      cat "$repo/deploy/package/lifecycle.py"
      printf '\nTS_PACKAGE_PY\n'
    else
      printf 'exec /usr/bin/python3 "${DPKG_ROOT:-}/usr/lib/turtle-shell/lifecycle.py" "$@"\n'
    fi
  } > "$stage/DEBIAN/$script"
  chmod 0755 "$stage/DEBIAN/$script"
done
install -m 0755 "$repo/deploy/package/postrm" "$stage/DEBIAN/postrm"
doc="$stage/usr/share/doc/turtle-shell"
install -d "$doc" "$stage/usr/share/lintian/overrides"
{
  printf 'TS owner dashboard\nCopyright: TS contributors\nLicense: GPL-3 (repository LICENSE)\nThe complete GPL version 3 is in /usr/share/common-licenses/GPL-3.\n\nBundled Rust dependency copyright/license notices are in third-party-notices.gz.\n\n'
  if [ -f "$repo/web/static/branding.LICENSE" ]; then cat "$repo/web/static/branding.LICENSE"; fi
  printf '\nThe complete Apache License version 2.0 is in /usr/share/common-licenses/Apache-2.0.\n'
} > "$doc/copyright"
chmod 0644 "$doc/copyright"
if [ -f "$audit_dir/THIRD_PARTY_LICENSES.txt" ]; then gzip -n -9 -c "$audit_dir/THIRD_PARTY_LICENSES.txt" > "$doc/third-party-notices.gz"; fi
if [ -f "$audit_dir/sbom.cdx.json" ]; then install -m 0644 "$audit_dir/sbom.cdx.json" "$doc/sbom.cdx.json"; fi
# Lintian requires changelog.Debian.gz when the version carries a Debian revision
# (a non-native package) and changelog.gz for a native version. The CI fixture
# builds 0.0.0-ci, whose revision made the always-changelog.gz form fail with
# debian-changelog-file-missing-or-wrong-name.
case "$version" in
  *-*) changelog_name=changelog.Debian.gz ;;
  *) changelog_name=changelog.gz ;;
esac
printf 'turtle-shell (%s) unstable; urgency=medium\n\n  * Versioned Linux dashboard and managed worker policy launcher.\n\n -- TS maintainers <huou07@users.noreply.github.com>  %s\n' "$version" "$(date -u -d "@$SOURCE_DATE_EPOCH" -R)" | gzip -n -9 > "$doc/$changelog_name"
printf '# Owner-distributed application intentionally retains its requested versioned /opt layout.\nturtle-shell: dir-or-file-in-opt [opt/turtle-shell/*]\n' > "$stage/usr/share/lintian/overrides/turtle-shell"
chmod 0644 "$doc/"* "$stage/usr/share/lintian/overrides/turtle-shell"
cat > "$stage/DEBIAN/control" <<CONTROL
Package: turtle-shell
Version: $version
Architecture: amd64
Maintainer: TS maintainers <huou07@users.noreply.github.com>
Pre-Depends: python3
Depends: libc6 (>= $glibc), libgcc-s1, libpam0g, adduser, passwd, iproute2, systemd (>= 254), acl
Section: admin
Priority: optional
Description: TS owner dashboard and protected helper
 Linux dashboard with retained owner state and private storage.
CONTROL
printf '/etc/turtle-shell/dashboard.env\n/etc/turtle-shell/private-services.json\n' > "$stage/DEBIAN/conffiles"
find "$stage" -type d -exec chmod 0755 {} +
find "$release" -type f ! -path '*/bin/*' -exec chmod 0644 {} +
chmod 0755 "$release/deploy/"*.py
mkdir -p "$out"
find "$stage" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
dpkg-deb --root-owner-group --build "$stage" "$out/turtle-shell_${version}_amd64.deb"
(cd "$out" && sha256sum "turtle-shell_${version}_amd64.deb" > "turtle-shell_${version}_amd64.deb.sha256")

install -m 0755 "$repo/tools/ts-install.sh" "$out/ts-install.sh"
