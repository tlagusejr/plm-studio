"""Keep on-disk routing, reload acknowledgements and served requests independent."""
import unittest
from pathlib import Path
from unittest.mock import patch

import runtime as rt
import switch as sw
import test_switch as fixture


class RecoveryTest(unittest.TestCase):
    setUp = fixture.SwitchTest.setUp
    approve = fixture.SwitchTest.approve
    first = fixture.SwitchTest.first
    state = fixture.SwitchTest.state

    def interrupt(self, fault, bootstrap=False):
        if not bootstrap:
            self.first()
        self.old = sw.LIVE.read_bytes()
        self.serving = self.old
        self.signals = []
        self.responses = []
        self.approve("next", fixture.OTHER, 2)

        def route(data):
            sw.LIVE.write_bytes(data)
            if data == self.old:
                if fault == "before":
                    raise SystemExit()
                self.signals.append(data)
                if fault == "ignored":
                    return
                self.serving = data
                if fault == "lost":
                    raise OSError("lost reply")
                if fault == "after":
                    raise SystemExit()
            else:
                self.serving = data

        def probe(row, proxy=False, adjacent=None):
            if proxy:
                if rt.config(row) != self.serving:
                    raise ValueError("wrong live release")
                self.responses.append(self.serving)

        def reject(label, _):
            if label.startswith("실제 기존 화면"):
                raise ValueError("postcheck")

        self.host.route.side_effect = route
        self.probe.side_effect = probe
        self.enterContext(patch.object(sw, "confirm", side_effect=reject))
        self.enterContext(patch.object(sw, "wait_for", side_effect=lambda row, proxy=False,
                                     adjacent=None, **_: probe(row, proxy, adjacent)))
        with self.assertRaises((ValueError, OSError, SystemExit)):
            sw.run(self.host, "deploy", "next", fixture.OTHER, 2)
        self.assertEqual(sw.LIVE.read_bytes(), self.old)
        self.responses.clear()

        def working(data):
            self.assertEqual(data, self.old)
            self.signals.append(data)
            sw.LIVE.write_bytes(data)
            self.serving = data

        self.host.route.side_effect = working

    def scenario(self, fault, bootstrap=False):
        self.interrupt(fault, bootstrap)
        if fault != "normal":
            sw.run(self.host, "resume", "next")
            self.assertGreaterEqual(self.responses.count(self.old), 3)
        sw.run(self.host, "resume", "next")
        self.assertEqual(self.serving, self.old)
        self.assertEqual(len(self.signals), 2 if fault == "ignored" else 1)
        self.assertEqual(self.state()["jobs"]["next"]["status"], "restored")
        self.assertNotIn("pending", self.state())
        self.host.drained.assert_called_with("blue" if bootstrap else "green")

    def test_blue_ignored(self):
        self.scenario("ignored")

    def test_blue_lost_reply(self):
        self.scenario("lost")

    def test_blue_normal(self):
        self.scenario("normal")

    def test_initial_ignored(self):
        self.scenario("ignored", True)

    def test_initial_lost_reply(self):
        self.scenario("lost", True)

    def test_initial_normal(self):
        self.scenario("normal", True)

    def test_before_signal(self):
        self.scenario("before")

    def test_after_signal(self):
        self.scenario("after")

    def test_bad_approval_old_slot_or_saved_file_blocks_retry(self):
        self.interrupt("ignored")
        self.assertEqual(self.state()["pending"]["phase"], "restoring")
        self.approve("next", fixture.OTHER, 2, "no-rewind")
        with self.assertRaises(ValueError):
            sw.run(self.host, "resume", "next")
        self.approve("next", fixture.OTHER, 2)
        self.host.check.side_effect = ValueError("old unavailable")
        with self.assertRaises(ValueError):
            sw.run(self.host, "resume", "next")
        self.host.check.side_effect = None
        Path("routes/next.saved").write_bytes(b"changed")
        with self.assertRaises(ValueError):
            sw.run(self.host, "resume", "next")
        self.assertEqual(len(self.signals), 1)
        self.assertNotEqual(self.serving, self.old)

    def test_unknown_proxy_is_not_a_retry_signal(self):
        self.interrupt("ignored")
        self.host.expect_candidate.side_effect = ValueError("unknown proxy")
        with self.assertRaises(ValueError):
            sw.run(self.host, "resume", "next")
        self.assertEqual(len(self.signals), 1)
        self.assertIn("pending", self.state())

    def test_legacy_phase_and_candidate_damage_then_drain(self):
        self.interrupt("ignored")
        state = self.state()
        state["pending"]["phase"] = "restored"
        sw.save(state)
        chunk = Path("assets", fixture.OTHER + ".js")
        chunk.rename("retained")
        with self.assertRaises(ValueError):
            sw.run(self.host, "resume", "next")
        self.assertEqual(self.serving, self.old)
        self.assertEqual(self.state()["pending"]["recovery"][-1]["candidateAssets"], "failed")
        Path("retained").rename(chunk)
        self.host.drained.side_effect = ValueError("request remains")
        with self.assertRaises(ValueError):
            sw.run(self.host, "resume", "next")
        self.assertEqual(self.state()["pending"]["phase"], "restored")
        self.host.drained.side_effect = None
        sw.run(self.host, "resume", "next")
        self.assertEqual(len(self.signals), 2)
        self.assertEqual(self.state()["jobs"]["next"]["status"], "restored")

    def test_candidate_identity_requires_index_match(self):
        self.interrupt("ignored")
        target = self.state()["pending"]["target"]
        runtime = object.__new__(rt.Runtime)
        with patch.object(rt, "request", return_value=b"wrong page") as request:
            with self.assertRaises(ValueError):
                runtime.expect_candidate(target)
            request.assert_called_once_with(rt.PORT["proxy"], "/", target)

    def test_503_from_versioned_candidate_is_not_initial_route(self):
        with patch.object(rt.http.client, "HTTPConnection") as connection:
            response = connection.return_value.getresponse.return_value
            response.status = 503
            response.getheader.return_value = "candidate"
            with self.assertRaises(ValueError):
                rt.request(rt.PORT["proxy"], "/", status=503)
            response.getheader.return_value = None
            rt.request(rt.PORT["proxy"], "/", status=503)
