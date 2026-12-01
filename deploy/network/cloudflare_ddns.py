#!/usr/bin/env python3
"""Keep the Cloudflare DNS-only AAAA record pointed at the current IPv6 address.

The Playground host sits behind a residential uplink that hands out a dynamic
IPv6 prefix and loses it on every power cut or PPPoE flap. WireGuard clients
dial ``vpn.<zone>`` instead of a literal address, so this record must follow
the uplink.

IPv6-only by design. The same uplink's IPv4 sits behind carrier NAT that
forwards nothing and changes its public address per flow, so an A record can
only ever point at an address no client can reach; publishing one made the
tunnel fail. The A record is deleted and never recreated unless
``DDNS_IPV6_ONLY=0`` is set explicitly.

Design constraints that shaped this tool:

* The record is never proxied. WireGuard is UDP; a Cloudflare-proxied record
  would terminate on an anycast HTTP edge and break the tunnel.
* A wrong address is worse than a stale one, so candidates must agree before
  anything is published (quorum of two independent echo services).
* A *stale* address is still better than none: when the prefix disappears for
  a minute, the last published AAAA is kept so the tunnel comes back on its
  own instead of 404-ing until the carrier returns.
* Writing DNS is the only privileged operation. Everything is idempotent and
  a failed run leaves the previous record untouched.

Only ``--apply`` mutates DNS. The default is a read-only report.
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import os
from pathlib import Path
import sys
import time
import urllib.error
import urllib.request

API = "https://api.cloudflare.com/client/v4"
DEFAULT_RECORD = os.environ.get("DDNS_RECORD", "vpn.example.com")
DEFAULT_TTL = 60
DEFAULT_TOKEN_FILE = Path("/etc/huou07-playground/cloudflare-ddns.token")
DEFAULT_STATE_FILE = Path("/var/lib/huou07-ddns/state.json")
DEFAULT_TIMEOUT = 12
# A single timed-out request used to fail the whole run, and at a 60 s cadence
# a transient Cloudflare hiccup then skipped a minute of publishing. Retry the
# transport-level failures (status 0) and the 5xx responses a few times first.
API_ATTEMPTS = 3
API_BACKOFF = 2.0

# IPv4 on this uplink sits behind a carrier NAT that neither forwards inbound
# traffic nor hands the same public address to two flows, so an A record can
# only ever point at an address no client can reach. When the tunnel runs over
# IPv6 the A record is worse than useless: a client that resolves both families
# may pick IPv4 first, hang, and never fall back. Set ``DDNS_IPV6_ONLY=1`` to
# stop publishing it. Clients on IPv4-only networks could not connect either
# way — there is no inbound IPv4 path to lose.
#
# IPv6-only is the default: the tunnel endpoint is an AAAA record and the A
# record is gone from the zone entirely. Set ``DDNS_IPV6_ONLY=0`` only if this
# uplink ever regains a stable, inbound-reachable IPv4 address.
_IPV6_ONLY_RAW = os.environ.get("DDNS_IPV6_ONLY", "").strip().lower()
IPV6_ONLY = _IPV6_ONLY_RAW not in ("0", "false", "no", "off")

# Independent echo services. A single provider agreeing with itself is not
# evidence; two distinct providers returning the same address is.
#
# Every URL is pinned to one address family, because a dual-stack host now
# answers a generic echo endpoint over IPv6: ``ifconfig.me`` and
# ``cloudflare.com/cdn-cgi/trace`` started returning the NAT64 address the
# moment this host got IPv6, which broke the IPv4 quorum outright. ``ipify``
# is IPv4-only by contract, the ``ipv4.*`` hosts publish only A records, and
# the two literals cannot be resolved to the other family at all.
IP_ECHO_URLS = (
    "https://api.ipify.org",
    "https://ipv4.icanhazip.com",
    "https://ipv4.wtfismyip.com/text",
    "https://1.1.1.1/cdn-cgi/trace",
)
IPV6_ECHO_URLS = (
    "https://ipv6.icanhazip.com",
    "https://v6.ident.me",
    "https://ipv6.wtfismyip.com/text",
    "https://[2606:4700:4700::1111]/cdn-cgi/trace",
)


class DdnsError(RuntimeError):
    """A condition that must stop the run without publishing a record."""


def parse_echo(text, version: int | None = None) -> str | None:
    """Extract one address from an echo service response.

    Services answer differently: plain text (``api.ipify.org``), a trace block
    with an ``ip=`` line (``cdn-cgi/trace``) or JSON. All three shapes must
    yield the address, because quorum needs every source to count.

    ``version`` pins the address family. A dual-stack host reaches a generic
    echo endpoint over IPv6, so without the pin an IPv4 probe silently records
    an IPv6 address and every source appears to disagree.
    """
    if isinstance(text, dict):
        for key in ("ip", "address", "origin", "query"):
            value = text.get(key)
            if isinstance(value, str):
                found = parse_echo(value, version)
                if found is not None:
                    return found
        return None
    for line in str(text).splitlines():
        line = line.strip()
        if line.startswith("ip="):
            line = line[3:].strip()
        try:
            address = ipaddress.ip_address(line)
        except ValueError:
            continue
        if version is not None and address.version != version:
            continue
        if address.is_global:
            return str(address)
    return None


def pick_address(candidates: list[str], version: int | None = None) -> str:
    """Return the address reported by at least two independent sources."""
    counts: dict[str, int] = {}
    for value in candidates:
        try:
            parsed = ipaddress.ip_address(value)
        except ValueError:
            continue
        if version is not None and parsed.version != version:
            continue
        address = str(parsed)
        counts[address] = counts.get(address, 0) + 1
    agreed = [address for address, count in counts.items() if count >= 2]
    if len(agreed) == 1:
        return agreed[0]
    if not agreed:
        raise DdnsError(
            "no WAN address reached quorum; refusing to publish "
            f"(saw {counts or 'nothing'})"
        )
    raise DdnsError(f"sources disagree on the WAN address: {counts}")


def needs_update(current: str | None, desired: str) -> bool:
    """True when the published address differs from the observed one."""
    if not current:
        return True
    try:
        return ipaddress.ip_address(current) != ipaddress.ip_address(desired)
    except ValueError:
        return True


def http_json(request: urllib.request.Request, timeout: int = DEFAULT_TIMEOUT):
    """Return (status, parsed body). Never raises for HTTP error status."""
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, json.loads(response.read() or b"{}")
    except urllib.error.HTTPError as error:
        body = error.read()
        try:
            return error.code, json.loads(body or b"{}")
        except json.JSONDecodeError:
            return error.code, {"raw": body.decode("utf-8", "replace")}
    except (urllib.error.URLError, OSError) as error:
        # No route, no DNS, refused connection: report it as a transport failure
        # rather than dying with a traceback. The caller decides what that means;
        # a failed run must leave the published record alone.
        return 0, {"error": f"{type(error).__name__}: {error}"}


def decode_body(raw: bytes):
    """Echo services answer plain text, trace blocks or JSON; accept all three."""
    text = raw.decode("utf-8", "replace").strip()
    if text.startswith("{") or text.startswith("["):
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            pass
    return text


def fetch_text(url: str, timeout: int = DEFAULT_TIMEOUT):
    """Fetch an echo service; the body is JSON when it parses, else text."""
    request = urllib.request.Request(url, headers={"User-Agent": "huou07-ddns/1"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, decode_body(response.read())
    except urllib.error.HTTPError as error:
        return error.code, decode_body(error.read())


def observe_wan(fetcher, urls, version: int) -> tuple[str | None, list[str], dict]:
    """Ask every echo service for one family and require quorum on the answer.

    Returns ``(None, problems)`` when *no* source saw an address of that
    family: a missing IPv6 uplink is a normal state, not a failure, and the
    caller must be able to tell it apart from sources that disagree.
    """
    seen: list[str] = []
    problems: list[str] = []
    for url in urls:
        try:
            status, body = fetcher(url)
            if status != 200:
                problems.append(f"{url}: HTTP {status}")
                continue
            address = parse_echo(body, version)
            if address is None:
                problems.append(f"{url}: no IPv{version} in response")
                continue
            seen.append(address)
        except Exception as error:  # network flake must not abort the other probes
            problems.append(f"{url}: {type(error).__name__}: {error}")
    counts: dict[str, int] = {}
    for value in seen:
        try:
            parsed = ipaddress.ip_address(value)
        except ValueError:
            continue
        if parsed.version != version:
            continue
        counts[str(parsed)] = counts.get(str(parsed), 0) + 1
    if not counts:
        return None, problems, counts
    try:
        return pick_address(seen, version), problems, counts
    except DdnsError as error:
        raise DdnsError(f"{error}; per-source: {problems}") from None


class Cloudflare:
    """Minimal DNS record client scoped to one zone."""

    def __init__(self, token: str, zone: str, fetcher=None):
        self.token = token
        self.zone = zone
        self.fetcher = fetcher or http_json

    def _request(self, path: str, method: str = "GET", payload: dict | None = None):
        body = json.dumps(payload).encode() if payload is not None else None
        request = urllib.request.Request(
            f"{API}/zones/{self.zone}{path}",
            data=body,
            method=method,
            headers={
                "Authorization": f"Bearer {self.token}",
                "Content-Type": "application/json",
            },
        )
        status, parsed = request_with_retries(request, self.fetcher)
        if status >= 400 or not isinstance(parsed, dict) or not parsed.get("success"):
            errors = (parsed or {}).get("errors") if isinstance(parsed, dict) else None
            raise DdnsError(f"Cloudflare {method} {path} failed: HTTP {status} {errors}")
        return parsed.get("result")

    def get_record(self, name: str, rtype: str) -> dict | None:
        records = self._request(f"/dns_records?type={rtype}&name={name}") or []
        for record in records:
            if record.get("name") == name and record.get("type") == rtype:
                return record
        return None

    def create_record(self, name: str, rtype: str, address: str, ttl: int) -> dict:
        return self._request(
            "/dns_records",
            "POST",
            {
                "type": rtype,
                "name": name,
                "content": address,
                "ttl": ttl,
                "proxied": False,
                "comment": "huou07 WireGuard DDNS (managed)",
            },
        )

    def patch_record(self, record_id: str, address: str, ttl: int) -> dict:
        return self._request(
            f"/dns_records/{record_id}",
            "PATCH",
            {"content": address, "ttl": ttl, "proxied": False},
        )


def read_token(path: Path) -> str:
    try:
        token = path.read_text().strip()
    except OSError as error:
        raise DdnsError(f"cannot read API token at {path}: {error}") from None
    if len(token) < 20:
        raise DdnsError(f"API token at {path} looks truncated")
    return token


def request_with_retries(request, fetcher=None, attempts: int | None = None, backoff: float | None = None):
    """Run one request, retrying transport failures and 5xx answers.

    ``status == 0`` is how ``http_json`` reports "no answer at all" (DNS, route,
    timeout, refused), which is exactly the class of failure a retry fixes. 4xx
    is a decision by Cloudflare and is returned immediately. The knobs default to
    the module constants at call time so tests (and an operator in a hurry) can
    turn the wait off.
    """
    call = fetcher or http_json
    attempts = API_ATTEMPTS if attempts is None else attempts
    backoff = API_BACKOFF if backoff is None else backoff
    status, parsed = 0, {}
    for attempt in range(1, attempts + 1):
        status, parsed = call(request)
        if status != 0 and status < 500:
            return status, parsed
        if attempt < attempts:
            time.sleep(backoff * attempt)
    return status, parsed


def read_zone(token: str, record: str | None = None, fetcher=None) -> str:
    """Zone id is derived from the record name, not configured twice."""
    name = record or DEFAULT_RECORD
    if name.count(".") < 1:
        raise DdnsError(f"record name {name!r} is not a fully qualified name")
    request = urllib.request.Request(
        f"{API}/zones?name={name.split('.', 1)[1]}",
        headers={"Authorization": f"Bearer {token}"},
    )
    status, parsed = request_with_retries(request, fetcher)
    if status != 200 or not parsed.get("result"):
        detail = parsed.get("error") if isinstance(parsed, dict) else None
        raise DdnsError(
            f"cannot resolve zone id: HTTP {status}" + (f" ({detail})" if detail else "")
        )
    return parsed["result"][0]["id"]


def write_state(path: Path, address: str, record: str, address6: str | None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(
        json.dumps(
            {
                "address": address,
                "address6": address6,
                "record": record,
                "updated_at": int(time.time()),
            },
            sort_keys=True,
        )
        + "\n"
    )
    os.chmod(temporary, 0o644)
    temporary.replace(path)


def read_state(path: Path) -> dict:
    """Previous state, or an empty dict when unreadable. Never raises."""
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return {}


def sync_record(client: Cloudflare, args, rtype: str, address: str) -> bool:
    """Publish one address for one record type. True when DNS had to change."""
    record = client.get_record(args.record, rtype)
    current = record.get("content") if record else None

    print(f"{rtype} observed={address} published={current or 'absent'}")
    if not needs_update(current, address):
        if record and (record.get("proxied") or record.get("ttl") != args.ttl):
            if args.apply:
                client.patch_record(record["id"], address, args.ttl)
                print(f"{rtype} corrected: proxied=false ttl={args.ttl}")
            else:
                print(f"{rtype} would correct: proxied=false ttl={args.ttl}")
        return False

    if not args.apply:
        print(f"{rtype} would {'update' if record else 'create'}")
        return False

    if record:
        client.patch_record(record["id"], address, args.ttl)
    else:
        client.create_record(args.record, rtype, address, args.ttl)

    # Read back instead of trusting the write response.
    confirmed = client.get_record(args.record, rtype)
    if not confirmed or confirmed.get("content") != address:
        raise DdnsError(f"{rtype} record did not read back with the new address")
    if confirmed.get("proxied"):
        raise DdnsError(f"{rtype} record is proxied; WireGuard needs DNS-only")
    print(f"{rtype} published ttl={args.ttl} proxied=false")
    return True


def run(args) -> int:
    token = read_token(args.token_file)
    zone = args.zone or read_zone(token, args.record)
    client = Cloudflare(token, zone)

    changed = False

    if IPV6_ONLY:
        # Refuse to leave a reachable-looking A record behind: publishing the
        # carrier-NAT address is exactly what made the tunnel fail in the first
        # place.
        stale = client.get_record(args.record, "A")
        if stale:
            print(f"A observed=disabled note=DDNS_IPV6_ONLY published={stale['content']}")
            if args.apply:
                client._request(f"/dns_records/{stale['id']}", "DELETE")
                print("A deleted note=no inbound IPv4 path on this uplink")
            else:
                print("A would delete")

    # IPv4 first, but never fatally. This uplink is behind a carrier NAT that
    # hands out a *different* public address per flow, so the echo services
    # legitimately disagree (a 2-2 tie is observed every few seconds). A tie
    # leaves the A record stale — "a wrong address is worse than a stale one" —
    # but it must never stop the AAAA record below, which is the one the tunnel
    # actually uses.
    address4 = None
    if not IPV6_ONLY:
        try:
            address4, problems4, counts4 = observe_wan(fetch_text, IP_ECHO_URLS, 4)
        except DdnsError as error:
            print(f"A observed=tie note={error}")
        else:
            if address4 is None:
                print(f"A observed=absent note=no IPv4 egress; per-source: {problems4}")
            else:
                if len(counts4) > 1:
                    print(f"A note=egress-pool-varies sources={counts4}")
                print(f"wan={address4} record={args.record}")
                changed = sync_record(client, args, "A", address4)

    address6 = None
    if not args.no_aaaa:
        address6, problems6, _ = observe_wan(fetch_text, IPV6_ECHO_URLS, 6)
        if address6 is None:
            # A PPPoE flap drops the global prefix for a minute or two. Deleting
            # or blanking the AAAA would take the tunnel down for that whole
            # window, so keep the last published address and retry next minute.
            previous = read_state(args.state_file).get("address6")
            if previous:
                print(
                    f"AAAA observed=absent note=keeping {previous} "
                    f"until IPv6 returns; per-source: {problems6}"
                )
                print("result=unchanged")
                return 0
            raise DdnsError(
                "no IPv6 address observed and nothing published yet; "
                f"per-source: {problems6}"
            )
        changed = sync_record(client, args, "AAAA", address6) or changed
        if args.apply:
            write_state(args.state_file, address4, args.record, address6)
        print("result=updated" if changed else "result=unchanged")
        return 0

    if address6 is None and (IPV6_ONLY or address4 is None):
        raise DdnsError("no WAN address could be published")

    write_state(args.state_file, address4, args.record, address6)
    print("result=updated" if changed else "result=unchanged")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--record", default=DEFAULT_RECORD)
    parser.add_argument("--ttl", type=int, default=DEFAULT_TTL)
    parser.add_argument("--zone", default=None, help="zone id; discovered when omitted")
    parser.add_argument("--token-file", type=Path, default=DEFAULT_TOKEN_FILE)
    parser.add_argument("--state-file", type=Path, default=DEFAULT_STATE_FILE)
    parser.add_argument(
        "--apply",
        action="store_true",
        help="publish DNS changes; without it the run only reports",
    )
    parser.add_argument(
        "--no-aaaa",
        action="store_true",
        help="publish only the A record (IPv6 uplink down)",
    )
    args = parser.parse_args(argv)
    if not 60 <= args.ttl <= 86400:
        parser.error("--ttl must be between 60 and 86400 seconds")
    try:
        return run(args)
    except DdnsError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
