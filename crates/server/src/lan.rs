//! Owner opt-in LAN access for the private NAS.
//!
//! The dashboard itself stays on loopback. This module adds one listener on the
//! LAN address that forwards to the same server, so a phone on the same network
//! reaches the NAS through the normal owner sign-in. Nothing here grants
//! anonymous access: the forwarder is a transport, and every request still
//! passes the one authentication gate in `api::gate`.
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};

/// A dedicated port on the LAN address. It never reuses the loopback port, so
/// the two surfaces stay distinguishable in `ss` and in a firewall rule.
pub(crate) const LAN_PORT: u16 = 8766;
/// How often the listener looks up from accept to notice a stop request.
const POLL_INTERVAL: Duration = Duration::from_millis(150);

static RUNNING: AtomicBool = AtomicBool::new(false);
static CACHED_ADDRESS: Mutex<Option<String>> = Mutex::new(None);

fn state_file() -> PathBuf {
    crate::paths::state().join("lan.json")
}

fn read(path: &Path) -> String {
    fs::read_to_string(path).unwrap_or_default()
}

/// The opt-in flag plus the address it was last served on.
fn preferences() -> (bool, String) {
    let value: Value = serde_json::from_str(&read(&state_file())).unwrap_or(Value::Null);
    (
        value["enabled"].as_bool() == Some(true),
        value["address"].as_str().unwrap_or_default().to_string(),
    )
}

/// Writes the flag with the same durability rules as the app registry: a temp
/// file in the same directory, mode 0600, `fsync`, rename, then `fsync` on the
/// directory so a power loss cannot leave a half-written preference behind.
fn write_preferences(enabled: bool, address: &str) -> Result<(), String> {
    let path = state_file();
    let parent = path.parent().ok_or("State directory unavailable")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let data = serde_json::to_vec(&json!({"enabled":enabled,"address":address}))
        .map_err(|e| e.to_string())?;
    let stamp = crate::now();
    let temporary = parent.join(format!(".lan-{}-{stamp}", std::process::id()));
    let result = (|| -> Result<(), String> {
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temporary)
            .map_err(|e| e.to_string())?;
        output.write_all(&data).map_err(|e| e.to_string())?;
        output.sync_all().map_err(|e| e.to_string())?;
        fs::rename(&temporary, &path).map_err(|e| e.to_string())?;
        if let Ok(dir) = fs::File::open(parent) {
            let _ = dir.sync_all();
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

/// The LAN address of this host: the source address the kernel would use to
/// reach the default route. A UDP connect sends no packet, so this reads the
/// routing table without touching the network.
pub(crate) fn lan_address() -> Option<String> {
    if let Some(cached) = CACHED_ADDRESS.lock().ok().and_then(|a| a.clone()) {
        return Some(cached);
    }
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("1.1.1.1:53").ok()?;
    let address = socket.local_addr().ok()?.ip().to_string();
    if address.parse::<Ipv4Addr>().is_ok() && is_private(&address) {
        if let Ok(mut slot) = CACHED_ADDRESS.lock() {
            *slot = Some(address.clone());
        }
        return Some(address);
    }
    None
}

/// Only a private address may be published on the LAN socket; a host with a
/// routable address and no NAT must not turn the NAS into a public share.
fn is_private(address: &str) -> bool {
    match address.parse::<Ipv4Addr>() {
        Ok(ip) => ip.is_private() || ip.is_link_local(),
        Err(_) => false,
    }
}

/// Starts forwarding if it is not already running. Idempotent.
fn ensure_started(address: String) {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::Builder::new()
        .name("ts-lan".into())
        .spawn(move || {
            while RUNNING.load(Ordering::SeqCst) {
                match TcpListener::bind((address.as_str(), LAN_PORT)) {
                    Ok(listener) => {
                        // Non-blocking accept: a blocking accept would keep the
                        // port bound after the owner switched sharing off, so
                        // the switch could be turned on but never off.
                        let _ = listener.set_nonblocking(true);
                        while RUNNING.load(Ordering::SeqCst) {
                            match listener.accept() {
                                Ok((client, _)) => {
                                    crate::bounded_spawn(move || forward(client));
                                }
                                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                                    std::thread::sleep(POLL_INTERVAL);
                                }
                                Err(_) => break,
                            }
                        }
                        // Dropping the listener here is what actually closes the
                        // port; the loop above only exits on stop or a dead
                        // address.
                        drop(listener);
                    }
                    Err(_) => std::thread::sleep(Duration::from_secs(2)),
                }
                if RUNNING.load(Ordering::SeqCst) {
                    // The address went away (interface dropped): retry.
                    std::thread::sleep(Duration::from_secs(2));
                }
            }
        })
        .ok();
}

fn stop() {
    RUNNING.store(false, Ordering::SeqCst);
}

fn dashboard_port() -> u16 {
    std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8765)
}

/// Bidirectional byte pump to the loopback dashboard on the same port. The
/// HTTP layer above is unchanged, so the LAN client gets the same gate, the
/// same cookies and the same CSRF checks as `127.0.0.1`.
fn forward(mut client: TcpStream) {
    let Ok(mut upstream) = TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], dashboard_port())),
        Duration::from_secs(5),
    ) else {
        return;
    };
    for stream in [&client, &upstream] {
        let _ = stream.set_nodelay(true);
        // Long-lived downloads and the terminal WebSocket stay open; an idle
        // socket that nobody reuses simply ends after this bound.
        let _ = stream.set_read_timeout(Some(Duration::from_secs(3600)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(3600)));
    }
    let (Ok(mut client_in), Ok(mut upstream_in)) = (client.try_clone(), upstream.try_clone())
    else {
        return;
    };
    let request = std::thread::spawn(move || pump(&mut client_in, &mut upstream_in));
    pump(&mut upstream, &mut client);
    let _ = request.join();
}

