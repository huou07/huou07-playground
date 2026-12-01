import importlib.util
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / 'deploy/network/cloudflare_ddns.py'
spec = importlib.util.spec_from_file_location('cloudflare_ddns', SOURCE)
ddns = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ddns)


class ParseEchoTests(unittest.TestCase):
    def test_plain_trace_and_json_answers_all_yield_the_address(self):
        self.assertEqual(ddns.parse_echo('2001:ee0:50f1::1\n'), '2001:ee0:50f1::1')
        self.assertEqual(ddns.parse_echo('fl=1\nip=2001:ee0:50f1::2\nloc=VN\n'), '2001:ee0:50f1::2')
        self.assertEqual(ddns.parse_echo({'ip': '2001:ee0:50f1::3'}), '2001:ee0:50f1::3')

    def test_family_pin_rejects_the_other_family(self):
        # A dual-stack host reaches a generic echo service over IPv6, so an
        # unpinned IPv4 probe would record a NAT64 address and every source
        # would appear to disagree.
        self.assertIsNone(ddns.parse_echo('2001:ee0:50f1::1\n', version=4))
        self.assertIsNone(ddns.parse_echo('14.191.93.202\n', version=6))
        self.assertEqual(ddns.parse_echo('14.191.93.202\n', version=4), '14.191.93.202')

    def test_private_and_link_local_addresses_are_never_trusted(self):
        for address in ('10.0.0.1', '192.168.1.8', 'fe80::1', 'not-an-address', ''):
            self.assertIsNone(ddns.parse_echo(address))


class QuorumTests(unittest.TestCase):
    def test_two_independent_sources_are_required(self):
        self.assertEqual(ddns.pick_address(['2001:ee0:50f1::1', '2001:ee0:50f1::1', '2001:ee0:50f1::2']), '2001:ee0:50f1::1')
        with self.assertRaises(ddns.DdnsError):
            ddns.pick_address(['2001:ee0:50f1::1', '2001:ee0:50f1::2'])

    def test_a_tie_and_an_empty_sample_are_both_refusals(self):
        with self.assertRaises(ddns.DdnsError):
            ddns.pick_address(['2001:ee0:50f1::1', '2001:ee0:50f1::1', '2001:ee0:50f1::2', '2001:ee0:50f1::2'])
        with self.assertRaises(ddns.DdnsError):
            ddns.pick_address([])

    def test_family_pin_applies_to_the_quorum_too(self):
        self.assertEqual(ddns.pick_address(['2001:ee0:50f1::1', '2001:ee0:50f1::1'], version=6), '2001:ee0:50f1::1')
        with self.assertRaises(ddns.DdnsError):
            ddns.pick_address(['2001:ee0:50f1::1', '2001:ee0:50f1::1'], version=4)


class ObserveWanTests(unittest.TestCase):
    def test_a_missing_family_is_reported_as_none_not_as_a_failure(self):
        def fetcher(url):
            return 200, '14.191.93.202\n'

        address, problems, counts = ddns.observe_wan(fetcher, ('https://a', 'https://b'), 6)
        self.assertIsNone(address)
        self.assertEqual(counts, {})
        self.assertEqual(len(problems), 2)

    def test_one_failing_source_does_not_stop_the_others(self):
        # Quorum still applies: one working source is not evidence, but the
        # failure of the other must be reported rather than swallowed.
        def fetcher(url):
            if url.endswith('bad'):
                raise OSError('no route')
            return 200, '2001:ee0:50f1::1\n'

        with self.assertRaises(ddns.DdnsError) as raised:
            ddns.observe_wan(fetcher, ('https://good', 'https://bad'), 6)
        self.assertIn('no route', str(raised.exception))

        def two_good(url):
            if url.endswith('bad'):
                raise OSError('no route')
            return 200, '2001:ee0:50f1::1\n'

        address, problems, _ = ddns.observe_wan(
            two_good, ('https://a', 'https://b', 'https://bad'), 6)
        self.assertEqual(address, '2001:ee0:50f1::1')
        self.assertTrue(any('no route' in problem for problem in problems))

    def test_http_errors_are_listed_per_source(self):
        def fetcher(url):
            return 503, ''

        address, problems, _ = ddns.observe_wan(fetcher, ('https://a', 'https://b'), 6)
        self.assertIsNone(address)
        self.assertEqual(problems, ['https://a: HTTP 503', 'https://b: HTTP 503'])


class NeedsUpdateTests(unittest.TestCase):
    def test_comparison_is_by_address_value_not_by_string(self):
        self.assertFalse(ddns.needs_update('2001:ee0:50f1::1', '2001:0ee0:50f1::1'))
        self.assertTrue(ddns.needs_update('2001:ee0:50f1::1', '2001:ee0:50f1::2'))
        self.assertTrue(ddns.needs_update(None, '2001:ee0:50f1::1'))
        self.assertTrue(ddns.needs_update('garbage', '2001:ee0:50f1::1'))


