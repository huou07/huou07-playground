#!/usr/bin/env python3
"""Real Debian UID/PAM/API tests using disposable data, never owner credentials.

Run explicitly as root: product.py /absolute/path/to/h07p-server --host-fixture
The fixture helper cannot stop production services or bind VPN relays.
"""
import hashlib
import http.cookiejar
import json
import os
from pathlib import Path
import pwd
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request


def run(*args, **kwargs):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, **kwargs)


def main():
    assert os.geteuid() == 0 and sys.argv[2:] == ["--host-fixture"]
    binary = str(Path(sys.argv[1]).resolve())
    root = Path(tempfile.mkdtemp(prefix="h07p-native-", dir="/var/tmp"))
    os.chmod(root, 0o755)
    owner = pwd.getpwnam("huou07")
    service = pwd.getpwnam("huou07-playground")
    account = "h07p-test-" + secrets.token_hex(3)
    unit = account + ".service"
    # The workspace lives inside the fixture root so the fixture never depends on
    # host default ACLs or on a traversable owner home: /var/tmp and the fixture
    # root are world-traversable and both directories get explicit modes below.
    workspace = root / "workspace"
    workspace.mkdir(mode=0o755)
    os.chown(workspace, owner.pw_uid, owner.pw_gid)
    os.chmod(workspace, 0o755)
    processes = []
    created_account = False
    checks = 0

    def check(condition, description):
        nonlocal checks
        assert condition, description
        checks += 1

    try:
        run("useradd", "--no-create-home", "--shell", "/bin/sh", account)
        created_account = True
        password = secrets.token_urlsafe(32)
        run("chpasswd", input=f"{account}:{password}\n".encode())
        for name in ("nas", "state"):
            p = root / name
            p.mkdir(mode=0o700)
            os.chown(p, service.pw_uid, service.pw_gid)
        (root / "control").mkdir(mode=0o700)
        env = dict(os.environ, H07P_OWNER=account, H07P_RELAYS="false",
                   H07P_CONTROL_DIR=str(root / "control"),
                   H07P_NAS_DIR=str(root / "nas"), H07P_STATE_DIR=str(root / "state"),
                   APPS_FILE=str(root / "state/apps.json"),
                   H07P_HELPER_SOCKET=str(root / "run/admin.sock"))
        log = open(root / "runtime.log", "wb")
        processes.append(subprocess.Popen([binary, "helper"], env=dict(env, OPENCODE_PUBLIC_USERNAME="fixture-web-owner", OPENCODE_PUBLIC_PASSWORD="synthetic-existing-web-password"), stdout=log, stderr=log))
        for _ in range(100):
            if (root / "run/admin.sock").exists():
                break
            time.sleep(.05)
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        env.update(PORT=str(port), HOST="127.0.0.1", STATIC_DIR=str(Path.cwd() / "web/static"))
        # The dashboard keeps the helper's euid. The control socket answers only uid 0
        # or the helper's own euid (helper.rs::peer), so a dashboard demoted to the
        # service account has every control call dropped without a reply and the first
        # sign-in surfaces as "Invalid owner credentials".
        processes.append(subprocess.Popen([binary], env=env, stdout=log, stderr=log))
        base = f"http://127.0.0.1:{port}"
        jar = http.cookiejar.CookieJar()
        client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
        csrf = ""

        def request(path, data=None, method=None, authenticated=True, headers=None):
            h = dict(headers or {})
            if isinstance(data, dict):
                data = json.dumps(data).encode()
                h["Content-Type"] = "application/json"
            if authenticated and csrf:
                h["X-H07P-CSRF"] = csrf
            req = urllib.request.Request(base + path, data=data, method=method, headers=h)
            try:
                r = (client.open(req, timeout=15) if authenticated else urllib.request.urlopen(req, timeout=15))
            except urllib.error.HTTPError as e:
                r = e
            return r.code, {k.lower(): v for k, v in r.headers.items()}, r.read()

        def value(path, data=None, **kwargs):
            code, _, body = request(path, data, **kwargs)
            return code, json.loads(body)

        for _ in range(100):
            try:
                if request("/api/health")[0] == 200:
                    break
            except OSError:
                pass
            time.sleep(.05)
        check(request("/api/metrics", authenticated=False)[0] == 401, "telemetry requires owner")
        check(request('/api/apps/discover',{},authenticated=False)[0]==401,'web discovery requires owner authentication')
        check(request('/api/setup/vpn/apps',authenticated=False)[0]==401,'VPN app metadata requires owner authentication')
        check(request('/api/setup/workers',authenticated=False)[0]==401,'unknown API paths still require owner authentication')
        check(request('/api/fs/search',dict(area='nas',path='/',query='fixture'),authenticated=False)[0]==401,'private search requires owner authentication')
        check(value("/api/owner/session")[1]["authenticated"] is False, "anonymous session")
        check(request("/api/owner/login", {"username": account, "password": "incorrect"})[0] == 401,
              "PAM rejects invalid password")
        code, login = value("/api/owner/login", {"username": account, "password": password})
        check(code == 200 and login["authenticated"], "real PAM owner sign in")
        csrf = login["csrf"]
        check(all(c.has_nonstandard_attr("HttpOnly") for c in jar), "HTTP-only cookie")
        check(value("/api/owner/session")[1]["authenticated"], "session persisted")
        code,vpn_apps=value('/api/setup/vpn/apps')
        check(code==200 and vpn_apps['relays']==[],'owner can inspect isolated VPN app configuration')
        check(request('/api/setup/vpn/apps/unknown',{})[0]==404,'VPN setup rejects arbitrary helper operations')
        check(request('/api/setup/workers')[0] == 404, 'removed worker setup endpoint is not served')
        check(request('/api/setup/workers/job')[0] == 404, 'removed worker job endpoint is not served')
        check(request('/api/control/apply', dict(expected_revision=0))[0] == 404, 'removed policy apply endpoint is not served')
        check(request('/api/control/rollback', dict(expected_revision=0))[0] == 404, 'removed policy rollback endpoint is not served')
        check(request('/api/control/approve', dict(id='x'))[0] == 404, 'removed broker approval endpoint is not served')
        code, policy = value('/api/control/status')
        check(code == 200 and policy['capabilities']['acl'] is False, 'status reports no ACL layer')
        check('workers' not in policy and 'approvals' not in policy, 'status no longer advertises workers or approvals')
        check(policy['capabilities']['owner_auth'] == 'Linux PAM', 'status reports the real owner authenticator')
        code,logins=value('/api/setup/logins')
        check(code==200 and logins['file']['version']=='absent' and logins['sources'][0]['available'],'selected login status exposes capabilities without credentials')
        export=dict(selected=['opencode-public'],entries=[],expected_version='absent',replace=False)
        code,saved_logins=value('/api/setup/logins',export)
        check(code==200 and saved_logins['saved'] and 'synthetic-existing-web-password' not in json.dumps(saved_logins),'selected login export does not return credential values')
        login_file=root/'nas/apps-login-password.md'
        check(login_file.stat().st_mode&0o777==0o600 and 'synthetic-existing-web-password' in login_file.read_text(),'export creates private 0600 NAS Markdown with selected fixture login')
        original=hashlib.sha256(login_file.read_bytes()).digest()
        check(request('/api/setup/logins',export)[0]==400 and hashlib.sha256(login_file.read_bytes()).digest()==original,'stale export cannot overwrite an existing private login file')
        check('synthetic-existing-web-password' not in (root/'runtime.log').read_text(),'selected login export never logs its values')
        code,logins=value('/api/setup/logins')
        check(request('/api/setup/logins',dict(export,expected_version=logins['file']['version']))[0]==400,'replacing a login file requires explicit confirmation')
        updated=dict(export,selected=[],entries=[dict(name='Fixture manual app',username='fixture',password='synthetic-manual-web-password')],expected_version=logins['file']['version'],replace=True)
        check(request('/api/setup/logins',updated)[0]==200 and 'synthetic-manual-web-password' in login_file.read_text() and 'synthetic-existing-web-password' not in login_file.read_text(),'confirmed replacement retains only chosen existing logins')
        check(request('/api/fs/mutate',dict(area='nas',action='delete',path='/apps-login-password.md',confirmed=True))[0]==200,'owner can delete the saved login file through ordinary NAS GUI API')
        check(value('/api/setup/logins')[1]['file']['version']=='absent' and list((root/'nas').iterdir())==[],'deleting the file leaves no hidden NAS credential copy')
        saved = csrf
        csrf = ""
        check(value("/api/owner/session")[1]["authenticated"] is False,
              "cookie exposed to another port cannot bootstrap owner proof")
        check(request("/api/metrics")[0] == 403, "cookie alone cannot read owner telemetry")
        check(request('/api/apps/discover',{})[0]==403,'web discovery rejects a cross-port cookie without owner proof')
        csrf = saved
        check(request("/api/fs/mutate", {"area": "nas", "action": "mkdir", "path": "/forged"},
                      headers={"Origin": "http://evil.invalid"})[0] == 403, "cross-origin mutation rejected")
        saved = csrf
        csrf = ""
        check(request("/api/fs/mutate", {"area": "nas", "action": "mkdir", "path": "/forged"})[0] == 403,
              "missing CSRF rejected")
        csrf = saved
        payload = secrets.token_bytes(2 * 1024 * 1024 + 17)
        query = urllib.parse.urlencode({"area": "nas", "path": "/fixture.bin"})
        check(request("/api/fs/upload?" + query, payload, method="PUT")[0] == 201, "stream upload")
        code,search=value('/api/fs/search',dict(area='nas',path='/',query='FIXTURE',recursive=True))
        check(code==200 and [e['path'] for e in search['entries']]==['/fixture.bin'] and search['content_searched'] is False,'authenticated owner search uses actual NAS actor')
        storage_fixture = workspace / 'storage-search-fixture.txt'
        storage_fixture.write_text('synthetic fixture; contents are not searched')
        os.chown(storage_fixture, owner.pw_uid, owner.pw_gid)
        code,search=value('/api/fs/search',dict(area='storage',path=str(workspace),query='storage-search-fixture',recursive=True))
        check(code==200 and [e['path'] for e in search['entries']]==[str(storage_fixture)] and search['content_searched'] is False,'authenticated Storage search finds a synthetic owner file')
        code, _, body = request("/api/fs/download?" + query)
        check(code == 200 and hashlib.sha256(body).digest() == hashlib.sha256(payload).digest(), "download hash")
        code, ticket = value("/api/fs/ticket", dict(area="nas", path="/fixture.bin", kind="download"))
        check(code == 200, "owner issues a scoped file link")
        code, _, body = request(ticket["url"], authenticated=False)
        check(code == 200 and body == payload, "scoped link streams without general owner credentials")
        check(request(ticket["url"].replace("fixture.bin", "other.bin"), authenticated=False)[0] == 401,
              "file link cannot change target")
        check(request(ticket["url"].replace("/download?", "/preview?"), authenticated=False)[0] == 401,
              "download link cannot change operation")
        check(request("/api/fs/upload?" + query, b"overwrite", method="PUT")[0] == 400, "no implicit overwrite")
        if os.environ.get("H07P_NATIVE_BROWSER") == "true":
            report = run("node", "tests/native/browser.mjs", input=json.dumps(dict(
                base=base, username=account, password=password, nas=str(root / "nas"), download=str(root / "browser-download.bin")
            )).encode()).stdout
            check(hashlib.sha256((root / "browser-download.bin").read_bytes()).digest() == hashlib.sha256(payload).digest(),
                  "real browser download hash")
            print(report.decode().strip())
        if os.environ.get("H07P_NATIVE_CLI_DIR"):
            # Optional operator-controlled Playwright CLI lane, synthetic login only.
            cli = Path(os.environ['H07P_NATIVE_CLI_DIR'])
            assert cli.is_dir() and cli.stat().st_uid == 0 and cli.stat().st_mode & 0o077 == 0
            export = workspace / 'log-exports'
            export.mkdir(mode=0o700)
            os.chown(export, owner.pw_uid, owner.pw_gid)
            log_export = export / 'closed.log'
            log_export.write_text('normal startup\nAuthorization: Bearer synthetic-cli-secret\nnormal end\n')
            os.chown(log_export, owner.pw_uid, owner.pw_gid)
            log_export.chmod(0o600)
            fixture_file = cli / 'fixture.json'
            fixture_file.write_text(json.dumps(dict(base=base, username=account, password=password, exports=str(export), path=str(log_export))))
            fixture_file.chmod(0o600)
            print(json.dumps({'playwright_cli': 'ready', 'port': port}), flush=True)
            for _ in range(1800):
                if (cli / 'continue').exists():
                    break
                time.sleep(1)
            else:
                raise AssertionError('Playwright CLI lane timed out')
        code, headers, body = request("/api/fs/download?" + query, headers={"Range": "bytes=4-15"})
        check(code == 206 and body == payload[4:16], "single byte range")
        check(headers.get("content-range") == f"bytes 4-15/{len(payload)}", "range metadata")
        check(request("/api/fs/download?" + query, headers={"Range": "bytes=0-1,4-5"})[0] == 416, "multiple ranges rejected")
        for action, path, destination in [("copy", "/fixture.bin", "/copy.bin"),
                                           ("rename", "/copy.bin", "/renamed.bin")]:
            check(request("/api/fs/mutate", dict(area="nas", action=action, path=path,
                                                destination=destination))[0] == 200, action)
        check(request("/api/fs/mutate", dict(area="nas", action="delete", path="/renamed.bin"))[0] == 400,
              "delete requires confirmation")
        check(request("/api/fs/mutate", dict(area="nas", action="delete", path="/renamed.bin", confirmed=True))[0] == 200,
              "confirmed delete")
        check(request("/api/fs/list?area=nas&path=/../")[0] == 400, "path traversal rejected")
        os.symlink("/etc/passwd", root / "nas/alias")
        check(request("/api/fs/download?area=nas&path=/alias")[0] == 400, "symlink download rejected")
        secret_fixture = workspace / "ordinary.conf"
        secret_fixture.write_text("github_token = ghp_" + secrets.token_hex(18))
        os.chown(secret_fixture, owner.pw_uid, owner.pw_gid)
        code, detected = value("/api/control/scan", dict(scope=str(workspace), mode="block", content=False))
        check(code == 200 and not detected["content_scanned"], "content scan defaults off")
        if os.environ.get("H07P_SCANNER"):
            code, detected = value("/api/control/scan", dict(scope=str(workspace), mode="block", content=True))
            # Redacted diagnostic: reasons and counters only, never the bytes a
            # finding matched. A bare assertion here cost three CI rounds.
            detail = "opt-in maintained scanner finds synthetic content secret: " + json.dumps(dict(
                code=code,
                reasons=[f.get("reason") for f in detected.get("findings", [])],
                skipped=[s.get("reason") for s in detected.get("skipped", [])][:8],
                partial=detected.get("partial"),
                content_files=detected.get("content_files"),
                content_bytes=detected.get("content_bytes"),
                scanner=os.environ.get("H07P_SCANNER"),
                scanner_config=os.environ.get("H07P_SCANNER_CONFIG", "<unset>"),
            ))
            check(code == 200 and any(f["reason"] == "maintained_scanner_match" for f in detected["findings"]),
                  detail)
            check("ghp_" not in json.dumps(detected), "scan response contains no matching bytes")
        group = next(g for g in os.getgrouplist("huou07", owner.pw_gid) if g != owner.pw_gid)
        group_file = workspace / "owner-group-only.txt"
        group_file.write_text("synthetic supplementary group access")
        os.chown(group_file, 0, group)
        run("setfacl", "-b", str(group_file))
        os.chmod(group_file, 0o640)
        code, _, body = request("/api/fs/download?" + urllib.parse.urlencode(dict(area="storage",path=str(group_file))))
        check(code == 200 and body == b"synthetic supplementary group access",
              "Storage preserves actual owner supplementary-group rights")
        check(request("/api/owner/logout", {})[0] == 200, "logout")
        check(request("/api/fs/list")[0] == 401, "logged-out session revoked")
        check(request(ticket["url"], authenticated=False)[0] == 401, "logout revokes outstanding file links")
        print(json.dumps({"checks": checks, "result": "passed", "runtime": "Debian real PAM/UID/HTTP",
                          "production_services_changed": False}))
    finally:
        subprocess.run(["systemctl", "stop", unit], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(["systemctl", "reset-failed", unit], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for p in reversed(processes):
            p.terminate()
        for p in reversed(processes):
            try:
                p.wait(timeout=10)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
        if created_account:
            run("userdel", account)
        shutil.rmtree(workspace)
        shutil.rmtree(root)


if __name__ == "__main__":
    main()
