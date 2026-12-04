//! Descriptor-relative file adapter, executed as the owner's or NAS service UID.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::ffi::CString;
use std::fs::File;
use std::io::{BufRead, Read, Seek, SeekFrom, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path};

type Result<T> = std::result::Result<T, String>;
pub static RESPONSE_STARTED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
fn io(e: std::io::Error) -> String {
    e.to_string()
}
fn c(s: &str) -> Result<CString> {
    CString::new(s).map_err(|_| "Invalid name".into())
}
fn open_at(dir: &File, name: &str, flags: i32, mode: u32) -> Result<File> {
    let name = c(name)?;
    // SAFETY: `name` is a live NUL-terminated string and `dir` owns a valid
    // descriptor for the duration of the call. `openat` returns a new, owned
    // descriptor or -1; a negative result is checked before it is wrapped.
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            name.as_ptr(),
            flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            mode,
        )
    };
    if fd < 0 {
        return Err(io(std::io::Error::last_os_error()));
    }
    // SAFETY: `fd` is a fresh descriptor nothing else owns, so `File` is now its
    // only owner and closes it exactly once.
    Ok(unsafe { File::from_raw_fd(fd) })
}
fn parts(path: &str) -> Result<Vec<String>> {
    if path.len() > 4096 || path.chars().any(char::is_control) {
        return Err("Invalid path".into());
    }
    Path::new(path)
        .components()
        .filter_map(|p| match p {
            Component::RootDir | Component::CurDir => None,
            Component::Normal(s) => Some(
                s.to_str()
                    .map(str::to_owned)
                    .ok_or_else(|| "Path must be UTF-8".into()),
            ),
            _ => Some(Err("Parent traversal is not allowed".into())),
        })
        .collect()
}
/// Open a directory component, on the way to somewhere else.
///
/// `O_PATH` needs only search permission on the directory itself, so an
/// intermediate directory carrying `--x` (this host grants exactly that on `/`
/// and `/home`) can still be traversed. The final component of a listing must be
/// readable, so `directory()` asks for `O_RDONLY` on the last step.
fn open_dir(dir: &File, name: &str) -> Result<File> {
    open_at(dir, name, libc::O_PATH | libc::O_DIRECTORY, 0)
}
/// Reopen a directory so it can be fsynced.
///
/// `O_PATH` descriptors carry no I/O rights, so `fsync()` on one reports `EBADF`.
/// A directory that is about to receive a rename is reopened relative to itself:
/// listing the directory is not required, only writing to it, which `O_RDONLY`
/// on a directory permits for `fsync`.
fn open_dir_durable(dir: &File) -> Result<File> {
    open_at(dir, ".", libc::O_RDONLY | libc::O_DIRECTORY, 0)
}
/// Root of a file area.
///
/// `/` on a hardened host is often `drwxr-xr-x` with an owner ACL of `--x`: you
/// may walk through it but not list it. Storage therefore starts at the first
/// directory the owner can actually read and reach a real file tree from,
/// instead of failing the whole page on a root that is unreadable by design.
fn root(area: &str) -> Result<File> {
    let path = match area {
        "nas" => std::env::var("TS_NAS_DIR").unwrap_or_else(|_| {
            crate::paths::state()
                .join("nas")
                .to_string_lossy()
                .into_owned()
        }),
        "storage" => "/".into(),
        _ => return Err("Unknown file area".into()),
    };
    let path = c(&path)?;
    // `O_PATH` is enough to hold the root as a starting point: it needs execute
    // (search) permission, and `openat`/`fstatat`/`fstatvfs` all accept an O_PATH
    // descriptor. Reading the root's own entries is what needs `O_RDONLY`, and
    // that happens only when the owner asks to list it.
    // SAFETY: `path` is a live NUL-terminated string; the returned descriptor is
    // checked before it is wrapped, and `File` becomes its only owner.
    let fd = unsafe {
        libc::open(
            path.as_ptr(),
            libc::O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(io(std::io::Error::last_os_error()));
    }
    // SAFETY: `fd` is fresh and nothing else owns it.
    Ok(unsafe { File::from_raw_fd(fd) })
}
fn directory(area: &str, path: &str) -> Result<File> {
    let parts = parts(path)?;
    if parts.is_empty() {
        // The area root is itself the directory to read, so it needs `O_RDONLY`.
        return open_readable(area);
    }
    let mut dir = root(area)?;
    let last = parts.len() - 1;
    for (index, p) in parts.iter().enumerate() {
        // Only the final directory has to be readable; the ones above it need
        // search permission alone, which is all `O_PATH` requires.
        let flags = if index == last {
            libc::O_RDONLY | libc::O_DIRECTORY
        } else {
            libc::O_PATH | libc::O_DIRECTORY
        };
        dir = open_at(&dir, p, flags, 0)?;
    }
    Ok(dir)
}
/// Open an area root for reading.
///
/// This is the one place that needs `O_RDONLY` on the root itself, so it is kept
/// separate from `root()`: a root the account cannot list still works as a
/// starting point for traversal, and only fails when listing it is the request.
fn open_readable(area: &str) -> Result<File> {
    let base = match area {
        "nas" => std::env::var("TS_NAS_DIR").unwrap_or_else(|_| {
            crate::paths::state()
                .join("nas")
                .to_string_lossy()
                .into_owned()
        }),
        "storage" => "/".into(),
        _ => return Err("Unknown file area".into()),
    };
    let base = c(&base)?;
    // SAFETY: `base` is a live NUL-terminated string; the descriptor is checked
    // before it is wrapped and `File` becomes its only owner.
    let fd = unsafe {
        libc::open(
            base.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(io(std::io::Error::last_os_error()));
    }
    // SAFETY: `fd` is fresh and nothing else owns it.
    Ok(unsafe { File::from_raw_fd(fd) })
}
/// Directories the Storage browser offers as starting points.
///
/// `/` on a hardened host can be `--x` for the owner account, which forbids
/// listing it even though traversal is allowed. Offering the directories the
/// account can actually read keeps Storage usable instead of dead at the root.
pub(crate) fn places(area: &str) -> Value {
    let mut out = Vec::new();
    let mut push = |label: &str, path: &str| {
        if directory(area, path).is_ok() {
            out.push(json!({"label": label, "path": path}));
        }
    };
    if area == "nas" {
        // The private area has exactly one root by contract, so it is offered
        // whether or not this account can list it right now: an unreadable NAS is
        // reported by the listing itself, and hiding the only place would leave
        // the Files surface with nothing to open.
        out.push(json!({"label": "Private NAS", "path": "/"}));
        return json!({"places": out});
    }
    if let Some(home) = home_directory() {
        push("Home", &home);
    }
    for (label, path) in [
        ("Root", "/"),
        ("Temporary", "/tmp"),
        ("System config", "/etc"),
        ("Variable data", "/var"),
        ("Logs", "/var/log"),
        ("Mounts", "/mnt"),
        ("Removable", "/media"),
        ("Services", "/srv"),
        ("Optional", "/opt"),
        ("Local installs", "/usr/local"),
        ("Runtime", "/run"),
    ] {
        push(label, path);
    }
    json!({"places": out})
}
/// The account's home directory, so Storage can open somewhere readable.
fn home_directory() -> Option<String> {
    let mut buf = vec![0u8; 16384];
    // SAFETY: a zeroed `passwd` is a valid buffer for `getpwuid_r` to fill; the
    // call reports failure through `rc` and `result`, both checked below.
    let mut entry: libc::passwd = unsafe { std::mem::zeroed() };
    let mut result = std::ptr::null_mut();
    // SAFETY: `buf` is writable for `buf.len()` bytes and outlives the call.
    let rc = unsafe {
        libc::getpwuid_r(
            libc::geteuid(),
            &mut entry,
            buf.as_mut_ptr() as *mut _,
            buf.len(),
            &mut result,
        )
    };
    if rc != 0 || result.is_null() || entry.pw_dir.is_null() {
        return None;
    }
    // SAFETY: on success `getpwuid_r` points `pw_dir` into `buf`, which is still
    // alive and NUL-terminated.
    let dir = unsafe { std::ffi::CStr::from_ptr(entry.pw_dir) }
        .to_string_lossy()
        .into_owned();
    if dir.starts_with('/') && !dir.chars().any(char::is_control) {
        Some(dir)
    } else {
        None
    }
}
fn parent(area: &str, path: &str) -> Result<(File, String)> {
    let mut ps = parts(path)?;
    let leaf = ps.pop().ok_or("Cannot modify a file-area root")?;
    let mut dir = root(area)?;
    // Every component here is only traversed, so search permission suffices; the
    // mutation itself opens the leaf relative to this descriptor.
    for p in ps {
        dir = open_dir(&dir, &p)?;
    }
    // A mutation calls `sync_all()` on this descriptor to make the rename durable.
    // `fsync()` on an `O_PATH` descriptor fails with `EBADF`, so the directory that
    // receives the change is reopened for reading before it is handed out.
    Ok((open_dir_durable(&dir)?, leaf))
}
fn stat_at(dir: &File, name: &str) -> Result<libc::stat> {
    // SAFETY: `stat` is plain data, so all-zeroes is a valid initial value.
    let mut st = unsafe { std::mem::zeroed() };
    // SAFETY: `st` is writable, the name is NUL-terminated, and `dir` owns a live
    // descriptor. `fstatat` fills `st` on success.
    if unsafe {
        libc::fstatat(
            dir.as_raw_fd(),
            c(name)?.as_ptr(),
            &mut st,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } != 0
    {
        return Err(io(std::io::Error::last_os_error()));
    }
    Ok(st)
}
fn names(dir: &File) -> Result<Vec<String>> {
    // SAFETY: `dir` owns a live descriptor, so `dup` has a valid argument and
    // returns a new owned descriptor or -1.
    let fd = unsafe { libc::dup(dir.as_raw_fd()) };
    if fd < 0 {
        return Err(io(std::io::Error::last_os_error()));
    }
    // SAFETY: `fd` is the duplicate made above and nothing else owns it;
    // `fdopendir` takes ownership on success only, which is why the failure path
    // closes it by hand.
    let stream = unsafe { libc::fdopendir(fd) };
    if stream.is_null() {
        // SAFETY: `fdopendir` failed, so it did not take `fd`: closing it here is
        // the only close, and no other owner exists.
        unsafe { libc::close(fd) };
        return Err(io(std::io::Error::last_os_error()));
    }
    let mut result = Vec::new();
    loop {
        // SAFETY: `stream` is the live handle opened above and `readdir` returns
        // a pointer owned by that handle or null at end of directory.
        let entry = unsafe { libc::readdir(stream) };
        if entry.is_null() {
            break;
        }
        // SAFETY: a non-null `readdir` result points at a valid `dirent` whose
        // `d_name` is NUL-terminated while the handle stays open.
        let name = unsafe { std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()) }
            .to_string_lossy()
            .into_owned();
        if name != "." && name != ".." {
            // Hide an active transfer, but expose an abandoned upload for owner
            // recovery after a crash. Never silently delete retained data.
            let active = temporary_name(&name)
                && open_at(dir, &name, libc::O_RDONLY | libc::O_NONBLOCK, 0).is_ok_and(|f| {
                    // SAFETY: the probe file owns a live descriptor for the
                    // duration of the call; `flock` only reads the lock state.
                    (unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) }) != 0
                });
            if !active {
                result.push(name);
            }
        }
        if result.len() > 100_000 {
            // SAFETY: `stream` is the live handle opened above and is not used
            // again after this early return.
            unsafe { libc::closedir(stream) };
            return Err("Directory is too large; select a smaller scope".into());
        }
    }
    // SAFETY: same handle, closed exactly once on the normal path.
    unsafe { libc::closedir(stream) };
    result.sort_by_key(|a| a.to_lowercase());
    Ok(result)
}
/// The merge key of a login entry: the lowercased name it was validated with.
fn entry_name(entry: &Value) -> String {
    entry["name"].as_str().unwrap_or_default().to_lowercase()
}
fn temporary_name(name: &str) -> bool {
    name.strip_prefix(".ts-upload-")
        .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}