class CloudflareClientTests(unittest.TestCase):
    def setUp(self):
        # The retry waits are real sleeps; keep the suite fast and still cover
        # the retry counts.
        self._backoff = ddns.API_BACKOFF
        ddns.API_BACKOFF = 0

    def tearDown(self):
        ddns.API_BACKOFF = self._backoff

    def client(self, replies):
        """A client that replays canned replies and keeps the last one on retry."""
        token = 'x' * 24

        def fetcher(request):
            return replies.pop(0) if len(replies) > 1 else replies[0]

        return ddns.Cloudflare(token, 'zone-id', fetcher=fetcher)

    def test_get_record_matches_name_and_type(self):
        body = {'success': True, 'result': [
            {'id': '1', 'name': 'vpn.example.com', 'type': 'AAAA', 'content': '2001:ee0:50f1::1'},
            {'id': '2', 'name': 'other.example.com', 'type': 'AAAA', 'content': '2001:ee0:50f1::2'},
        ]}
        self.assertEqual(self.client([(200, body)]).get_record('vpn.example.com', 'AAAA')['id'], '1')

    def test_missing_record_is_none_and_api_failures_raise(self):
        self.assertIsNone(self.client([(200, {'success': True, 'result': []})]).get_record('vpn.example.com', 'AAAA'))
        with self.assertRaises(ddns.DdnsError):
            self.client([(500, {'success': False, 'errors': [{'code': 10500}]})]).get_record('vpn.example.com', 'AAAA')

    def test_transport_failure_is_retried_before_giving_up(self):
        calls = []

        def fetcher(request):
            calls.append(request.full_url)
            return (0, {'error': 'TimeoutError: read timed out'}) if len(calls) < 2 else (200, {'success': True, 'result': []})

        self.assertEqual(ddns.Cloudflare('x' * 24, 'zone-id', fetcher=fetcher).get_record('vpn.example.com', 'AAAA'), None)
        self.assertEqual(len(calls), 2)

    def test_client_error_is_not_retried(self):
        calls = []

        def fetcher(request):
            calls.append(request.full_url)
            return 400, {'success': False, 'errors': [{'code': 9003}]}

        client = ddns.Cloudflare('x' * 24, 'zone-id', fetcher=fetcher)
        with self.assertRaises(ddns.DdnsError):
            client.get_record('vpn.example.com', 'AAAA')
        self.assertEqual(len(calls), 1)

    def test_server_error_is_retried_then_reported(self):
        calls = []

        def fetcher(request):
            calls.append(request.full_url)
            return 500, {'success': False, 'errors': [{'code': 10500}]}

        client = ddns.Cloudflare('x' * 24, 'zone-id', fetcher=fetcher)
        with self.assertRaises(ddns.DdnsError):
            client.get_record('vpn.example.com', 'AAAA')
        self.assertEqual(len(calls), ddns.API_ATTEMPTS)

    def test_create_is_never_proxied(self):
        seen = {}

        def fetcher(request):
            seen['body'] = json.loads(request.data)
            return 200, {'success': True, 'result': {'id': '1'}}

        ddns.Cloudflare('x' * 24, 'zone-id', fetcher=fetcher).create_record(
            'vpn.example.com', 'AAAA', '2001:ee0:50f1::1', 60)
        self.assertIs(seen['body']['proxied'], False)
        self.assertEqual(seen['body']['type'], 'AAAA')
        self.assertEqual(seen['body']['ttl'], 60)


