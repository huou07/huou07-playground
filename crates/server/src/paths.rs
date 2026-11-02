//! Default locations for a single-user installation.
//!
//! The production package keeps the account-wide layout under `/var/lib` and
//! `/etc`. When the binary runs as an ordinary desktop user (`geteuid() != 0`)
//! it keeps everything inside the usual XDG directories instead, so a machine
//! with one login can run the dashboard and the harnesses as that login with no
//! service accounts, ACLs or root helper.
use std::path::PathBuf;

fn env_path(key: &str) -> Option<PathBuf> {
    std::env::var_os(key).map(PathBuf::from)
}

fn home() -> PathBuf {
    env_path("HOME").unwrap_or_else(|| "/home/huou07".into())
}

pub(crate) fn data() -> PathBuf {
    env_path("XDG_DATA_HOME").unwrap_or_else(|| home().join(".local/share"))
}

pub(crate) fn config() -> PathBuf {
    env_path("XDG_CONFIG_HOME").unwrap_or_else(|| home().join(".config"))
}

pub(crate) fn cache() -> PathBuf {
    env_path("XDG_CACHE_HOME").unwrap_or_else(|| home().join(".cache"))
}

/// `$XDG_DATA_HOME/huou07-playground` (override with `H07P_STATE_DIR`).
pub(crate) fn state() -> PathBuf {
    env_path("H07P_STATE_DIR").unwrap_or_else(|| data().join("huou07-playground"))
}

/// `$XDG_CONFIG_HOME/huou07-playground`.
pub(crate) fn app_config() -> PathBuf {
    config().join("huou07-playground")
}

/// `$XDG_CACHE_HOME/huou07-playground`.
pub(crate) fn app_cache() -> PathBuf {
    cache().join("huou07-playground")
}

/// `$XDG_RUNTIME_DIR/h07p` when available, else the state directory.
pub(crate) fn run_dir() -> PathBuf {
    env_path("XDG_RUNTIME_DIR")
        .map(|dir| dir.join("h07p"))
        .unwrap_or_else(|| state().join("run"))
}

/// True when the process is not the packaged root helper/launcher.
pub(crate) fn single_user() -> bool {
    unsafe { libc::geteuid() != 0 }
}

/// Control-socket location shared by the helper and the dashboard.
pub(crate) fn admin_socket() -> PathBuf {
    if let Some(path) = env_path("H07P_HELPER_SOCKET") {
        return path;
    }
    if single_user() {
        run_dir().join("admin.sock")
    } else {
        "/run/h07p/admin.sock".into()
    }
}

/// File the DSH launcher publishes its private login token to.
pub(crate) fn dsh_url_file() -> PathBuf {
    env_path("DSH_URL_FILE").unwrap_or_else(|| state().join("run/dsh-url"))
}

/// Native web launcher script used by the dsh web service.
pub(crate) fn dsh_launcher() -> PathBuf {
    env_path("H07P_DSH_LAUNCHER")
        .unwrap_or_else(|| home().join(".local/lib/huou07-playground/dsh-dashboard-launcher.py"))
}

/// Installed release root (`~/.local/lib/huou07-playground`).
pub(crate) fn install_dir() -> PathBuf {
    env_path("H07P_INSTALL_DIR").unwrap_or_else(|| home().join(".local/lib/huou07-playground"))
}
