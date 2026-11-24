//! Root-owned, peer-credential checked control plane. No request contains shell text.
use rusqlite::Connection;
use serde_json::{json, Value};
use std::os::fd::AsRawFd;
use std::os::unix::{
    net::{UnixListener, UnixStream},
    process::CommandExt,
};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
type Result<T> = std::result::Result<T, String>;
pub(crate) const CONTROL_OPERATION_TIMEOUT: Duration = Duration::from_secs(900);

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
pub(crate) fn dir() -> PathBuf {
    std::env::var_os("H07P_CONTROL_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| crate::paths::state().join("control"))
}
pub(crate) fn single_user() -> bool {
    crate::paths::single_user()
}
pub(crate) fn db() -> Result<Connection> {
    let c = Connection::open(dir().join("policy.db")).map_err(err)?;
    c.busy_timeout(Duration::from_secs(10)).map_err(err)?;
    c.execute_batch("CREATE TABLE IF NOT EXISTS history(revision INTEGER PRIMARY KEY,body TEXT NOT NULL);CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY,at INTEGER,event TEXT);").map_err(err)?;
    crate::guard::migrate(&c)?;
    Ok(c)
}
fn initial() -> Value {
    json!({"revision":0,"enforced_revision":0,"preset":"none","workspace":"/home/huou07/Projects","rules":[]})
}
pub(crate) fn load() -> Result<Value> {
    match fs::read(dir().join("policy.json")) {
        Ok(s) => serde_json::from_slice(&s).map_err(err),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(initial()),
        Err(e) => Err(err(e)),
    }
}
fn within(path: &Path, base: &Path) -> bool {
    path == base || path.starts_with(base)
}
fn immutable_roots() -> &'static [PathBuf] {
    static ROOTS: std::sync::OnceLock<Vec<PathBuf>> = std::sync::OnceLock::new();
    ROOTS
        .get_or_init(|| {
            vec![
                PathBuf::from("/var/lib/h07p-private"),
                dir(),
                std::env::var_os("H07P_NAS_DIR")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| "/var/lib/h07p-private/nas".into()),
                PathBuf::from("/var/lib/huou07-playground"),
                PathBuf::from("/opt/huou07-playground"),
                PathBuf::from("/run/h07p"),
                PathBuf::from("/etc/h07p-workers"),
                PathBuf::from("/usr/lib/huou07-playground"),
                PathBuf::from("/usr/local/libexec/h07p"),
                PathBuf::from("/home/huou07/.config/huou07-playground"),
            ]
        })
        .as_slice()
}
fn private_roots() -> &'static [PathBuf] {
    static ROOTS: std::sync::OnceLock<Vec<PathBuf>> = std::sync::OnceLock::new();
    ROOTS
        .get_or_init(|| {
            let mut roots = Vec::new();
            for base in [Path::new("/home/huou07"), Path::new("/root")] {
                for relative in [
                    ".ssh",
                    ".gnupg",
                    ".aws",
                    ".azure",
                    ".kube",
                    ".docker",
                    ".pki",
                    ".secrets",
                    ".mozilla",
                    ".var",
                    ".claude",
                    ".config/gh",
                    ".config/gcloud",
                    ".config/agent-workbench",
                    ".config/litellm",
                    ".config/omniroute",
                    ".config/keyrings",
                    ".config/chromium",
                    ".config/google-chrome",
                    ".config/BraveSoftware",
                    ".config/containers",
                    ".local/share/keyrings",
                    ".local/share/containers",
                    ".local/share/docker",
                    ".local/share/huou07-playground-migration",
                    ".cache/mozilla",
                    ".cache/chromium",
                    ".cache/google-chrome",
                    ".cache/BraveSoftware",
                    ".cargo/config",
                    ".cargo/config.toml",
                    ".cargo/credentials",
                    ".cargo/credentials.toml",
                ] {
                    roots.push(base.join(relative));
                }
            }
            for relative in [
                ".dsh",
                ".codex",
                ".config/opencode",
                ".local/share/opencode",
                ".local/state/opencode",
                ".cache/opencode",
            ] {
                roots.push(PathBuf::from("/home/huou07").join(relative));
            }
            roots.extend([
                PathBuf::from("/etc/ssh"),
                PathBuf::from("/etc/ssl/private"),
                PathBuf::from("/etc/letsencrypt"),
                PathBuf::from("/etc/sudoers.d"),
            ]);
            roots
        })
        .as_slice()
}
fn readonly_roots() -> &'static [PathBuf] {
    static ROOTS: std::sync::OnceLock<Vec<PathBuf>> = std::sync::OnceLock::new();
    ROOTS
        .get_or_init(|| {
            [
                "/home/huou07/.local/bin",
                "/home/huou07/.local/lib",
                "/home/huou07/.cargo",
                "/home/huou07/.local/share/flutter",
                "/home/huou07/.local/share/playwright-cli",
                "/home/huou07/.local/share/huou07-playground",
                "/home/huou07/.cargo/bin",
                "/home/huou07/.rustup",
                "/home/huou07/.pub-cache/hosted",
                "/home/huou07/.cache/ms-playwright",
                "/home/huou07/.config/systemd",
                "/home/huou07/.config/autostart",
                "/home/huou07/.config/fish",
                "/home/huou07/.config/environment.d",
                "/home/huou07/.config/libvirt",
                "/home/huou07/.bashrc",
                "/home/huou07/.bash_profile",
                "/home/huou07/.bash_logout",
                "/home/huou07/.profile",
                "/home/huou07/.zshrc",
                "/home/huou07/.zprofile",
                "/home/huou07/.gitconfig",
            ]
            .into_iter()
            .map(PathBuf::from)
            .collect()
        })
        .as_slice()
}
fn sensitive_name(name: &str) -> bool {
    crate::sensitive::is_protected_name(name)
}
pub(crate) fn is_private_path(path: &Path) -> bool {
    let github_hosts = path.file_name().is_some_and(|name| name == "hosts.yml")
        && path
            .parent()
            .is_some_and(|parent| parent.ends_with(".config/gh"));
    github_hosts
        || private_roots().iter().any(|root| within(path, root))
        || path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(sensitive_name)
}
pub(crate) fn immutable(path: &Path, ancestor: bool) -> bool {
    immutable_roots()
        .iter()
        .any(|root| within(path, root) || (ancestor && within(root, path)))
}
pub(crate) fn protected(path: &Path, ancestor: bool) -> bool {
    immutable(path, ancestor)
        || private_roots()
            .iter()
            .any(|root| within(path, root) || (ancestor && within(root, path)))
        || readonly_roots()
            .iter()
            .any(|root| within(path, root) || (ancestor && within(root, path)))
        || path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(sensitive_name)
}