class StateTests(unittest.TestCase):
    def test_state_round_trips_and_an_unreadable_file_is_empty(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'state.json'
            ddns.write_state(path, None, 'vpn.example.com', '2001:ee0:50f1::1')
            self.assertEqual(ddns.read_state(path)['address6'], '2001:ee0:50f1::1')
            self.assertEqual(path.stat().st_mode & 0o777, 0o644)
            path.write_text('not json')
            self.assertEqual(ddns.read_state(path), {})
            self.assertEqual(ddns.read_state(Path(directory) / 'missing.json'), {})


class FakeCloudflare:
    """In-memory stand-in for the zone, so run() is tested without network."""

    def __init__(self, records=None):
        self.records = {record['type']: dict(record) for record in (records or [])}
        self.deleted = []
        self.patched = []

    def get_record(self, name, rtype):
        return self.records.get(rtype)

    def _request(self, path, method='GET', payload=None):
        if method == 'DELETE':
            self.deleted.append(path)
            self.records.pop(path.rsplit('/', 1)[1], None)
            return None
        return None

    def create_record(self, name, rtype, address, ttl):
        self.records[rtype] = {'id': rtype.lower(), 'name': name, 'type': rtype,
                               'content': address, 'ttl': ttl, 'proxied': False}
        return self.records[rtype]

    def patch_record(self, record_id, address, ttl):
        self.patched.append((record_id, address, ttl))
        for record in self.records.values():
            if record['id'] == record_id:
                record['content'] = address
                record['ttl'] = ttl
        return {}


class RunTests(unittest.TestCase):
    def args(self, directory, **overrides):
        base = dict(
            record='vpn.example.com', ttl=60, zone='zone-id',
            token_file=Path(directory) / 'token.txt',
            state_file=Path(directory) / 'state.json',
            apply=True, no_aaaa=False,
        )
        base.update(overrides)
        return type('Args', (), base)()

    def test_a_vanished_prefix_keeps_the_last_published_aaaa(self):
        # A PPPoE flap drops the global prefix for a minute or two; blanking the
        # record would take the tunnel down for that whole window.
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / 'token.txt').write_text('x' * 24)
            state = Path(directory) / 'state.json'
            ddns.write_state(state, None, 'vpn.example.com', '2001:ee0:50f1::old')
            client = FakeCloudflare([{'id': '6', 'name': 'vpn.example.com', 'type': 'AAAA',
                                      'content': '2001:ee0:50f1::old', 'ttl': 60, 'proxied': False}])
            with patch.object(ddns, 'IPV6_ONLY', True), \
                    patch.object(ddns, 'observe_wan', lambda *a: (None, ['no IPv6 egress'], {})), \
                    patch.object(ddns, 'Cloudflare', lambda *a: client), \
                    patch('sys.stdout', new=io.StringIO()) as out:
                self.assertEqual(ddns.run(self.args(directory)), 0)
            self.assertIn('result=unchanged', out.getvalue())
            self.assertEqual(client.patched, [])
            self.assertEqual(ddns.read_state(state)['address6'], '2001:ee0:50f1::old')

    def test_nothing_published_yet_is_an_error(self):
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / 'token.txt').write_text('x' * 24)
            client = FakeCloudflare()
            with patch.object(ddns, 'IPV6_ONLY', True), \
                    patch.object(ddns, 'observe_wan', lambda *a: (None, ['no IPv6'], {})), \
                    patch.object(ddns, 'Cloudflare', lambda *a: client):
                with self.assertRaises(ddns.DdnsError):
                    ddns.run(self.args(directory))

    def test_ipv6_only_mode_deletes_the_stale_a_record(self):
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / 'token.txt').write_text('x' * 24)
            client = FakeCloudflare([
                {'id': 'a1', 'name': 'vpn.example.com', 'type': 'A', 'content': '14.191.93.202'},
                {'id': '6', 'name': 'vpn.example.com', 'type': 'AAAA',
                 'content': '2001:ee0:50f1::1', 'ttl': 60, 'proxied': False},
            ])
            with patch.object(ddns, 'IPV6_ONLY', True), \
                    patch.object(ddns, 'observe_wan', lambda *a: ('2001:ee0:50f1::1', [], {'2001:ee0:50f1::1': 2})), \
                    patch.object(ddns, 'Cloudflare', lambda *a: client), \
                    patch('sys.stdout', new=io.StringIO()):
                self.assertEqual(ddns.run(self.args(directory)), 0)
            self.assertEqual(client.deleted, ['/dns_records/a1'])

    def test_a_new_prefix_is_published_and_read_back(self):
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / 'token.txt').write_text('x' * 24)
            client = FakeCloudflare([{'id': '6', 'name': 'vpn.example.com', 'type': 'AAAA',
                                      'content': '2001:ee0:50f1::old', 'ttl': 60, 'proxied': False}])
            with patch.object(ddns, 'IPV6_ONLY', True), \
                    patch.object(ddns, 'observe_wan', lambda *a: ('2001:ee0:50f1::new', [], {'2001:ee0:50f1::new': 2})), \
                    patch.object(ddns, 'Cloudflare', lambda *a: client), \
                    patch('sys.stdout', new=io.StringIO()) as out:
                self.assertEqual(ddns.run(self.args(directory)), 0)
            self.assertEqual(client.records['AAAA']['content'], '2001:ee0:50f1::new')
            self.assertIn('result=updated', out.getvalue())
            self.assertEqual(ddns.read_state(Path(directory) / 'state.json')['address6'],
                             '2001:ee0:50f1::new')

    def test_a_dry_run_never_writes(self):
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / 'token.txt').write_text('x' * 24)
            client = FakeCloudflare([{'id': '6', 'name': 'vpn.example.com', 'type': 'AAAA',
                                      'content': '2001:ee0:50f1::old', 'ttl': 60, 'proxied': False}])
            state = Path(directory) / 'state.json'
            with patch.object(ddns, 'IPV6_ONLY', True), \
                    patch.object(ddns, 'observe_wan', lambda *a: ('2001:ee0:50f1::new', [], {'2001:ee0:50f1::new': 2})), \
                    patch.object(ddns, 'Cloudflare', lambda *a: client), \
                    patch('sys.stdout', new=io.StringIO()):
                self.assertEqual(ddns.run(self.args(directory, apply=False)), 0)
            self.assertEqual(client.patched, [])
            self.assertEqual(client.records['AAAA']['content'], '2001:ee0:50f1::old')
            self.assertFalse(state.exists())

if __name__ == '__main__':
    unittest.main()
