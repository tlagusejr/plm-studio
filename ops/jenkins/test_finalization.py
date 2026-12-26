"""Final checks, journal replacement and failures around the commit boundary."""
import json
from pathlib import Path
import unittest
from unittest.mock import patch

import runtime as rt
import switch as sw
import test_switch as fixture


class FinalTest(unittest.TestCase):
    setUp = fixture.SwitchTest.setUp
    approve = fixture.SwitchTest.approve
    first = fixture.SwitchTest.first
    state = fixture.SwitchTest.state

    def plan(self, mode):
        if mode != "empty":
            self.first()
        if mode == "rollback":
            self.approve("second", fixture.OTHER, 2)
            sw.run(self.host, "deploy", "second", fixture.OTHER, 2)
            self.approve("final", fixture.SHA, 1)
            self.args = ("rollback", "final")
            self.sha = fixture.SHA
        else:
            self.approve("final", fixture.OTHER, 2)
            self.args = ("deploy", "final", fixture.OTHER, 2)
            self.sha = fixture.OTHER
        self.old = self.state()["active"]
        self.route_count = self.host.route.call_count
        self.ready = False
        self.enterContext(patch.object(sw, "confirm", side_effect=self.confirm))

    def confirm(self, label, _):
        self.ready = label.startswith("실제 기존 화면")

    def damage(self, mode, fault):
        self.plan(mode)
        removed = []
        def damage_once(*_):
            if not self.ready or removed:
                return
            target = self.state()["pending"]["target"]
            path = Path("assets", self.sha + ".js") if fault == "chunk" else rt.archive(target)
            removed.append(path)
            path.rename("evidence")
            if fault != "chunk":
                path.write_bytes(b"damaged")
        callback = self.host.drained if fault == "drain" else self.host.proxy
        callback.side_effect = damage_once

        def probe(row, proxy=False, adjacent=None):
            if proxy and row and row["commit"] == self.sha and removed and fault == "chunk":
                raise ValueError("404")
        self.probe.side_effect = probe
        with self.assertRaises(ValueError):
            sw.run(self.host, *self.args)
        self.assertEqual(sw.LIVE.read_bytes(), rt.config(self.old))
        self.assertEqual(self.host.route.call_count, self.route_count + 2)
        pending = self.state()["pending"]
        self.assertEqual(pending["phase"], "restored")
        key = "candidateAssets" if fault == "chunk" else "candidateArchive"
        self.assertEqual(pending["recovery"][-1][key], "failed")
        self.ready = False
        path = removed.pop()
        if path.exists():
            path.rename("damaged")
        Path("evidence").rename(path)
        sw.run(self.host, "resume", "final")
        sw.run(self.host, "resume", "final")
        self.assertEqual(self.host.route.call_count, self.route_count + 2)
        self.assertEqual(self.state()["jobs"]["final"]["status"], "restored")

    def test_initial_chunk(self):
        self.damage("empty", "chunk")

    def test_blue_chunk(self):
        self.damage("blue", "chunk")

    def test_rollback_chunk(self):
        self.damage("rollback", "chunk")

    def test_initial_archive(self):
        self.damage("empty", "archive")

    def test_blue_archive(self):
        self.damage("blue", "archive")

    def test_drain_archive(self):
        self.damage("blue", "drain")

    def test_rollback_archive(self):
        self.damage("rollback", "archive")

    def write_failure(self, when):
        self.plan("blue")
        atomic = rt.atomic
        def interrupt(path, data, *args, **kwargs):
            if path == sw.STATE and b'"promoted"' in data and "final" in json.loads(data)["jobs"]:
                if json.loads(data)["jobs"]["final"]["status"] == "promoted":
                    if when == "after":
                        atomic(path, data, *args, **kwargs)
                    elif when == "unknown":
                        path.write_bytes(b"unreadable")
                    raise OSError("write interrupted")
            atomic(path, data, *args, **kwargs)
        with patch.object(rt, "atomic", side_effect=interrupt), self.assertRaises(OSError):
            sw.run(self.host, *self.args)
        if when == "unknown":
            self.assertEqual(sw.STATE.read_bytes(), b"unreadable")
            self.assertEqual(self.host.route.call_count, self.route_count + 1)
            return
        expected = "restored" if when == "before" else "promoted"
        self.assertEqual(self.state()["jobs"]["final"]["status"], expected)
        self.assertEqual(sw.LIVE.read_bytes(), rt.config(self.state()["active"]))
        if when == "after":
            sw.run(self.host, *self.args)
            self.assertEqual(self.host.route.call_count, self.route_count + 1)

    def test_before_replace(self):
        self.write_failure("before")

    def test_after_replace(self):
        self.write_failure("after")

    def test_unknown_record(self):
        self.write_failure("unknown")

    def final_fault(self, fault, safe=True):
        self.plan("blue")
        fired = []

        def inject():
            if self.ready and not fired:
                fired.append(True)
                fault()

        self.host.proxy.side_effect = inject
        with self.assertRaises((ValueError, KeyboardInterrupt)):
            sw.run(self.host, *self.args)
        self.assertTrue(fired)
        self.assertEqual(self.host.route.call_count, self.route_count + (2 if safe else 1))
        if safe:
            self.assertEqual(self.state()["jobs"]["final"]["status"], "restored")
            self.assertEqual(sw.LIVE.read_bytes(), rt.config(self.old))
        else:
            self.assertNotIn("final", self.state()["jobs"])
            self.assertIn("pending", self.state())

    def test_final_keyboard_interrupt(self):
        def cancel():
            raise KeyboardInterrupt()
        self.final_fault(cancel)

    def test_final_epoch_error(self):
        self.ready = False
        def reject_forward(host, job, direction, row):
            if self.ready and direction == "forward":
                raise ValueError("wrong epoch")
        with patch.object(sw, "verify_signal", side_effect=reject_forward):
            self.final_fault(lambda: None)

    def test_final_candidate_readiness_error(self):
        def unavailable(row):
            if self.ready and row["commit"] == self.sha:
                raise ValueError("wrong image")
        self.final_fault(lambda: setattr(self.host.check, "side_effect", unavailable))

    def test_final_metrics_error(self):
        def fail(row, proxy=False, adjacent=None):
            if proxy and row and row["commit"] == self.sha:
                raise ValueError("unprotected metrics")
        self.final_fault(lambda: setattr(self.probe, "side_effect", fail))

    def test_withdrawn_at_final_check(self):
        self.final_fault(lambda: self.approve("final", fixture.OTHER, 2, "no-rewind"), False)

    def test_expired_at_final_check(self):
        def expire():
            path = Path("approvals/final.json")
            path.write_text(json.dumps(dict(json.loads(path.read_text()), expires=1)))
        self.final_fault(expire, False)

    def test_unsafe_old_archive(self):
        self.final_fault(lambda: rt.archive(self.old).write_bytes(b"changed"), False)

    def test_changed_final_configuration(self):
        self.final_fault(lambda: sw.LIVE.write_bytes(b"changed"), False)
        self.assertEqual(sw.LIVE.read_bytes(), b"changed")

    def test_changed_final_history(self):
        def change():
            sw.STATE.write_text(json.dumps(dict(self.state(), changed=True)))
        self.final_fault(change, False)
        self.assertTrue(self.state()["changed"])

    def test_restore_archive_damaged_at_final_check(self):
        self.plan("blue")
        restored = []
        def trigger(label, _):
            if label.startswith("실제 기존 화면"):
                raise ValueError("postcheck")
            if label.startswith("복귀 세션"):
                restored.append(True)
        def damage():
            if restored:
                rt.archive(self.old).write_bytes(b"changed")
        self.host.proxy.side_effect = damage
        with patch.object(sw, "confirm", side_effect=trigger), self.assertRaises(ValueError):
            sw.run(self.host, *self.args)
        self.assertEqual(self.state()["pending"]["phase"], "restored")
        self.assertEqual(self.state()["pending"]["recovery"][-1]["postcheck"], "pending")
        self.assertEqual(self.state()["pending"]["recovery"][-1]["previousArchive"], "failed")
        self.assertEqual(self.host.route.call_count, self.route_count + 2)

    def test_in_memory_completion_is_not_a_disk_commit(self):
        self.plan("blue")
        original = sw.finish
        def interrupted(state, status, host=None):
            if status == "promoted":
                state["active"] = state.pop("pending")["target"]
                raise KeyboardInterrupt()
            original(state, status, host)
        with patch.object(sw, "finish", side_effect=interrupted), self.assertRaises(KeyboardInterrupt):
            sw.run(self.host, *self.args)
        self.assertEqual(self.state()["jobs"]["final"]["status"], "restored")
        self.assertEqual(sw.LIVE.read_bytes(), rt.config(self.old))

    def test_normal_manual_rollback(self):
        self.plan("rollback")
        sw.run(self.host, *self.args)
        self.assertEqual(self.state()["active"]["commit"], fixture.SHA)
        self.assertEqual(self.state()["jobs"]["final"]["status"], "promoted")
