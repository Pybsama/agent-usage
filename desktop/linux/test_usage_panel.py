import unittest
import http.client
import io
from unittest.mock import Mock, patch
from usage_panel import providers, quota, percent, read_limits, quota_tone


class QuotaTests(unittest.TestCase):
    def test_bar_color_boundaries(self):
        for value, tone in [(0, "normal"), (49.99, "normal"), (50, "warning"),
                            (79.99, "warning"), (80, "critical"), (84, "critical"), (100, "critical")]:
            self.assertEqual(quota_tone(value), tone)

    def test_unknown_and_expired(self):
        self.assertIsNone(quota(None, {}, 100))
        self.assertIsNone(quota({"usedPercentage": 42, "resetsAt": 100}, {}, 100))
        self.assertIsNone(quota({"usedPercentage": 42, "resetsAt": 1e20}, {}, 100))
        self.assertIsNone(quota({"usedPercentage": float("nan"), "resetsAt": 200}, {}, 100))

    def test_zero_stale_offline(self):
        w = {"usedPercentage": 0, "resetsAt": 200}
        source = {"capturedAt": "1970-01-01T00:01:40Z", "stale": False}
        self.assertEqual(percent(quota(w, source, 100)), "0%")
        self.assertEqual(percent(quota(w, source, 100, True)), "~0%")
        self.assertEqual(percent(None), "—")

    def test_independent_providers(self):
        cards = providers({"snapshot": None, "codex": {"usedPercentage": 22, "resetsAt": 200}}, now=100)
        self.assertIsNone(cards[0]["weekly"])
        self.assertEqual(percent(cards[1]["weekly"]), "~22%")
        self.assertIsNone(cards[1]["five"])

    def test_interrupted_http_recovers_on_next_request(self):
        def response(raw):
            socket = Mock()
            socket.makefile.return_value = io.BytesIO(raw)
            result = http.client.HTTPResponse(socket)
            result.begin()
            return result
        interrupted = response(b'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n10\r\nshort')
        healthy = response(b'HTTP/1.1 200 OK\r\nContent-Length: 18\r\n\r\n{"snapshot": null}')
        opener = Mock()
        opener.open.side_effect = [interrupted, healthy]
        with patch("urllib.request.build_opener", return_value=opener):
            self.assertIsNone(read_limits("http://127.0.0.1:8787"))
            self.assertEqual(read_limits("http://127.0.0.1:8787"), {"snapshot": None})


if __name__ == "__main__":
    unittest.main()
