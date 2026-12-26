"""Synthetic timing and container-state tests. No Docker daemon."""
import json
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import runtime as rt
import switch as sw
import test_recovery as recovery
import test_switch as fixture


class BoundaryTest(unittest.TestCase):
    setUp = fixture.SwitchTest.setUp
    approve = fixture.SwitchTest.approve
    first = fixture.SwitchTest.first
    state = fixture.SwitchTest.state
    interrupt = recovery.RecoveryTest.interrupt

    def real_route(self):
        self.host.route.side_effect = lambda data: rt.Runtime.route(self.host, data)
        self.host.container.return_value = "a" * 64
        self.host.docker.reset_mock()
        self.host.execute.reset_mock()

    def invalidate(self, expire):
        file = Path("approvals/next.json")
        doc = json.loads(file.read_text())
        if expire:
            doc["expires"] = 1
        else:
            doc["checks"]["no-rewind"] = False
        file.write_text(json.dumps(doc))

    def guard_case(self, restore, expire, stage):
        self.first()
        self.approve("next", fixture.OTHER, 2)
        old = sw.LIVE.read_bytes()
        self.real_route()
        before = []

        def tamper(*_):
            if not before and self.host.route.call_count == (3 if restore else 2):
                before.append(sw.LIVE.read_bytes())
                self.invalidate(expire)

        getattr(self.host, stage).side_effect = tamper

        def fail_post(label, _):
            if restore and label.startswith("실제 기존 화면"):
                raise ValueError("postcheck")

        with patch.object(sw, "confirm", side_effect=fail_post), self.assertRaises(ValueError):
            sw.run(self.host, "deploy", "next", fixture.OTHER, 2)
        self.assertEqual(before, [sw.LIVE.read_bytes()])
        self.assertEqual(self.host.docker.call_count + self.host.execute.call_count, int(restore))
        self.approve("next", fixture.OTHER, 2)
        getattr(self.host, stage).side_effect = None
        sw.run(self.host, "resume", "next")
        self.assertEqual(sw.LIVE.read_bytes(), old)

    def test_forward_proxy_withdrawn(self):
        self.guard_case(False, False, "proxy")

    def test_forward_nginx_expired(self):
        self.guard_case(False, True, "validate")

    def test_restore_proxy_expired(self):
        self.guard_case(True, True, "proxy")

    def test_restore_nginx_withdrawn(self):
        self.guard_case(True, False, "validate")

    def delayed(self, bootstrap):
        self.interrupt("ignored", bootstrap)
        self.real_route()
        elapsed = [0]

        def advance(seconds):
            elapsed[0] += seconds
            if elapsed[0] >= .18:
                self.serving = self.old

        self.host.validate.side_effect = lambda _: advance(.45)
        with patch.object(sw.time, "sleep", side_effect=advance):
            sw.run(self.host, "resume", "next")
        self.host.execute.assert_not_called()
        self.host.docker.assert_not_called()
        self.assertEqual(self.state()["jobs"]["next"]["status"], "restored")

    def test_expiry_after_restore_replace(self):
        self.interrupt("ignored")
        self.real_route()
        calls = []
        def container(_):
            calls.append(1)
            if len(calls) == 3:
                self.invalidate(True)
            return "a" * 64
        self.host.container.side_effect = container
        with self.assertRaises(ValueError):
            sw.run(self.host, "resume", "next")
        self.host.docker.assert_not_called()
        self.assertEqual(self.state()["pending"]["phase"], "restoring")
        self.approve("next", fixture.OTHER, 2)
        self.host.docker.side_effect = lambda *_: setattr(self, "serving", self.old)
        sw.run(self.host, "resume", "next")
        self.host.docker.assert_called_once()

    def test_delayed_after_file_replace(self):
        self.interrupt("ignored")
        self.real_route()
        calls = []
        def container(_):
            calls.append(1)
            if len(calls) == 3:
                self.serving = self.old
            return "a" * 64
        self.host.container.side_effect = container
        sw.run(self.host, "resume", "next")
        self.host.docker.assert_not_called()

    def test_saved_config_drift_during_validation(self):
        self.interrupt("ignored")
        self.real_route()
        self.host.validate.side_effect = lambda _: Path("routes/next.saved").write_bytes(b"changed")
        with self.assertRaises(ValueError):
            sw.run(self.host, "resume", "next")
        self.host.docker.assert_not_called()

    def test_initial_delayed(self):
        self.delayed(True)

    def test_blue_delayed(self):
        self.delayed(False)

    def test_delayed_during_final_validation(self):
        self.interrupt("ignored")
        self.real_route()
        self.host.validate.side_effect = lambda _: setattr(self, "serving", self.old)
        sw.run(self.host, "resume", "next")
        self.host.validate.assert_called()
        self.host.docker.assert_not_called()

    def test_withdrawal_between_replace_and_signal(self):
        self.first()
        old = sw.LIVE.read_bytes()
        self.approve("next", fixture.OTHER, 2)
        self.real_route()

        def container(_):
            if sw.LIVE.read_bytes() != old:
                self.invalidate(False)
            return "a" * 64

        self.host.container.side_effect = container
        with self.assertRaises(ValueError):
            sw.run(self.host, "deploy", "next", fixture.OTHER, 2)
        self.host.docker.assert_not_called()
        self.assertNotEqual(sw.LIVE.read_bytes(), old)
        self.assertEqual(self.state()["active"]["commit"], fixture.SHA)
        self.host.container.side_effect = None
        self.approve("next", fixture.OTHER, 2)
        sw.run(self.host, "resume", "next")
        self.host.docker.assert_not_called()
        self.assertEqual(sw.LIVE.read_bytes(), old)

    def test_manual_rollback_rechecks_approval(self):
        self.first()
        self.approve("deploy", fixture.OTHER, 2)
        sw.run(self.host, "deploy", "deploy", fixture.OTHER, 2)
        self.approve("next", fixture.SHA, 1)
        old = sw.LIVE.read_bytes()
        self.real_route()
        self.host.validate.side_effect = lambda _: self.invalidate(True) if self.host.route.call_count == 3 else None
        with self.assertRaises(ValueError):
            sw.run(self.host, "rollback", "next")
        self.host.docker.assert_not_called()
        self.assertEqual(sw.LIVE.read_bytes(), old)

    def test_stopped_candidate_after_recovery_requires_manual_check(self):
        self.interrupt("ignored")
        def stopped(slot):
            self.host.confirm_exit("web-" + slot, "a" * 64)
        self.host.drained.side_effect = stopped
        def reject(label, _):
            if "미완료" in label:
                raise ValueError("unreconciled")
        with patch.object(sw, "confirm", side_effect=reject), self.assertRaises(ValueError):
            sw.run(self.host, "resume", "next")
        self.assertEqual(self.state()["pending"]["phase"], "restored")
        sw.run(self.host, "resume", "next")
        self.assertEqual(self.state()["jobs"]["next"]["status"], "restored")
        self.assertEqual(len(self.signals), 2)

    def test_strict_result_number(self):
        self.approve("next", fixture.SHA, 1)
        path = Path("inbox/1/result.json")
        doc = json.loads(path.read_text())
        for number in (True, 1.0):
            with self.subTest(number=number), self.assertRaises(ValueError):
                path.write_text(json.dumps(dict(doc, number=number)))
                rt.ingest(fixture.SHA, 1, "blue")