fn pump(from: &mut TcpStream, to: &mut TcpStream) {
    let mut buffer = [0u8; 32 * 1024];
    loop {
        let Ok(read) = from.read(&mut buffer) else {
            break;
        };
        if read == 0 {
            break;
        }
        if to.write_all(&buffer[..read]).is_err() {
            break;
        }
        let _ = to.flush();
    }
    let _ = to.shutdown(std::net::Shutdown::Write);
}

/// `GET /api/nas/lan` — is it on, and what address would it use?
pub(crate) fn status() -> Value {
    let (enabled, stored) = preferences();
    let address = lan_address().or_else(|| (!stored.is_empty()).then_some(stored));
    json!({
        "available": address.is_some(),
        "enabled": enabled,
        "running": enabled && RUNNING.load(Ordering::SeqCst),
        "address": address,
        "port": LAN_PORT,
        "url": address.as_ref().map(|a| format!("http://{a}:{LAN_PORT}/")),
        "firewall_open": firewall_open(),
        "reason": if address.is_none() { "No private LAN IPv4 address is assigned to this host." } else { "" },
    })
}

/// `POST /api/nas/lan` — `{"enabled":true|false}`.
pub(crate) fn set(enabled: bool) -> Result<Value, String> {
    let address = lan_address().ok_or("No private LAN IPv4 address is assigned to this host")?;
    if enabled {
        // The firewall rule is part of "on": opening the preference and leaving
        // the default-deny policy in place would look like a broken switch.
        set_firewall(true, &address)?;
        write_preferences(true, &address)?;
        ensure_started(address);
    } else {
        write_preferences(false, &address)?;
        stop();
        // Best effort: a stale rule is harmless (nothing listens) but the owner
        // asked for it off, so remove it too.
        let _ = set_firewall(false, &address);
    }
    Ok(status())
}

/// Reopens the listener after a restart when the owner left it on.
pub(crate) fn restore() {
    let (enabled, _) = preferences();
    if enabled {
        if let Some(address) = lan_address() {
            ensure_started(address);
        }
    }
}

fn subnet(address: &str) -> String {
    let head = address
        .rsplit_once('.')
        .map(|(head, _)| head)
        .unwrap_or(address);
    format!("{head}.0/24")
}

