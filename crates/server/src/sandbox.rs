//! Native harness launcher. Call before creating any threads or Tokio runtime.
use std::os::unix::process::CommandExt;
use std::{
    env,
    path::{Path, PathBuf},
    process::Command,
};

const HOME: &str = "/home/huou07";

/// The dashboard and harnesses already run as the owner, so there is no
/// separate identity to assume, no sandbox rules to apply and no private
/// scratch directory to hand over.
pub fn run(harness: &str, args: &[String]) -> Result<(), String> {
    let web = args.first().is_some_and(|value| value == "--web");
    if web && harness == "codex" {
        return Err("Codex has no web service".into());
    }
    let mut command = if web && harness == "dsh" {
        let mut command = Command::new("/usr/bin/python3");
        command.arg(crate::paths::dsh_launcher());
        command
    } else {
        let mut command = Command::new(Path::new(HOME).join(".local/bin").join(harness));
        if web && harness == "opencode" {
            command.args(["web", "--hostname", "127.0.0.1", "--port", "4097"]);
        }
        command
    };
    command.args(if web { &args[1..] } else { args });
    let temporary = env::var_os("TMPDIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"));
    command
        .env_clear()
        .current_dir(env::current_dir().unwrap_or_else(|_| PathBuf::from(HOME)))
        .env("HOME", HOME)
        .env("USER", "huou07")
        .env("LOGNAME", "huou07")
        .env("DSH_HOME", format!("{HOME}/.dsh"))
        .env("DSH_URL_FILE", crate::paths::dsh_url_file())
        .env("CODEX_HOME", format!("{HOME}/.codex"))
        .env(
            "PATH",
            format!("{HOME}/.local/bin:{HOME}/.cargo/bin:{HOME}/.local/share/flutter/bin:{HOME}/.local/share/playwright-cli/node_modules/.bin:/usr/local/bin:/usr/bin:/bin"),
        )
        .env("PUB_CACHE", format!("{HOME}/.pub-cache"))
        .env("PLAYWRIGHT_BROWSERS_PATH", format!("{HOME}/.cache/ms-playwright"))
        .env("CARGO_HOME", format!("{HOME}/.cargo"))
        .env("RUSTUP_HOME", format!("{HOME}/.rustup"))
        .env("TMPDIR", &temporary)
        .env("NPM_CONFIG_USERCONFIG", format!("{HOME}/.npmrc"))
        .env("GIT_CONFIG_COUNT", "0")
        .env("GIT_CONFIG_PARAMETERS", format!("'safe.directory={HOME}/*'"))
        .env(
            "TERM",
            env::var("TERM")
                .ok()
                .filter(|v| v.len() < 128 && !v.contains('\0'))
                .unwrap_or_else(|| "xterm-256color".into()),
        );
    if web && harness == "opencode" {
        for key in ["OPENCODE_SERVER_USERNAME", "OPENCODE_SERVER_PASSWORD"] {
            if let Some(value) = env::var_os(key) {
                command.env(key, value);
            }
        }
    }
    if web {
        let mut child = command
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .map_err(|_| "Native web harness could not start")?;
        let stdout = child.stdout.take().ok_or("Native output unavailable")?;
        let stderr = child
            .stderr
            .take()
            .ok_or("Native error output unavailable")?;
        let out = std::thread::spawn(move || crate::redact::stream(stdout, std::io::stdout()));
        let err = std::thread::spawn(move || crate::redact::stream(stderr, std::io::stderr()));
        let status = child.wait().map_err(|_| "Native web harness wait failed")?;
        out.join()
            .map_err(|_| "Log redaction thread failed")?
            .map_err(|_| "Log output failed")?;
        err.join()
            .map_err(|_| "Log redaction thread failed")?
            .map_err(|_| "Log output failed")?;
        return if status.success() {
            Ok(())
        } else {
            Err("Native web harness exited; inspect the redacted service log".into())
        };
    }
    Err(format!("Native harness exec failed: {}", command.exec()))
}