class DrainTest(unittest.TestCase):
    def setUp(self):
        self.host = object.__new__(rt.Runtime)
        self.cid = "a" * 64
        self.host.compose = Mock(side_effect=lambda *args: self.cid if args[-1] == "app-green" else "")
        self.info = dict(Id=self.cid, State=dict(Status="exited", Running=False, Restarting=False,
                         Paused=False, Dead=False, Pid=0), HostConfig=dict(RestartPolicy=dict(Name="no")),
                         Config=dict(Labels={"com.docker.compose.project": "plm-switch",
                                             "com.docker.compose.service": "app-green"}))
        self.host.docker = Mock(side_effect=lambda *args: json.dumps([self.info]))
        self.host.execute = Mock(side_effect=lambda service, *_: self.assertEqual(service, "proxy"))
        self.host.confirm_exit = Mock()

    def test_stopped_needs_reconciliation(self):
        self.host.drained("green", preparing=True)
        self.host.confirm_exit.assert_called_once_with("app-green", self.cid)

    def test_unconfirmed_exit_and_running_connections(self):
        for key, value in (("Restarting", True), ("Running", True), ("Status", "unknown"), ("Pid", 4)):
            with self.subTest(key=key), patch.dict(self.info["State"], {key: value}), self.assertRaises(ValueError):
                self.host.drained("green", preparing=True)
        with patch.dict(self.info["HostConfig"]["RestartPolicy"], Name="always"), self.assertRaises(ValueError):
            self.host.drained("green", preparing=True)
        with patch.dict(self.info, Id="b" * 64), self.assertRaises(ValueError):
            self.host.drained("green", preparing=True)
        self.host.confirm_exit.assert_not_called()
        self.info["State"].update(Status="running", Running=True, Pid=8)
        self.host.docker.side_effect = lambda *args: (json.dumps([self.info]) if args[0] == "inspect"
            else "sl local_address rem_address st\n0: 00:1F90 00:01 01")
        with self.assertRaisesRegex(ValueError, "requests remain"):
            self.host.drained("green", preparing=True)
        self.host.confirm_exit.assert_not_called()

    def test_preparation_retry_after_failed_start(self):
        self.host.image = Mock(return_value="digest")
        self.host.env = {}
        row = dict(slot="green", images={"app": dict(tag="app", digest="digest")})
        self.host.confirm_exit.side_effect = ValueError("not confirmed")
        with self.assertRaises(ValueError):
            self.host.start(row)
        self.assertFalse(any(c.args[0] == "up" for c in self.host.compose.call_args_list))
        self.host.confirm_exit.side_effect = None
        self.host.start(row)
        self.assertEqual(sum(c.args[0] == "up" for c in self.host.compose.call_args_list), 2)