/// Adds or removes the one firewall rule this feature owns. It is scoped to the
/// private /24 and the dedicated port, never to `Anywhere`, and the comment makes
/// it obvious which rule belongs to the NAS switch.
fn set_firewall(enabled: bool, address: &str) -> Result<(), String> {
    let subnet = subnet(address);
    let port = LAN_PORT.to_string();
    let mut args: Vec<&str> = vec!["-n", "ufw"];
    if enabled {
        args.extend([
            "allow",
            "from",
            &subnet,
            "to",
            "any",
            "port",
            &port,
            "proto",
            "tcp",
            "comment",
            "Turtle Shell NAS over LAN",
        ]);
    } else {
        args.extend([
            "delete", "allow", "from", &subnet, "to", "any", "port", &port, "proto", "tcp",
        ]);
    }
    crate::telemetry::command("sudo", &args, 10)
        .ok_or_else(|| "The firewall could not be updated from this account".to_string())
        .map(|_| ())
}

/// Whether the firewall currently lets the LAN port in. The NAS page and the
/// Permissions page both read it, so "switch on" and "port open" cannot disagree.
pub(crate) fn firewall_open() -> bool {
    crate::telemetry::command("sudo", &["-n", "ufw", "status", "verbose"], 4)
        .or_else(|| crate::telemetry::command("ufw", &["status", "verbose"], 4))
        .map(|text| {
            text.lines()
                .any(|line| line.contains(&format!("{LAN_PORT}/tcp")) && line.contains("ALLOW"))
        })
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_private_addresses_are_published() {
        assert!(is_private("192.168.1.8"));
        assert!(is_private("10.8.0.1"));
        assert!(is_private("172.16.4.2"));
        assert!(!is_private("1.1.1.1"));
        assert!(!is_private("not-an-address"));
    }

    #[test]
    fn the_firewall_rule_is_scoped_to_the_lan_subnet() {
        assert_eq!(subnet("192.168.1.8"), "192.168.1.0/24");
        assert_eq!(subnet("10.8.0.1"), "10.8.0.0/24");
        assert_eq!(subnet("weird"), "weird.0/24");
    }

    #[test]
    fn the_status_payload_always_carries_every_field() {
        let value = status();
        for key in [
            "available",
            "enabled",
            "running",
            "port",
            "url",
            "reason",
            "firewall_open",
        ] {
            assert!(value.get(key).is_some(), "missing {key}");
        }
        assert_eq!(value["port"], LAN_PORT);
        assert_eq!(value["running"], false);
    }

    /// Turning sharing off must actually release the port, not just mark a
    /// flag: an owner who stops sharing expects the socket to be gone.
    #[test]
    fn stopping_sharing_releases_the_port() {
        RUNNING.store(false, Ordering::SeqCst);
        ensure_started("127.0.0.1".to_owned());
        let bound = (0..40).any(|_| {
            std::thread::sleep(Duration::from_millis(25));
            TcpStream::connect(("127.0.0.1", LAN_PORT)).is_ok()
        });
        assert!(
            bound,
            "the listener should accept connections while sharing"
        );
        stop();
        let released = (0..80).any(|_| {
            std::thread::sleep(Duration::from_millis(25));
            TcpStream::connect(("127.0.0.1", LAN_PORT)).is_err()
        });
        assert!(released, "stopping sharing should close the listening port");
    }

    #[test]
    fn the_preference_file_round_trips() {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/tmp-lan");
        let _ = fs::create_dir_all(&dir);
        let file = dir.join("lan.json");
        fs::write(&file, br#"{"enabled":true,"address":"192.168.1.8"}"#).unwrap();
        // `state_file()` reads the live layout, so this asserts the parse only.
        let value: Value = serde_json::from_str(&read(&file)).unwrap();
        assert_eq!(value["enabled"], true);
        assert_eq!(value["address"], "192.168.1.8");
        assert_eq!(
            serde_json::from_str::<Value>(&read(&dir.join("absent.json"))).unwrap_or(Value::Null),
            Value::Null
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
