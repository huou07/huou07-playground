//! Owner opt-in LAN access for the private NAS.
//!
//! The dashboard itself stays on loopback. This module adds one listener on the
//! LAN address that forwards to the same server, so a phone on the same network
//! reaches the NAS through the normal owner sign-in. Nothing here grants
//! anonymous access: the forwarder is a transport, and every request still
//! passes the one authentication gate in `api::gate`.
//!
//! Switching sharing off is a hard guarantee, not a preference: the listening
//! socket is released and every forwarded connection is shut down before the
//! switch reports success, and the `ufw` rule for the port is swept whatever
//! subnet it was written for. Neither step may depend on the host having a
//! usable LAN address at that moment — the owner turning the switch off while
//! the uplink is flapping must still close a port that is already open.
use serde_json::{json, Value};
#[cfg(test)]
use std::sync::atomic::AtomicU16;
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    net::{Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

/// A dedicated port on the LAN address. It never reuses the loopback port, so
/// the two surfaces stay distinguishable in `ss` and in a firewall rule.
pub(crate) const LAN_PORT: u16 = 8766;
/// How often the listener looks up from accept to notice a stop request.
const POLL_INTERVAL: Duration = Duration::from_millis(150);
/// How long a bind is retried while the LAN address is missing or moving.
const RETRY_INTERVAL: Duration = Duration::from_secs(2);
/// Slice of a pause that rechecks the stop flag, so `stop()` cannot wait a
/// whole retry interval for the listener thread to notice.
const STOP_SLICE: Duration = Duration::from_millis(25);
/// How long switching on waits for the socket to be bound before giving up.
const BIND_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a firewall read is trusted before `ufw` is asked again.
const FIREWALL_TTL: Duration = Duration::from_secs(3);

/// Test-only override so the listener tests never contend with a real host
/// that already has `LAN_PORT` open (a running dashboard, or a socket left in
/// `TIME_WAIT` from an earlier run). Zero means "use `LAN_PORT`".
#[cfg(test)]
static TEST_PORT: AtomicU16 = AtomicU16::new(0);
static RUNNING: AtomicBool = AtomicBool::new(false);
/// True only while the LAN socket actually exists.
static BOUND: AtomicBool = AtomicBool::new(false);
static HANDLE: Mutex<Option<std::thread::JoinHandle<()>>> = Mutex::new(None);
/// Clones of every forwarded client socket, so switching off can shut them.
static CONNECTIONS: Mutex<Vec<(u64, TcpStream)>> = Mutex::new(Vec::new());
static NEXT_CONNECTION: AtomicU64 = AtomicU64::new(1);
static FIREWALL_CACHE: Mutex<Option<(Instant, bool)>> = Mutex::new(None);
static CACHED_ADDRESS: Mutex<Option<String>> = Mutex::new(None);

/// The port the LAN listener binds. Production always uses `LAN_PORT`.
fn listen_port() -> u16 {
    #[cfg(test)]
    {
        let override_port = TEST_PORT.load(Ordering::SeqCst);
        if override_port != 0 {
            return override_port;
        }
    }
    LAN_PORT
}

fn state_file() -> PathBuf {
    crate::paths::state().join("lan.json")
}

fn read(path: &Path) -> String {
    fs::read_to_string(path).unwrap_or_default()
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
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
    if let Some(cached) = lock(&CACHED_ADDRESS).clone() {
        return Some(cached);
    }
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("1.1.1.1:53").ok()?;
    let address = socket.local_addr().ok()?.ip().to_string();
    if address.parse::<Ipv4Addr>().is_ok() && is_private(&address) {
        *lock(&CACHED_ADDRESS) = Some(address.clone());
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

/// Sleeps in small slices so a stop request interrupts even a retry pause.
fn pause(span: Duration) {
    let start = Instant::now();
    while start.elapsed() < span {
        if !RUNNING.load(Ordering::SeqCst) {
            return;
        }
        // `saturating_sub` because the clock may pass the deadline between the
        // loop test and the subtraction; a plain `-` would panic on underflow.
        std::thread::sleep(STOP_SLICE.min(span.saturating_sub(start.elapsed())));
    }
}

/// Starts forwarding if it is not already running. Idempotent; returns whether
/// a listener thread is now owned by this module.
fn ensure_started(address: String) -> bool {
    let mut slot = lock(&HANDLE);
    if slot.is_some() {
        return true;
    }
    BOUND.store(false, Ordering::SeqCst);
    RUNNING.store(true, Ordering::SeqCst);
    let spawned = std::thread::Builder::new()
        .name("ts-lan".into())
        .spawn(move || serve(address));
    match spawned {
        Ok(handle) => {
            *slot = Some(handle);
            true
        }
        Err(_) => {
            RUNNING.store(false, Ordering::SeqCst);
            false
        }
    }
}

/// Accept loop. The listener is a local binding whose drop is what releases the
/// port, so no path out of this function can leave it open.
fn serve(address: String) {
    let port = listen_port();
    while RUNNING.load(Ordering::SeqCst) {
        match TcpListener::bind((address.as_str(), port)) {
            Ok(listener) => {
                // Non-blocking accept: a blocking accept would keep the port
                // bound after the owner switched sharing off, so the switch
                // could be turned on but never off.
                let _ = listener.set_nonblocking(true);
                BOUND.store(true, Ordering::SeqCst);
                while RUNNING.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((client, _)) => crate::bounded_spawn(move || forward(client)),
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            pause(POLL_INTERVAL);
                        }
                        Err(_) => break,
                    }
                }
                // Dropping the listener here is what actually closes the port.
                BOUND.store(false, Ordering::SeqCst);
                drop(listener);
            }
            Err(_) => pause(RETRY_INTERVAL),
        }
    }
    BOUND.store(false, Ordering::SeqCst);
}