fn login_file(request: &Value) -> Result<Value> {
    // This file is created or replaced here, and the rename is fsynced, so the
    // NAS root must be a readable descriptor rather than the traversal-only one.
    let dir = open_readable("nas")?;
    let name = "apps-login-password.md";
    let metadata = match stat_at(&dir, name) {
        Ok(meta) => Some(meta),
        Err(_) => {
            // Only a real ENOENT is absence; denied, malformed and symlink paths fail closed.
            // SAFETY: `stat` is plain data, so all-zeroes is a valid initial value.
            let mut st: libc::stat = unsafe { std::mem::zeroed() };
            // SAFETY: `st` is writable, the name is NUL-terminated, and `dir`
            // owns a live descriptor; the result is checked before `st` is read.
            if unsafe {
                libc::fstatat(
                    dir.as_raw_fd(),
                    c(name)?.as_ptr(),
                    &mut st,
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            } == 0
                || std::io::Error::last_os_error().raw_os_error() != Some(libc::ENOENT)
            {
                return Err("Cannot inspect private login file".into());
            }
            None
        }
    };
    let mut version = "absent".to_owned();
    let mut existing_entries = None;
    let mut expected_request = json!({});
    if let Some(meta) = metadata {
        if meta.st_mode & libc::S_IFMT != libc::S_IFREG
            || meta.st_size > 262144
            || meta.st_nlink != 1
        {
            return Err("Login file must be a private regular file under 256 KiB".into());
        }
        let mut file = open_at(&dir, name, libc::O_RDONLY | libc::O_NONBLOCK, 0)?;
        let before = file.metadata().map_err(io)?;
        let mut bytes = Vec::new();
        Read::by_ref(&mut file)
            .take(262145)
            .read_to_end(&mut bytes)
            .map_err(io)?;
        let after = file.metadata().map_err(io)?;
        if bytes.len() > 262144
            || before.dev() != after.dev()
            || before.ino() != after.ino()
            || before.ctime() != after.ctime()
            || before.ctime_nsec() != after.ctime_nsec()
        {
            bytes.fill(0);
            return Err("Login file changed. Refresh before saving.".into());
        }
        version = format!("{:x}", Sha256::digest(&bytes));
        existing_entries = crate::app_logins::exported_entries(&bytes);
        bytes.fill(0);
        expected_request = json!({"expected_dev":after.dev(),"expected_ino":after.ino(),"expected_ctime":after.ctime(),"expected_ctime_nsec":after.ctime_nsec()});
    }
    if request["op"] == "fs_login_status" {
        return Ok(
            json!({"exists":metadata.is_some(),"version":version,"merge_supported":existing_entries.is_some(),"path":"/apps-login-password.md"}),
        );
    }
    if request["expected_version"] != version {
        return Err("Login file changed. Refresh its status and review again.".into());
    }
    let merging = request["mode"] == "merge";
    let mut entries = request["entries"]
        .as_array()
        .cloned()
        .ok_or("Choose existing app logins")?;
    // Validate incoming names before using them as merge keys.
    let mut preview = crate::app_logins::document(&json!(entries))?;
    preview.fill(0);
    if merging && metadata.is_some() {
        let mut previous = existing_entries
            .ok_or("This file contains manual changes. Review explicit replacement instead.")?;
        for entry in entries {
            // The document builder above already rejected an entry without a
            // name, so this is a read of a validated field, not a guess: an
            // absent one is skipped rather than panicking mid-merge.
            let key = entry_name(&entry);
            if let Some(position) = previous.iter().position(|old| entry_name(old) == key) {
                previous[position] = entry;
            } else {
                previous.push(entry);
            }
        }
        entries = previous;
    }
    let mut document = crate::app_logins::document(&json!(entries))?;
    let result = if metadata.is_some() {
        if !merging && request["replace"] != true {
            document.fill(0);
            return Err("Existing login file requires explicit replacement confirmation".into());
        }
        replace_from_input(
            &dir,
            name,
            &expected_request,
            &mut document.as_slice(),
            document.len() as u64,
            true,
        )
    } else {
        let temporary = format!(".ts-upload-{}", crate::random_token()?);
        let result = (|| {
            let mut file = open_at(
                &dir,
                &temporary,
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
                0o600,
            )?;
            // SAFETY: `file` owns a live descriptor and the attribute name is a
            // static NUL-terminated literal, so the call only reads them.
            let cleared = unsafe {
                libc::fremovexattr(file.as_raw_fd(), c"system.posix_acl_access".as_ptr())
            } != 0;
            if cleared
                && !matches!(
                    std::io::Error::last_os_error().raw_os_error(),
                    Some(libc::ENODATA | libc::EOPNOTSUPP)
                )
            {
                return Err("Cannot clear inherited login-file ACL".into());
            }
            // SAFETY: `file` owns a live descriptor for the duration of the call.
            if unsafe { libc::fchmod(file.as_raw_fd(), 0o600) } != 0 {
                return Err("Cannot make login file private".into());
            }
            file.write_all(&document).map_err(io)?;
            file.sync_all().map_err(io)?;
            rename(&dir, &temporary, &dir, name)?;
            dir.sync_all().map_err(io)
        })();
        if result.is_err() {
            let _ = unlink(&dir, &temporary, false);
        }
        result
    };
    document.fill(0);
    result?;
    Ok(
        json!({"saved":true,"path":"/apps-login-password.md","mode":"0600","credentials_returned":false}),
    )
}
fn capacity(dir: &File) -> Result<Value> {
    // SAFETY: `statvfs` is plain data, so all-zeroes is a valid initial value.
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `s` is writable and `dir` owns a live descriptor; `fstatvfs` fills
    // the struct on success.
    if unsafe { libc::fstatvfs(dir.as_raw_fd(), &mut s) } != 0 {
        return Err(io(std::io::Error::last_os_error()));
    }
    let total = s.f_blocks * s.f_frsize;
    let free = s.f_bfree * s.f_frsize;
    Ok(
        json!({"total":total,"free":free,"available":s.f_bavail*s.f_frsize,"used":total-free,"sampled_at":crate::now(),"units":"bytes"}),
    )
}
fn search(area: &str, path: &str, query: &str, recursive: bool) -> Result<Value> {
    if query.trim().is_empty() || query.len() > 512 || query.chars().any(char::is_control) {
        return Err("Enter a filename or part of a filename, up to 512 bytes".into());
    }
    let dir = directory(area, path)?;
    // SAFETY: `statfs` is plain data, so all-zeroes is a valid initial value.
    let mut filesystem: libc::statfs = unsafe { std::mem::zeroed() };
    // SAFETY: `filesystem` is writable and `dir` owns a live descriptor.
    if unsafe { libc::fstatfs(dir.as_raw_fd(), &mut filesystem) } != 0
        || matches!(
            filesystem.f_type as u64,
            0x9fa0 | 0x62656572 | 0x6969 | 0xff534d42 | 0x517b | 0x65735546 | 0x63677270
        )
    {
        return Err(
            "Search a local data folder; virtual and network filesystems are excluded".into(),
        );
    }
    let scope_capacity = capacity(&dir)?;
    let device = dir.metadata().map_err(io)?.dev();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    let mut pending = vec![(dir, path.trim_end_matches('/').to_owned(), 0)];
    let mut entries = Vec::new();
    let mut visited = 0;
    let mut skipped = 0;
    let mut partial = false;
    let query = query.to_lowercase();
    struct Stream(*mut libc::DIR);
    impl Drop for Stream {
        fn drop(&mut self) {
            // SAFETY: the field is only ever built from a non-null `fdopendir`
            // result (see `Stream::open`), and `Drop` runs exactly once.
            unsafe { libc::closedir(self.0) };
        }
    }
    while let Some((dir, base, depth)) = pending.pop() {
        // SAFETY: `dir` owns a live descriptor, so `dup` returns a new owned one.
        let fd = unsafe { libc::dup(dir.as_raw_fd()) };
        if fd < 0 {
            skipped += 1;
            continue;
        }
        // SAFETY: `fd` is the duplicate above and nothing else owns it;
        // `fdopendir` takes ownership only on success.
        let raw = unsafe { libc::fdopendir(fd) };
        if raw.is_null() {
            // SAFETY: `fdopendir` failed, so `fd` is still this frame's to close.
            unsafe {
                libc::close(fd);
            }
            skipped += 1;
            continue;
        }
        let stream = Stream(raw);
        loop {
            if visited >= 10000 || entries.len() >= 500 || std::time::Instant::now() >= deadline {
                partial = true;
                break;
            }
            // SAFETY: `stream` is the live handle built above; `readdir` returns
            // a borrowed pointer or null at end of directory.
            let entry = unsafe { libc::readdir(stream.0) };
            if entry.is_null() {
                break;
            }
            // SAFETY: a non-null result points at a valid `dirent` whose `d_name`
            // is NUL-terminated while the handle stays open.
            let Ok(name) = unsafe { std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()) }.to_str()
            else {
                skipped += 1;
                continue;
            };
            if name == "." || name == ".." {
                continue;
            }
            visited += 1;
            if name.starts_with(".ts-replace-") || name.starts_with(".ts-broker-") {
                continue;
            }
            let active = temporary_name(name)
                && open_at(&dir, name, libc::O_RDONLY | libc::O_NONBLOCK, 0).is_ok_and(|f| {
                    // SAFETY: the probe owns a live descriptor for the call.
                    (unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) }) != 0
                });
            if active {
                continue;
            }
            let Ok(st) = stat_at(&dir, name) else {
                skipped += 1;
                continue;
            };
            let kind = st.st_mode & libc::S_IFMT;
            let full = format!("{base}/{name}");
            if name.to_lowercase().contains(&query) {
                entries.push(json!({"name":name,"path":full,"kind":if kind==libc::S_IFDIR{"directory"}else if kind==libc::S_IFREG{"file"}else if kind==libc::S_IFLNK{"symlink"}else{"other"},"size":st.st_size,"modified":st.st_mtime,"temporary":temporary_name(name)}));
            }
            if recursive && kind == libc::S_IFDIR {
                if depth >= 16 || pending.len() >= 256 || st.st_dev != device {
                    skipped += 1;
                    continue;
                }
                if let Ok(child) = open_at(&dir, name, libc::O_RDONLY | libc::O_DIRECTORY, 0) {
                    // SAFETY: `statfs` is plain data; all-zeroes is valid.
                    let mut filesystem: libc::statfs = unsafe { std::mem::zeroed() };
                    // SAFETY: `filesystem` is writable and `child` owns a live
                    // descriptor for the duration of the call.
                    let same_fs = unsafe { libc::fstatfs(child.as_raw_fd(), &mut filesystem) } == 0;
                    if child.metadata().map(|m| m.dev() == device).unwrap_or(false)
                        && same_fs
                        && !matches!(
                            filesystem.f_type as u64,
                            0x9fa0
                                | 0x62656572
                                | 0x6969
                                | 0xff534d42
                                | 0x517b
                                | 0x65735546
                                | 0x63677270
                        )
                    {
                        pending.push((child, full, depth + 1));
                    } else {
                        skipped += 1;
                    }
                } else {
                    skipped += 1;
                }
            }
        }
        if partial {
            break;
        }
    }
    entries.sort_by_cached_key(|v| v["path"].as_str().unwrap_or("").to_lowercase());
    Ok(
        json!({"path":path,"parent":path,"entries":entries,"total":entries.len(),"capacity":scope_capacity,"private":area=="nas","query":query,"recursive":recursive,"visited":visited,"skipped":skipped,"partial":partial||skipped>0,"limits":{"entries":10000,"results":500,"seconds":3,"depth":16},"content_searched":false}),
    )
}
fn mime(name: &str) -> &'static str {
    match name
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_lowercase()
        .as_str()
    {
        "txt" | "md" | "rs" | "py" | "js" | "css" | "json" | "toml" | "yaml" | "yml" | "log"
        | "csv" | "conf" | "ini" | "sh" => "text/plain; charset=utf-8",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "ogg" => "video/ogg",
        _ => "application/octet-stream",
    }
}
fn unlink(dir: &File, name: &str, directory: bool) -> Result<()> {
    // SAFETY: the name is NUL-terminated and `dir` owns a live descriptor for
    // the duration of the call.
    if unsafe {
        libc::unlinkat(
            dir.as_raw_fd(),
            c(name)?.as_ptr(),
            if directory { libc::AT_REMOVEDIR } else { 0 },
        )
    } != 0
    {
        Err(io(std::io::Error::last_os_error()))
    } else {
        Ok(())
    }
}
fn mkdir(dir: &File, name: &str) -> Result<()> {
    // SAFETY: the name is NUL-terminated and `dir` owns a live descriptor.
    if unsafe { libc::mkdirat(dir.as_raw_fd(), c(name)?.as_ptr(), 0o770) } != 0 {
        Err(io(std::io::Error::last_os_error()))
    } else {
        Ok(())
    }
}
fn rename(src: &File, name: &str, dst: &File, dest: &str) -> Result<()> {
    // SAFETY: both names are NUL-terminated and both directories own live
    // descriptors. `renameat2` with `RENAME_NOREPLACE` is variadic in libc but
    // always reads this fixed set of five arguments.
    #[cfg(target_os = "linux")]
    let result = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            src.as_raw_fd(),
            c(name)?.as_ptr(),
            dst.as_raw_fd(),
            c(dest)?.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    #[cfg(not(target_os = "linux"))]
    let result = -1;
    if result != 0 {
        Err(io(std::io::Error::last_os_error()))
    } else {
        Ok(())
    }
}
fn copy_entry(
    src: &File,
    name: &str,
    dst: &File,
    dest: &str,
    depth: usize,
    count: &mut usize,
) -> Result<()> {
    *count += 1;
    if depth > 32 || *count > 10_000 {
        return Err("Copy limit reached; use smaller batches".into());
    }
    let st = stat_at(src, name)?;
    if st.st_mode & libc::S_IFMT == libc::S_IFDIR {
        mkdir(dst, dest)?;
        let a = open_at(src, name, libc::O_RDONLY | libc::O_DIRECTORY, 0)?;
        let b = open_at(dst, dest, libc::O_RDONLY | libc::O_DIRECTORY, 0)?;
        for item in names(&a)? {
            copy_entry(&a, &item, &b, &item, depth + 1, count)?;
        }
        b.sync_all().map_err(io)?;
        return Ok(());
    }
    if st.st_mode & libc::S_IFMT != libc::S_IFREG {
        return Err("Copy of symlinks/devices is not supported".into());
    }
    let mut input = open_at(src, name, libc::O_RDONLY | libc::O_NONBLOCK, 0)?;
    let before = input.metadata().map_err(io)?;
    if !before.is_file() || before.dev() != st.st_dev || before.ino() != st.st_ino {
        return Err("Copy source changed before it could be opened".into());
    }
    let mut output = open_at(
        dst,
        dest,
        libc::O_RDWR | libc::O_CREAT | libc::O_EXCL,
        0o660,
    )?;
    let result: Result<()> = (|| {
        let mut hash = Sha256::new();
        let mut buf = [0; 65536];
        let mut bytes = 0u64;
        loop {
            let n = input.read(&mut buf).map_err(io)?;
            if n == 0 {
                break;
            }
            bytes += n as u64;
            if bytes > 16 * 1024 * 1024 * 1024 {
                return Err("File exceeds copy budget".into());
            }
            hash.update(&buf[..n]);
            output.write_all(&buf[..n]).map_err(io)?;
        }
        output.sync_all().map_err(io)?;
        output.seek(SeekFrom::Start(0)).map_err(io)?;
        let mut verify = Sha256::new();
        loop {
            let n = output.read(&mut buf).map_err(io)?;
            if n == 0 {
                break;
            }
            verify.update(&buf[..n]);
        }
        let after = input.metadata().map_err(io)?;
        if hash.finalize() != verify.finalize()
            || before.len() != after.len()
            || before.mtime() != after.mtime()
            || before.mtime_nsec() != after.mtime_nsec()
            || before.ctime() != after.ctime()
            || before.ctime_nsec() != after.ctime_nsec()
        {
            return Err("Source changed during copy; source retained".into());
        }
        dst.sync_all().map_err(io)?;
        Ok(())
    })();
    result
        .map_err(|error| format!("{error}; a partial destination may remain for owner inspection"))
}
fn remove_entry(dir: &File, name: &str, depth: usize) -> Result<()> {
    if depth > 32 {
        return Err("Delete depth limit reached".into());
    }
    let st = stat_at(dir, name)?;
    let is_dir = st.st_mode & libc::S_IFMT == libc::S_IFDIR;
    if is_dir {
        let sub = open_at(dir, name, libc::O_RDONLY | libc::O_DIRECTORY, 0)?;
        for entry in names(&sub)? {
            remove_entry(&sub, &entry, depth + 1)?;
        }
    }
    unlink(dir, name, is_dir)
}
fn expected(file: &File, request: &Value, parent: bool) -> Result<()> {
    let m = file.metadata().map_err(io)?;
    let (dev, ino) = if parent {
        ("expected_parent_dev", "expected_parent_ino")
    } else {
        ("expected_dev", "expected_ino")
    };
    if request[dev].as_u64() != Some(m.dev()) || request[ino].as_u64() != Some(m.ino()) {
        return Err("Approved object changed".into());
    }
    let (ctime, nanos) = if parent {
        ("expected_parent_ctime", "expected_parent_ctime_nsec")
    } else {
        ("expected_ctime", "expected_ctime_nsec")
    };
    if request[ctime].as_i64().is_some_and(|v| v != m.ctime())
        || request[nanos].as_i64().is_some_and(|v| v != m.ctime_nsec())
    {
        return Err("Approved object changed".into());
    }
    Ok(())
}
fn replace_from_input(
    dir: &File,
    name: &str,
    request: &Value,
    input: &mut impl Read,
    length: u64,
    private_result: bool,
) -> Result<()> {
    let original = open_at(dir, name, libc::O_WRONLY | libc::O_NONBLOCK, 0)?;
    expected(&original, request, false)?;
    let old = original.metadata().map_err(io)?;
    // SAFETY: `geteuid` takes no arguments and cannot fail.
    if !old.is_file() || old.nlink() != 1 || old.uid() != unsafe { libc::geteuid() } {
        return Err("Replace requires one owner-owned non-aliased regular file".into());
    }
    let stage = format!(".ts-replace-{}", crate::random_token()?);
    // SAFETY: the name is NUL-terminated and `dir` owns a live descriptor.
    if unsafe { libc::mkdirat(dir.as_raw_fd(), c(&stage)?.as_ptr(), 0o700) } != 0 {
        return Err(io(std::io::Error::last_os_error()));
    }
    let private = open_at(dir, &stage, libc::O_RDONLY | libc::O_DIRECTORY, 0)?;
    if private.metadata().map_err(io)?.uid() != old.uid() {
        return Err("Private staging directory changed".into());
    }
    let mut retain_recovery = false;
    let result = (|| {
        let mut file = open_at(
            &private,
            "replacement",
            libc::O_RDWR | libc::O_CREAT | libc::O_EXCL,
            0o600,
        )?;
        let copied = std::io::copy(&mut input.take(length), &mut file).map_err(io)?;
        if copied != length {
            return Err("Replacement interrupted; original retained".into());
        }
        // Do not inherit a broader directory ACL. A normal broker write preserves
        // the original ACL/group; cleaned log exports deliberately become private.
        // SAFETY: `file` owns a live descriptor and the attribute name is a
        // static NUL-terminated literal, so the call only reads them.
        if unsafe { libc::fremovexattr(file.as_raw_fd(), c"system.posix_acl_access".as_ptr()) } != 0
            && !matches!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(libc::ENODATA | libc::EOPNOTSUPP)
            )
        {
            return Err("Could not clear inherited staging ACL".into());
        }
        if !private_result {
            // SAFETY: `file` owns a live descriptor for the call; `u32::MAX`
            // keeps the owner unchanged and only the group is rewritten.
            let regrouped = unsafe { libc::fchown(file.as_raw_fd(), u32::MAX, old.gid()) } == 0;
            if file.metadata().map_err(io)?.gid() != old.gid() && !regrouped {
                return Err("Cannot preserve the original file group".into());
            }
            let mut acl = vec![0u8; 65536];
            // SAFETY: both descriptors are live, both names are static
            // NUL-terminated literals, and `acl` is writable for `acl.len()`.
            let n = unsafe {
                libc::fgetxattr(
                    original.as_raw_fd(),
                    c"system.posix_acl_access".as_ptr(),
                    acl.as_mut_ptr() as *mut _,
                    acl.len(),
                )
            };
            if n > 0
                // SAFETY: `n` bytes were just read into `acl`, so the pointer and
                // its length describe initialised memory that is still alive.
                && unsafe {
                    libc::fsetxattr(
                        file.as_raw_fd(),
                        c"system.posix_acl_access".as_ptr(),
                        acl.as_ptr() as *const _,
                        n as usize,
                        0,
                    )
                } != 0
            {
                return Err("Could not preserve the original ACL".into());
            }
            if n < 0 && std::io::Error::last_os_error().raw_os_error() != Some(libc::ENODATA) {
                return Err("Could not inspect the original ACL".into());
            }
        }
        // SAFETY: `file` owns a live descriptor for the duration of the call.
        if unsafe {
            libc::fchmod(
                file.as_raw_fd(),
                if private_result {
                    0o600
                } else {
                    old.mode() & 0o777
                },
            )
        } != 0
        {
            return Err(io(std::io::Error::last_os_error()));
        }
        file.sync_all().map_err(io)?;
        expected(&original, request, false)?;
        // Keep a stable name CString alive across the syscall.
        let target = c(name)?;
        // SAFETY: both names are NUL-terminated and both directories own live
        // descriptors across the call. `RENAME_EXCHANGE` reads this fixed set of
        // five arguments, which is what the syscall expects for renameat2.
        let rc = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                private.as_raw_fd(),
                c"replacement".as_ptr(),
                dir.as_raw_fd(),
                target.as_ptr(),
                libc::RENAME_EXCHANGE,
            )
        };
        if rc != 0 {
            return Err(io(std::io::Error::last_os_error()));
        }
        retain_recovery = true;
        let moved = stat_at(&private, "replacement")?;
        if moved.st_dev != old.dev() || moved.st_ino != old.ino() {
            // SAFETY: same arguments as the exchange above; both directories and
            // both names are still alive here.
            let _ = unsafe {
                libc::syscall(
                    libc::SYS_renameat2,
                    private.as_raw_fd(),
                    c"replacement".as_ptr(),
                    dir.as_raw_fd(),
                    target.as_ptr(),
                    libc::RENAME_EXCHANGE,
                )
            };
            return Err(format!("Target changed; retained recovery data in {stage}"));
        }
        dir.sync_all().map_err(io)?;
        unlink(&private, "replacement", false)?;
        retain_recovery = false;
        Ok(())
    })();
    if result.is_err() && !retain_recovery {
        let _ = unlink(&private, "replacement", false);
    }
    let _ = unlink(dir, &stage, true);
    result
}
fn broker_mutate(area: &str, path: &str, op: &str, request: &Value) -> Result<()> {
    let (dir, name) = parent(area, path)?;
    if op == "fs_broker_create" || op == "fs_broker_delete" {
        expected(&dir, request, true)?;
    }
    if op == "fs_broker_delete" {
        // Keep the approved inode open across rename so it cannot be recycled.
        let original = open_at(&dir, &name, libc::O_RDONLY | libc::O_NONBLOCK, 0)?;
        expected(&original, request, false)?;
        let quarantine = format!(".ts-delete-{}", crate::random_token()?);
        // SAFETY: the name is NUL-terminated and `dir` owns a live descriptor.
        if unsafe { libc::mkdirat(dir.as_raw_fd(), c(&quarantine)?.as_ptr(), 0o700) } != 0 {
            return Err(io(std::io::Error::last_os_error()));
        }
        let private = open_at(&dir, &quarantine, libc::O_RDONLY | libc::O_DIRECTORY, 0)?;
        // SAFETY: `geteuid` takes no arguments and cannot fail.
        if private.metadata().map_err(io)?.uid() != unsafe { libc::geteuid() } {
            return Err("Private staging directory changed".into());
        }
        rename(&dir, &name, &private, "target")?;
        let moved = open_at(&private, "target", libc::O_RDONLY | libc::O_NONBLOCK, 0);
        let checked = moved.and_then(|file| {
            let m = file.metadata().map_err(io)?;
            let original_meta = original.metadata().map_err(io)?;
            if m.dev() != original_meta.dev() || m.ino() != original_meta.ino() {
                return Err("Approved object changed".into());
            }
            if !m.is_file() || m.nlink() != 1 {
                return Err("Only one non-aliased regular file may be deleted".into());
            }
            Ok(())
        });
        if let Err(error) = checked {
            return match rename(&private, "target", &dir, &name) {
                Ok(()) => {
                    let _ = unlink(&dir, &quarantine, true);
                    Err(error)
                }
                Err(_) => Err(format!(
                    "{error}; recover the retained object at {quarantine}/target"
                )),
            };
        }
        unlink(&private, "target", false)?;
        let _ = unlink(&dir, &quarantine, true);
    } else {
        let content = request["content"]
            .as_str()
            .ok_or("Missing approved content")?
            .as_bytes();
        if content.len() > 65536 {
            return Err("Approved write exceeds 64 KiB".into());
        }
        if op == "fs_broker_create" {
            let stage = format!(".ts-create-{}", crate::random_token()?);
            // SAFETY: the name is NUL-terminated and `dir` owns a live descriptor.
            if unsafe { libc::mkdirat(dir.as_raw_fd(), c(&stage)?.as_ptr(), 0o700) } != 0 {
                return Err(io(std::io::Error::last_os_error()));
            }
            let private = open_at(&dir, &stage, libc::O_RDONLY | libc::O_DIRECTORY, 0)?;
            // SAFETY: `geteuid` takes no arguments and cannot fail.
            if private.metadata().map_err(io)?.uid() != unsafe { libc::geteuid() } {
                return Err("Private staging directory changed".into());
            }
            let mut file = open_at(
                &private,
                "target",
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
                0o600,
            )?;
            let result = file
                .write_all(content)
                .and_then(|_| file.sync_all())
                .map_err(io);
            if result.is_err() {
                let _ = unlink(&private, "target", false);
                let _ = unlink(&dir, &stage, true);
            }
            result?;
            let result = rename(&private, "target", &dir, &name);
            if result.is_err() {
                let _ = unlink(&private, "target", false);
            }
            let _ = unlink(&dir, &stage, true);
            result?;
        } else {
            replace_from_input(
                &dir,
                &name,
                request,
                &mut std::io::Cursor::new(content),
                content.len() as u64,
                false,
            )?;
        }
    }
    dir.sync_all().map_err(io)
}
pub fn actor() -> Result<()> {
    let stdin = std::io::stdin();
    let mut input = stdin.lock();
    let mut line = String::new();
    input
        .by_ref()
        .take(131073)
        .read_line(&mut line)
        .map_err(io)?;
    if line.len() > 131072 {
        return Err("Request too large".into());
    }
    let request: Value = serde_json::from_str(&line).map_err(|_| "Invalid file request")?;
    let area = request["area"].as_str().unwrap_or("nas");
    let path = request["path"].as_str().unwrap_or("/");
    let op = request["op"].as_str().unwrap_or("");
    match op {
        "fs_login_status" | "fs_login_save" => {
            if area != "nas" {
                return Err("Login file is private NAS only".into());
            }
            let result = login_file(&request)?;
            println!("{}", json!({"ok":true,"data":result}));
        }
        "fs_search" => {
            let result = search(
                area,
                path,
                request["query"].as_str().unwrap_or(""),
                request["recursive"].as_bool().unwrap_or(true),
            )?;
            println!("{}", json!({"ok":true,"data":result}));
        }
        "fs_guard_replace" => {
            let length = request["length"]
                .as_u64()
                .filter(|n| *n <= 1024 * 1024)
                .ok_or("Replacement exceeds 1 MiB")?;
            let (dir, name) = parent(area, path)?;
            replace_from_input(&dir, &name, &request, &mut input, length, true)?;
            println!("{}", json!({"ok":true,"data":{"ok":true,"bytes":length}}));
        }
        "fs_broker_write" | "fs_broker_create" | "fs_broker_delete" => {
            broker_mutate(area, path, op, &request)?;
            println!("{}", json!({"ok":true,"data":{"ok":true}}));
        }
        "fs_places" => {
            println!("{}", json!({"ok":true,"data":places(area)}));
        }
        "fs_list" | "fs_broker_list" => {
            let dir = directory(area, path)?;
            if op == "fs_broker_list" {
                expected(&dir, &request, false)?;
            }
            let all = names(&dir)?;
            let offset = request["offset"].as_u64().unwrap_or(0) as usize;
            let mut entries = Vec::new();
            for name in all.iter().skip(offset).take(500) {
                if let Ok(st) = stat_at(&dir, name) {
                    let mode = st.st_mode & libc::S_IFMT;
                    entries.push(json!({"name":name,"path":format!("{}/{}",path.trim_end_matches('/'),name),"kind":if mode==libc::S_IFDIR{"directory"}else if mode==libc::S_IFREG{"file"}else if mode==libc::S_IFLNK{"symlink"}else{"other"},"size":st.st_size,"modified":st.st_mtime,"temporary":temporary_name(name)}));
                }
            }
            let mut p = parts(path)?;
            p.pop();
            // Both areas report capacity: the Files surface no longer renders it,
            // but the payload stays truthful for API clients and the native
            // fixture that asserts the mounted NAS size.
            let scope = json!(capacity(&dir)?);
            println!(
                "{}",
                json!({"ok":true,"data":{"path":path,"parent":format!("/{}",p.join("/")),"entries":entries,"total":all.len(),"capacity":scope,"private":area=="nas"}})
            );
        }
        "fs_read" => {
            let (dir, name) = parent(area, path)?;
            let mut file = open_at(&dir, &name, libc::O_RDONLY | libc::O_NONBLOCK, 0)?;
            let metadata = file.metadata().map_err(io)?;
            if !metadata.is_file() {
                return Err("Only regular files can be downloaded".into());
            }
            if request["expected_dev"].is_u64() {
                expected(&file, &request, false)?;
            }
            if request["expected_dev"]
                .as_u64()
                .is_some_and(|v| v != metadata.dev())
                || request["expected_ino"]
                    .as_u64()
                    .is_some_and(|v| v != metadata.ino())
            {
                return Err("Approved object changed".into());
            }
            let size = metadata.len();
            let preview = request["preview"].as_bool().unwrap_or(false);
            let content = mime(&name);
            if preview && content == "application/octet-stream" {
                return Err("Unsupported preview; use Download".into());
            }
            if preview && content.starts_with("image/") && size > 20 * 1024 * 1024 {
                return Err("Image preview exceeds 20 MiB".into());
            }
            let start = request["start"].as_u64().unwrap_or(0);
            if start > size {
                return Err("Invalid range".into());
            }
            let mut length = request["length"]
                .as_u64()
                .unwrap_or(size - start)
                .min(size - start);
            if preview && content.starts_with("text/") {
                length = length.min(256 * 1024);
            }
            RESPONSE_STARTED.store(true, std::sync::atomic::Ordering::SeqCst);
            println!(
                "{}",
                json!({"ok":true,"data":{"size":size,"start":start,"length":length,"content_type":content,"filename":name,"truncated":length<size && content.starts_with("text/"),"expected_dev":metadata.dev(),"expected_ino":metadata.ino(),"expected_ctime":metadata.ctime(),"expected_ctime_nsec":metadata.ctime_nsec()}})
            );
            std::io::stdout().flush().map_err(io)?;
            file.seek(SeekFrom::Start(start)).map_err(io)?;
            std::io::copy(&mut file.take(length), &mut std::io::stdout()).map_err(io)?;
        }
        "fs_upload" => {
            let length = request["length"]
                .as_u64()
                .ok_or("Content-Length is required")?;
            if length > 512 * 1024 * 1024 {
                return Err("Upload exceeds 512 MiB".into());
            }
            let (dir, name) = parent(area, path)?;
            if stat_at(&dir, &name).is_ok() {
                return Err("Destination exists; overwrite is never implicit".into());
            }
            let temp = format!(".ts-upload-{}", crate::random_token()?);
            let mut file = open_at(
                &dir,
                &temp,
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
                if area == "nas" { 0o640 } else { 0o660 },
            )?;
            // SAFETY: `file` owns a live descriptor for the duration of the call.
            if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
                return Err("Could not lock upload staging file".into());
            }
            let result: Result<()> = (|| {
                let actual = std::io::copy(&mut input.take(length), &mut file).map_err(io)?;
                if actual != length {
                    return Err("Upload interrupted; temporary file removed".into());
                }
                file.sync_all().map_err(io)?;
                rename(&dir, &temp, &dir, &name)?;
                dir.sync_all().map_err(io)?;
                Ok(())
            })();
            if result.is_err() {
                let _ = unlink(&dir, &temp, false);
            }
            result?;
            println!("{}", json!({"ok":true,"data":{"ok":true,"bytes":length}}));
        }
        "fs_mutate" => {
            let action = request["action"].as_str().unwrap_or("");
            let (src, name) = parent(area, path)?;
            match action {
                "mkdir" => mkdir(&src, &name)?,
                // An empty file the owner can then open with any tool; the file
                // manager has no editor, so this is the equivalent of Finder's
                // "New Empty File".
                "create" => {
                    let file = open_at(
                        &src,
                        &name,
                        libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW,
                        0o600,
                    )?;
                    file.sync_all().map_err(io)?;
                }
                "delete" => {
                    if request["confirmed"] != true {
                        return Err("Permanent deletion requires explicit confirmation".into());
                    }
                    remove_entry(&src, &name, 0)?;
                }
                "rename" | "copy" | "move" => {
                    let dest = request["destination"]
                        .as_str()
                        .ok_or("Destination is required")?;
                    if parts(dest)?.starts_with(&parts(path)?) {
                        return Err("Cannot copy or move into itself".into());
                    }
                    let (dst, destname) = parent(area, dest)?;
                    if action == "copy" {
                        copy_entry(&src, &name, &dst, &destname, 0, &mut 0)?;
                    } else if let Err(error) = rename(&src, &name, &dst, &destname) {
                        if action != "move"
                            || !error.contains("cross-device") && !error.contains("Cross-device")
                        {
                            return Err(error);
                        }
                        let before = stat_at(&src, &name)?;
                        copy_entry(&src, &name, &dst, &destname, 0, &mut 0)?;
                        let after = stat_at(&src, &name)?;
                        if before.st_ino != after.st_ino || before.st_mtime != after.st_mtime {
                            return Err(
                                "Source changed; copied destination and original retained".into()
                            );
                        }
                        remove_entry(&src, &name, 0)?;
                    }
                }
                _ => return Err("Unsupported file operation".into()),
            }
            src.sync_all().map_err(io)?;
            println!("{}", json!({"ok":true,"data":{"ok":true}}));
        }
        _ => return Err("Unsupported file operation".into()),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_traversal_and_control_characters() {
        assert!(parts("/a/../secret").is_err());
        assert!(parts("/a\nheader").is_err());
        assert_eq!(parts("/a/b").unwrap(), vec!["a", "b"]);
    }
    /// A root the account may traverse but not list must not dead-end Storage:
    /// the places list offers what can be read, and listing the root fails only
    /// for the root itself.
    #[test]
    fn storage_offers_readable_places_instead_of_only_the_root() {
        let payload = super::places("storage");
        let places = payload["places"].as_array().expect("places array");
        assert!(!places.is_empty(), "Storage must offer at least one place");
        for place in places {
            let path = place["path"].as_str().unwrap();
            assert!(path.starts_with('/'), "{path} must be absolute");
            assert!(
                super::directory("storage", path).is_ok(),
                "{path} must open"
            );
        }
        // The NAS area is a single private root, offered even when this account
        // cannot list it: the place list must never hide the only Files root.
        let nas = super::places("nas");
        assert_eq!(nas["places"].as_array().unwrap().len(), 1);
        assert_eq!(nas["places"][0]["path"], "/");
        assert_eq!(nas["places"][0]["label"], "Private NAS");
    }

    #[test]
    fn active_content_never_has_inline_mime() {
        assert_eq!(mime("attack.svg"), "application/octet-stream");
        assert_eq!(mime("attack.html"), "application/octet-stream");
        assert_eq!(mime("clip.mp4"), "video/mp4");
    }
}