fn status() -> Result<Value> {
    let c = db()?;
    let policy = load()?;
    let mut q = c
        .prepare("SELECT at,event FROM audit ORDER BY id DESC LIMIT 100")
        .map_err(err)?;
    let audit = Value::Array(
        q.query_map([], |r| {
            Ok(json!({"at":r.get::<_,i64>(0)?,"event":r.get::<_,String>(1)?}))
        })
        .map_err(err)?
        .filter_map(|r| r.ok())
        .collect(),
    );
    Ok(json!({
        "revision":policy["revision"],
        "audit":audit,
        "capabilities":{
            "acl":false,
            "single_user":single_user(),
            "owner_auth":"Linux PAM",
            "nas_private":!single_user()
        }
    }))
}
fn control(op: &str, _v: &Value) -> Result<Value> {
    match op {
        "status" => status(),
        _ => Err("Unsupported control operation".into()),
    }
}
#[repr(C)]
struct PamMessage {
    style: libc::c_int,
    msg: *const libc::c_char,
}
#[repr(C)]
struct PamResponse {
    resp: *mut libc::c_char,
    code: libc::c_int,
}
#[repr(C)]
struct PamConv {
    conv: unsafe extern "C" fn(
        libc::c_int,
        *mut *const PamMessage,
        *mut *mut PamResponse,
        *mut libc::c_void,
    ) -> libc::c_int,
    data: *mut libc::c_void,
}
unsafe extern "C" fn converse(
    n: libc::c_int,
    msg: *mut *const PamMessage,
    out: *mut *mut PamResponse,
    data: *mut libc::c_void,
) -> libc::c_int {
    if !(1..=8).contains(&n) {
        return 19;
    }
    let array = libc::calloc(n as usize, std::mem::size_of::<PamResponse>()) as *mut PamResponse;
    if array.is_null() {
        return 5;
    }
    for i in 0..n as isize {
        let style = (**msg.offset(i)).style;
        if style == 1 || style == 2 {
            (*array.offset(i)).resp = libc::strdup(data as *const libc::c_char);
        } else if style != 3 && style != 4 {
            libc::free(array as *mut _);
            return 19;
        }
    }
    *out = array;
    0
}
fn authenticate(v: &Value) -> Result<Value> {
    let expected = std::env::var("H07P_OWNER").unwrap_or_else(|_| "huou07".into());
    if v["username"].as_str() != Some(&expected) {
        return Err("Invalid owner credentials".into());
    }
    let password = v["password"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 1024)
        .ok_or("Invalid owner credentials")?;
    #[cfg(target_os = "linux")]
    unsafe {
        let lib = libc::dlopen(c"libpam.so.0".as_ptr(), libc::RTLD_NOW);
        if lib.is_null() {
            return Err("Linux PAM is unavailable".into());
        }
        type Start = unsafe extern "C" fn(
            *const libc::c_char,
            *const libc::c_char,
            *const PamConv,
            *mut *mut libc::c_void,
        ) -> i32;
        type Auth = unsafe extern "C" fn(*mut libc::c_void, i32) -> i32;
        type End = unsafe extern "C" fn(*mut libc::c_void, i32) -> i32;
        for symbol in [
            c"pam_start",
            c"pam_authenticate",
            c"pam_acct_mgmt",
            c"pam_end",
        ] {
            if libc::dlsym(lib, symbol.as_ptr()).is_null() {
                libc::dlclose(lib);
                return Err("Linux PAM interface unavailable".into());
            }
        }
        let start: Start = std::mem::transmute(libc::dlsym(lib, c"pam_start".as_ptr()));
        let auth: Auth = std::mem::transmute(libc::dlsym(lib, c"pam_authenticate".as_ptr()));
        let account: Auth = std::mem::transmute(libc::dlsym(lib, c"pam_acct_mgmt".as_ptr()));
        let end: End = std::mem::transmute(libc::dlsym(lib, c"pam_end".as_ptr()));
        let pw = std::ffi::CString::new(password).map_err(|_| "Invalid owner credentials")?;
        let user = std::ffi::CString::new(expected).map_err(err)?;
        let conv = PamConv {
            conv: converse,
            data: pw.as_ptr() as *mut _,
        };
        let mut handle = std::ptr::null_mut();
        let mut rc = start(c"login".as_ptr(), user.as_ptr(), &conv, &mut handle);
        if rc == 0 {
            rc = auth(handle, 0);
            if rc == 0 {
                rc = account(handle, 0);
            }
            end(handle, rc);
        }
        libc::dlclose(lib);
        if rc != 0 {
            return Err("Invalid owner credentials".into());
        }
    }
    #[cfg(not(target_os = "linux"))]
    return Err("Owner authentication requires Linux PAM".into());
    Ok(json!({"username":v["username"]}))
}
pub(crate) fn actor(v: &Value) -> Result<std::process::Child> {
    let area = v["area"].as_str().unwrap_or("storage");
    let user = if area == "nas" && !single_user() {
        "huou07-playground"
    } else {
        "huou07"
    };
    let (uid, gid) = crate::user_ids(user)?;
    // Storage inherits the owner's actual Unix group rights; workers still drop
    // all supplementary groups in sandbox.rs. Resolve NSS before fork.
    let account = std::ffi::CString::new(user).map_err(err)?;
    let mut groups = vec![gid; 32];
    let mut count = groups.len() as libc::c_int;
    if unsafe { libc::getgrouplist(account.as_ptr(), gid, groups.as_mut_ptr(), &mut count) } < 0 {
        if !(1..=256).contains(&count) {
            return Err("Owner group inventory exceeds the supported bound".into());
        }
        groups.resize(count as usize, gid);
        if unsafe { libc::getgrouplist(account.as_ptr(), gid, groups.as_mut_ptr(), &mut count) } < 0
        {
            return Err("Owner groups unavailable".into());
        }
    }
    groups.truncate(count as usize);
    let mut c = Command::new(std::env::current_exe().map_err(err)?);
    c.arg("fs-actor")
        .env_clear()
        .env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin")
        .env(
            "H07P_NAS_DIR",
            std::env::var("H07P_NAS_DIR").unwrap_or_else(|_| "/var/lib/h07p-private/nas".into()),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if !single_user() {
        unsafe {
            c.pre_exec(move || {
                if libc::setgroups(groups.len(), groups.as_ptr()) != 0
                    || libc::setgid(gid) != 0
                    || libc::setuid(uid) != 0
                {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    c.spawn().map_err(err)
}
fn file_request(v: &Value, input: &mut BufReader<UnixStream>) -> Result<()> {
    let mut child = actor(v)?;
    let mut cin = child.stdin.take().ok_or("File actor stdin unavailable")?;
    writeln!(cin, "{}", v).map_err(err)?;
    if v["op"] == "fs_upload" {
        let length = v["length"]
            .as_u64()
            .filter(|n| *n <= 512 * 1024 * 1024)
            .ok_or("Upload limit exceeded")?;
        let _ = std::io::copy(&mut input.take(length), &mut cin);
    }
    drop(cin);
    let mut output = child.stdout.take().ok_or("File actor stdout unavailable")?;
    std::io::copy(&mut output, input.get_mut()).map_err(err)?;
    let _ = child.wait();
    Ok(())
}
fn peer(stream: &UnixStream) -> Result<u32> {
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of_val(&cred) as libc::socklen_t;
    if unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            &mut cred as *mut _ as *mut _,
            &mut len,
        )
    } != 0
    {
        return Err("Cannot verify kernel peer credentials".into());
    }
    Ok(cred.uid)
}
fn reply(stream: &mut UnixStream, result: Result<Value>) {
    let value = match result {
        Ok(v) => json!({"ok":true,"data":v}),
        Err(e) => json!({"ok":false,"error":e}),
    };
    let _ = writeln!(stream, "{}", value);
}
fn client(stream: UnixStream, lock: &Arc<Mutex<()>>) {
    let _ = stream.set_read_timeout(Some(CONTROL_OPERATION_TIMEOUT));
    let _ = stream.set_write_timeout(Some(CONTROL_OPERATION_TIMEOUT));
    let uid = match peer(&stream) {
        Ok(u) => u,
        Err(_) => return,
    };
    if uid != 0 && uid != unsafe { libc::geteuid() } {
        return;
    }
    let mut input = BufReader::new(stream);
    let mut line = String::new();
    if input.by_ref().take(131073).read_line(&mut line).is_err() || line.len() > 131072 {
        return;
    }
    let v: Value = match serde_json::from_str(&line) {
        Ok(v) => v,
        Err(_) => return,
    };
    let op = v["op"].as_str().unwrap_or("");
    if op.starts_with("guard_") {
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        reply(input.get_mut(), crate::guard::control(op, &v));
        return;
    }
    if op.starts_with("vpn_apps_") {
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        reply(input.get_mut(), crate::vpn_apps::control(op, &v));
        return;
    }
    if op.starts_with("app_logins_") {
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        reply(input.get_mut(), crate::app_logins::control(op, &v));
        return;
    }
    if op.starts_with("fs_") {
        if let Err(e) = file_request(&v, &mut input) {
            reply(input.get_mut(), Err(e));
        }
        return;
    }
    if op == "authenticate" {
        reply(input.get_mut(), authenticate(&v));
        return;
    }
    if op == "scan" {
        reply(input.get_mut(), scan(&v));
        return;
    }
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    reply(input.get_mut(), control(op, &v));
}
fn scan(v: &Value) -> Result<Value> {
    crate::scan::run(v)
}
fn listen(path: &Path, mode: u32) -> Result<UnixListener> {
    use std::os::unix::fs::PermissionsExt;
    if path.exists() {
        fs::remove_file(path).map_err(err)?;
    }
    let l = UnixListener::bind(path).map_err(err)?;
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(err)?;
    Ok(l)
}
pub fn run() -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let single = single_user();
    fs::create_dir_all(dir()).map_err(err)?;
    fs::set_permissions(dir(), fs::Permissions::from_mode(0o700)).map_err(err)?;
    let _ = db()?;
    let admin = crate::paths::admin_socket();
    fs::create_dir_all(admin.parent().unwrap()).map_err(err)?;
    fs::set_permissions(
        admin.parent().unwrap(),
        fs::Permissions::from_mode(if single { 0o700 } else { 0o755 }),
    )
    .map_err(err)?;
    let listener = listen(&admin, if single { 0o600 } else { 0o660 })?;
    let lock = Arc::new(Mutex::new(()));
    if !single {
        let (_, gid) = crate::user_ids("huou07-playground")?;
        let name = std::ffi::CString::new(admin.as_os_str().as_encoded_bytes()).map_err(err)?;
        unsafe {
            libc::chown(name.as_ptr(), 0, gid);
        }
    }
    std::thread::spawn(crate::guard::watch_loop);
    if std::env::var("H07P_RELAYS").as_deref() != Ok("false") {
        std::thread::spawn(crate::relays::run);
    }
    for s in listener.incoming().flatten() {
        let l = lock.clone();
        crate::bounded_spawn(move || client(s, &l));
    }
    Ok(())
}