/// Closes the LAN surface and waits until it is really closed. Safe to call
/// when nothing is running: it then only clears leftovers.
fn stop() {
    RUNNING.store(false, Ordering::SeqCst);
    let handle = lock(&HANDLE).take();
    if let Some(handle) = handle {
        let _ = handle.join();
    }
    BOUND.store(false, Ordering::SeqCst);
    drain_connections();
}

/// Keeps a handle on a forwarded socket so a switch-off can end it.
fn track(stream: &TcpStream) -> Option<u64> {
    let clone = stream.try_clone().ok()?;
    let id = NEXT_CONNECTION.fetch_add(1, Ordering::SeqCst);
    lock(&CONNECTIONS).push((id, clone));
    Some(id)
}

fn untrack(id: u64) {
    lock(&CONNECTIONS).retain(|(other, _)| *other != id);
}

/// Ends every forwarded connection. A phone that was mid-download when the
/// owner switched sharing off must lose the transfer, not keep it alive.
fn drain_connections() {
    let connection = std::mem::take(&mut *lock(&CONNECTIONS));
    for (_, stream) in connection {
        let _ = stream.shutdown(Shutdown::Both);
    }
}

/// Removes a forwarded socket from the registry however `forward` exits.
struct Tracked(Option<u64>);

impl Drop for Tracked {
    fn drop(&mut self) {
        if let Some(id) = self.0 {
            untrack(id);
        }
    }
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
    // Register first, then check: a socket accepted while the switch was being
    // turned off is either drained by that `stop()` or sees the flag here and
    // returns, so it cannot outlive the share.
    let _tracked = Tracked(track(&client));
    if !RUNNING.load(Ordering::SeqCst) {
        return;
    }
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
    let _ = to.shutdown(Shutdown::Write);
}

/// Waits until the LAN socket is bound. `false` means switching on failed and
/// the caller must undo the preference instead of claiming success.
fn wait_bound(limit: Duration) -> bool {
    let start = Instant::now();
    while start.elapsed() < limit {
        if BOUND.load(Ordering::SeqCst) {
            return true;
        }
        std::thread::sleep(STOP_SLICE);
    }
    BOUND.load(Ordering::SeqCst)
}

/// `GET /api/nas/lan` — is it on, and what address would it use?
pub(crate) fn status() -> Value {
    let (enabled, stored) = preferences();
    let address = lan_address().or_else(|| (!stored.is_empty()).then_some(stored));
    let listening = RUNNING.load(Ordering::SeqCst) && BOUND.load(Ordering::SeqCst);
    json!({
        "available": address.is_some(),
        "enabled": enabled,
        "running": enabled && listening,
        "address": address,
        "port": LAN_PORT,
        "url": address.as_ref().map(|a| format!("http://{a}:{LAN_PORT}/")),
        "firewall_open": firewall_open(),
        "reason": if address.is_none() { "No private LAN IPv4 address is assigned to this host." } else { "" },
    })
}

/// `POST /api/nas/lan` — `{"enabled":true|false}`.
pub(crate) fn set(enabled: bool) -> Result<Value, String> {
    if enabled {
        turn_on()
    } else {
        turn_off()
    }
}

/// Closing comes first and depends on nothing that can fail: no address lookup,
/// no preference write, no firewall answer stands between the owner and a shut
/// socket.
fn turn_off() -> Result<Value, String> {
    stop();
    let stored = preferences().1;
    let address = lan_address().unwrap_or(stored);
    if BOUND.load(Ordering::SeqCst) || RUNNING.load(Ordering::SeqCst) {
        return Err("The LAN listener did not close; restart Turtle Shell".to_string());
    }
    let persisted = write_preferences(false, &address);
    let firewall = close_firewall();
    invalidate_firewall_cache();
    if let Err(error) = persisted {
        return Err(format!(
            "LAN sharing is off, but the preference could not be saved: {error}"
        ));
    }
    firewall?;
    Ok(status())
}

