#!/usr/bin/env python3
"""Restart the Playground relays when the WireGuard interface is recreated.

The `h07p-server helper` relays bind `10.8.0.1` with ``SO_BINDTODEVICE wg0``.
The kernel pins that option to the interface *index*, not its name. wg-easy
recreates `wg0` whenever the container restarts (and the podman/unit ordering can
do the same during a boot with an unusual NIC order), so the interface comes back
with a new index while the relays stay bound to the dead one: they still own
`10.8.0.1:8765` but no packet from the tunnel reaches them, and nothing logs an
error. That is a silent "VPN is up but Playground is unreachable" failure which
the owner would only notice by hand — this guard notices instead.

Observed on 2026-11-23 after ``systemctl restart huou07-wg-easy.service``:
`ss` reported ``10.8.0.1%if10:8765`` (index 10 no longer existed; `wg0` was 11)
and ``curl http://10.8.0.1:8765/api/health`` failed with "connection refused"
from the host itself. Restarting ``huou07-playground-helper.service`` rebound the
relays to ``10.8.0.1%wg0`` and health returned ``{"ok":true}`` within a second.

The guard only acts when it is told to: it is read-only unless ``--apply`` is in
force, and it never restarts more often than ``RESTART_COOLDOWN`` seconds.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request

# The dashboard itself speaks plain HTTP on loopback; only the tunnel side is
# TLS. Caddy terminates it on 10.8.0.1:8765 with a local-CA certificate, so the
# owner password and the session cookie never cross WireGuard in the clear.
LOOPBACK_HEALTH = "http://127.0.0.1:8765/api/health"
VPN_HEALTH = "https://10.8.0.1:8765/api/health"

DASHBOARD_UNIT = "huou07-playground.service"
HELPER_UNIT = "huou07-playground-helper.service"

FAILURES_BEFORE_RESTART = 3
RESTART_COOLDOWN = 300
DEFAULT_INTERVAL = 20
PROBE_TIMEOUT = 4.0


def probe(url: str, timeout: float = PROBE_TIMEOUT) -> bool:
    """Return True when ``url`` answers 200 with a JSON body claiming ok.

    The VPN probe is HTTPS against Caddy's local CA, which is installed in the
    host trust store, so certificate verification stays on: an expired or
    swapped certificate must count as unreachable, not as healthy.
    """

    try:
        with urllib.request.urlopen(url, timeout=timeout) as response:
            if response.status != 200:
                return False
            payload = json.loads(response.read().decode("utf-8", "replace"))
    except (urllib.error.URLError, OSError, ValueError):
        return False
    return payload.get("ok") is True


def stale_binding(ss_output: str, port: int = 8765) -> bool:
    """Detect a relay bound to a numeric interface index instead of ``wg0``.

    ``ss`` prints ``10.8.0.1%wg0:8765`` for a healthy binding. When the index the
    socket is pinned to no longer names an interface, it degrades to the raw
    number (``10.8.0.1%if10:8765``) — that token is the tell.
    """

    for line in ss_output.splitlines():
        if f":{port}" not in line or "10.8.0.1" not in line:
            continue
        token = line.split("10.8.0.1", 1)[1].lstrip("%")
        token = token.split(":", 1)[0]
        if token.startswith("if") and token[2:].isdigit():
            return True
    return False


def read_bindings(port: int = 8765) -> str:
    """Best-effort `ss` listing; an unreadable listing is not evidence."""

    try:
        result = subprocess.run(
            ["ss", "-lntpH"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    lines = [line for line in result.stdout.splitlines() if f":{port}" in line]
    return "\n".join(lines)


def restart_unit(unit: str):
    """Restart a unit of the caller's own systemd user manager."""

    def restart() -> bool:
        try:
            result = subprocess.run(
                ["systemctl", "--user", "restart", unit],
                capture_output=True,
                text=True,
                timeout=90,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            return False
        return result.returncode == 0

    return restart


class Guard:
    """Watch the Playground relays and restart the unit that owns them."""

    def __init__(
        self,
        check,
        restart,
        apply: bool = False,
        log=print,
        clock=time.monotonic,
        failures_before_restart: int = FAILURES_BEFORE_RESTART,
        cooldown: int = RESTART_COOLDOWN,
    ):
        self.check = check
        self.restart = restart
        self.apply = apply
        self.log = log
        self.clock = clock
        self.failures_before_restart = failures_before_restart
        self.cooldown = cooldown
        self.failures = 0
        self.last_restart = None

    def tick(self) -> str:
        problem = self.check()
        if problem is None:
            if self.failures:
                self.log("recovered")
            self.failures = 0
            return "healthy"

        self.failures += 1
        self.log(f"{problem} consecutive={self.failures}")
        if self.failures < self.failures_before_restart:
            return "degraded"

        if self.last_restart is not None:
            if self.clock() - self.last_restart < self.cooldown:
                return "cooldown"
        if not self.apply:
            return "would-restart"

        # The failure counter is deliberately NOT reset here: it is cleared only
        # by a healthy check. Otherwise a restart that does not fix the relay
        # would need another full streak of failures to be retried, and the
        # cooldown could never engage.
        self.last_restart = self.clock()
        if not self.restart():
            self.log("restart failed")
            return "restart-failed"
        self.log("restarted")
        return "restarted"


def run(args) -> int:
    def check():
        if not probe(LOOPBACK_HEALTH):
            return "dashboard-unreachable"
        if not probe(VPN_HEALTH):
            return "vpn-relay-unreachable"
        if stale_binding(read_bindings()):
            return "vpn-relay-stale-binding"
        return None

    # The loopback dashboard and the VPN relay are separate units: restarting
    # only the dead one keeps a healthy sibling (and its open sessions) alive.
    def restart() -> bool:
        ok = True
        if not probe(LOOPBACK_HEALTH):
            ok = restart_unit(DASHBOARD_UNIT)() and ok
            time.sleep(3)
        if not probe(VPN_HEALTH):
            ok = restart_unit(HELPER_UNIT)() and ok
            time.sleep(3)
        if not probe(LOOPBACK_HEALTH) or not probe(VPN_HEALTH):
            return False
        return ok

    guard = Guard(check, restart, apply=args.apply, log=lambda m: print(m, flush=True))

    if args.once:
        print(f"decision={guard.tick()}", flush=True)
        return 0

    print(f"watching {VPN_HEALTH} interval={args.interval}s apply={args.apply}", flush=True)
    while True:
        guard.tick()
        time.sleep(args.interval)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--apply", action="store_true", help="actually restart units")
    parser.add_argument("--once", action="store_true", help="single check, then exit")
    parser.add_argument("--interval", type=int, default=DEFAULT_INTERVAL)
    args = parser.parse_args(argv)
    if args.interval < 5:
        parser.error("--interval must be at least 5 seconds")
    return run(args)


if __name__ == "__main__":
    sys.exit(main())