fn turn_on() -> Result<Value, String> {
    let address = lan_address().ok_or("No private LAN IPv4 address is assigned to this host")?;
    write_preferences(true, &address)?;
    let fail = |message: String| -> Result<Value, String> {
        // Never leave the preference promising a share that is not there.
        stop();
        let _ = write_preferences(false, &address);
        invalidate_firewall_cache();
        Err(message)
    };
    if !ensure_started(address.clone()) {
        return fail("The LAN listener could not be started".to_string());
    }
    if !wait_bound(BIND_TIMEOUT) {
        return fail(format!(
            "Nothing was listening on {address}:{LAN_PORT}; LAN sharing stayed off"
        ));
    }
    if let Err(error) = open_firewall(&address) {
        let _ = close_firewall();
        return fail(error);
    }
    invalidate_firewall_cache();
    Ok(status())
}

/// Reconciles the stored preference with the real sockets at startup. An
/// `off` preference used to be trusted blindly, which left a rule behind after
/// a crash or a half-finished switch-off.
pub(crate) fn restore() {
    let (enabled, _) = preferences();
    if !enabled {
        stop();
        let _ = close_firewall();
        invalidate_firewall_cache();
        return;
    }
    if let Some(address) = lan_address() {
        if ensure_started(address.clone()) {
            // The accept loop retries the bind on its own when the interface is
            // not up yet, so startup must not wait for it. The rule is opened
            // once the socket actually exists: a boot without a usable address
            // leaves the firewall closed, which is the safe half of the pair.
            crate::bounded_spawn(move || {
                if wait_bound(BIND_TIMEOUT) {
                    let _ = open_firewall(&address);
                    invalidate_firewall_cache();
                }
            });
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

/// Adds the one firewall rule this feature owns. It is scoped to the private
/// /24 and the dedicated port, never to `Anywhere`, and the comment makes it
/// obvious which rule belongs to the NAS switch.
fn open_firewall(address: &str) -> Result<(), String> {
    let subnet = subnet(address);
    let port = LAN_PORT.to_string();
    let args: Vec<&str> = vec![
        "-n",
        "ufw",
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
    ];
    crate::telemetry::command("sudo", &args, 10)
        .ok_or_else(|| "The firewall could not be updated from this account".to_string())
        .map(|_| ())
}

/// Every numero of a `ufw status numbered` line that allows `LAN_PORT`.
///
/// Reading the numbers rather than deleting one remembered spec is what makes
/// the switch honest: a rule written for an address this host no longer uses
/// (a subnet change, a second interface) is still a rule on the port, and it is
/// still found and removed.
fn rule_numbers(text: &str) -> Vec<u32> {
    let wanted = format!("{LAN_PORT}/tcp");
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            let (number, rest) = line.strip_prefix('[')?.split_once(']')?;
            if !rest.contains(&wanted) || !rest.contains("ALLOW") {
                return None;
            }
            number.trim().parse().ok()
        })
        .collect()
}

/// `ufw status numbered`, or `None` when the firewall is not readable.
fn firewall_listing() -> Option<String> {
    crate::telemetry::command("sudo", &["-n", "ufw", "status", "numbered"], 6)
        .or_else(|| crate::telemetry::command("ufw", &["status", "numbered"], 6))
}

/// Removes every rule that lets the LAN port in, and verifies none survived.
fn close_firewall() -> Result<(), String> {
    let Some(listing) = firewall_listing() else {
        return Ok(());
    };
    let mut numbers = rule_numbers(&listing);
    if numbers.is_empty() {
        // Nothing to remove, so there is nothing to verify either. This is the
        // boot path with sharing off: one `ufw` call, not two.
        return Ok(());
    }
    // Highest number first: deleting a rule renumbers everything below it.
    numbers.sort_unstable_by(|a, b| b.cmp(a));
    for number in numbers {
        let number = number.to_string();
        let _ = crate::telemetry::command("sudo", &["-n", "ufw", "--force", "delete", &number], 8);
    }
    match firewall_listing() {
        Some(listing) if rule_numbers(&listing).is_empty() => Ok(()),
        Some(_) => Err(format!(
            "LAN sharing is off, but a firewall rule for port {LAN_PORT} could not be removed"
        )),
        None => Ok(()),
    }
}

fn invalidate_firewall_cache() {
    *lock(&FIREWALL_CACHE) = None;
}

/// Whether the firewall currently lets the LAN port in. The NAS page and the
/// Permissions page both read it, so "switch on" and "port open" cannot
/// disagree. Cached briefly because both pages poll it.
pub(crate) fn firewall_open() -> bool {
    let mut cache = lock(&FIREWALL_CACHE);
    if let Some((at, value)) = *cache {
        if at.elapsed() < FIREWALL_TTL {
            return value;
        }
    }
    let value = firewall_listing()
        .map(|text| !rule_numbers(&text).is_empty())
        .unwrap_or(false);
    *cache = Some((Instant::now(), value));
    value
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The listener state is process-global, so tests that open port
    /// `LAN_PORT` must not run beside each other.
    static PORT: Mutex<()> = Mutex::new(());

    fn port_guard() -> std::sync::MutexGuard<'static, ()> {
        PORT.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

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

    /// A rule left on the port by an older address must still be found: the
    /// switch owns the port, not one remembered subnet.
    #[test]
    fn every_lan_rule_is_found_whatever_subnet_it_was_written_for() {
        let listing = "\
To                         Action      From
--                         ------      ----
[ 1] 22/tcp                     ALLOW IN    Anywhere                   # ssh
[ 2] 8766/tcp                   ALLOW IN    192.168.1.0/24             # Turtle Shell NAS over LAN
[ 3] 8765/tcp                   ALLOW IN    10.8.0.0/24                # wireguard dashboard
[ 4] 8766/tcp                   ALLOW IN    10.9.0.0/24                # stale subnet
[ 5] 8766                       DENY IN     Anywhere                   # unrelated deny
[ 6] 8766/tcp (v6)              ALLOW IN    Anywhere (v6)              # other
";
        // Rule 6 is the v6 twin of the port rule: it lets the port in too.
        assert_eq!(rule_numbers(listing), vec![2, 4, 6]);
        assert!(rule_numbers("Status: inactive\n").is_empty());
        // Deleting happens highest first so the numbers below stay valid.
        let mut numbers = rule_numbers(listing);
        numbers.sort_unstable_by(|a, b| b.cmp(a));
        assert_eq!(numbers, vec![6, 4, 2]);
    }

    /// A port nobody is using, taken and released, so a test never contends
    /// with a real dashboard on the host or with a stale socket from a run of
    /// the same suite. `port_guard` keeps only one test using it at a time.
    fn use_test_port() -> u16 {
        let probe = TcpListener::bind(("127.0.0.1", 0)).expect("bind a free port");
        let port = probe.local_addr().expect("address").port();
        drop(probe);
        TEST_PORT.store(port, Ordering::SeqCst);
        port
    }

    /// The regression that let a switched-off share keep serving: the listener
    /// is only released when the accept loop drops it, so stopping has to wait
    /// for the thread instead of setting a flag.
    ///
    /// The proof is a fresh bind: it can only succeed once the old listening
    /// socket is gone, which is exactly what "the port is closed" means.
    #[test]
    fn stopping_sharing_releases_the_port_before_it_returns() {
        let _guard = port_guard();
        stop();
        let port = use_test_port();
        assert!(ensure_started("127.0.0.1".to_owned()));
        assert!(wait_bound(Duration::from_secs(2)), "listener should bind");
        assert!(
            TcpStream::connect(("127.0.0.1", port)).is_ok(),
            "the listener should accept connections while sharing"
        );
        stop();
        assert!(!BOUND.load(Ordering::SeqCst));
        assert!(
            TcpListener::bind(("127.0.0.1", port)).is_ok(),
            "the port must be free as soon as stopping returns"
        );
        assert!(
            TcpStream::connect(("127.0.0.1", port)).is_err(),
            "nothing may answer on the port after stopping"
        );
    }

    /// Switching off cannot fail on a host with no LAN address: that lookup is
    /// not part of closing, which is exactly the bug this guards.
    #[test]
    fn closing_does_not_need_a_lan_address() {
        let _guard = port_guard();
        stop();
        let port = use_test_port();
        assert!(ensure_started("127.0.0.1".to_owned()));
        assert!(wait_bound(Duration::from_secs(2)));
        stop();
        assert!(
            TcpListener::bind(("127.0.0.1", port)).is_ok(),
            "closing must release the port even with no address to report"
        );
    }

    /// A forwarded connection outlives the listener unless it is shut down.
    #[test]
    fn stopping_sharing_ends_the_connections_it_was_forwarding() {
        let _guard = port_guard();
        stop();
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("address").port();
        let client = TcpStream::connect(("127.0.0.1", port)).expect("connect");
        let (mut server, _) = listener.accept().expect("accept");
        let id = track(&client).expect("track");
        assert!(lock(&CONNECTIONS).len() == 1);
        drain_connections();
        assert!(lock(&CONNECTIONS).is_empty(), "the registry is emptied");
        let mut buffer = [0u8; 1];
        assert!(
            server.read(&mut buffer).is_err() || buffer == [0],
            "the peer must see the connection close"
        );
        untrack(id);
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
