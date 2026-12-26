"""One-shot failures at the armed -> confirming journal replacement."""
import json
import os
from pathlib import Path
import unittest
from unittest.mock import patch

import runtime as rt
import switch as sw
import test_finalization as fixture
from test_release import OTHER


class CheckpointTest(unittest.TestCase):
    setUp = fixture.FinalTest.setUp
    state = fixture.FinalTest.state
    approve = fixture.FinalTest.approve
    first = fixture.FinalTest.first
    confirm = fixture.FinalTest.confirm
    plan = fixture.FinalTest.plan

    def interrupt(self, mode, after, error, mutate=None):
        self.plan(mode)
        replace = os.replace
        self.hit = False

        def fail_once(src, dst):
            if not self.hit and Path(dst) == sw.STATE:
                job = json.loads(Path(src).read_bytes()).get("pending", {})
                if job.get("id") == "final" and job.get("confirming"):
                    self.hit = True
                    self.before = sw.STATE.read_bytes()
                    self.assertEqual(json.loads(self.before)["pending"]["phase"], "armed")
                    if after:
                        replace(src, dst)
                    if mutate:
                        mutate()
                    raise error()
            replace(src, dst)

        with patch.object(os, "replace", side_effect=fail_once):
            with self.assertRaises((error, ValueError, OSError)):
                sw.run(self.host, *self.args)
        self.assertTrue(self.hit)

    def restored(self, mode, after, error):
        self.interrupt(mode, after, error)
        self.assertEqual(sw.LIVE.read_bytes(), rt.config(self.old))
        self.assertEqual(self.state()["active"], self.old)
        self.assertEqual(self.state()["jobs"]["final"]["status"], "restored")
        sw.run(self.host, "resume", "final")
        self.assertEqual(self.host.route.call_count, self.route_count + 2)


for mode in ("empty", "blue", "rollback"):
    for after in (False, True):
        for error in (OSError, KeyboardInterrupt):
            name = f"test_{mode}_{'after' if after else 'before'}_{error.__name__}"
            setattr(CheckpointTest, name, lambda self, m=mode, a=after, e=error: self.restored(m, a, e))


class GuardTest(unittest.TestCase):
    setUp = CheckpointTest.setUp
    state = CheckpointTest.state
    approve = CheckpointTest.approve
    first = CheckpointTest.first
    confirm = CheckpointTest.confirm
    plan = CheckpointTest.plan
    interrupt = CheckpointTest.interrupt

    def blocked(self, mutate, after=False):
        self.interrupt("blue", after, OSError, mutate)
        self.assertEqual(self.host.route.call_count, self.route_count + 1)
        self.assertNotEqual(sw.LIVE.read_bytes(), rt.config(self.old))

    def test_unreadable(self):
        self.blocked(lambda: sw.STATE.write_bytes(b"unknown"))
        self.assertEqual(sw.STATE.read_bytes(), b"unknown")

    def test_other_operation(self):
        def change():
            data = self.state()
            data["pending"]["id"] = "other"
            sw.save(data)
        self.blocked(change)
        self.assertEqual(self.state()["pending"]["id"], "other")

    def test_completed(self):
        def complete():
            data = self.state()
            sw.finish(data, "promoted", self.host)
        self.blocked(complete, True)
        self.assertEqual(self.state()["jobs"]["final"]["status"], "promoted")
        sw.run(self.host, *self.args)
        self.assertEqual(self.host.route.call_count, self.route_count + 1)

    def test_old_version_damaged(self):
        self.blocked(lambda: rt.archive(self.old).write_bytes(b"damaged"))

    def test_revoke_then_resume(self):
        self.blocked(lambda: self.approve("final", OTHER, 2, "no-rewind"))
        self.approve("final", OTHER, 2)
        sw.run(self.host, "resume", "final")
        self.assertEqual(self.state()["jobs"]["final"]["status"], "restored")

    def test_expired(self):
        def expire():
            path = Path("approvals/final.json")
            path.write_text(json.dumps(dict(json.loads(path.read_bytes()), expires=1)))
        self.blocked(expire, True)

    def test_rewound_after_replace_then_exception(self):
        self.blocked(lambda: sw.STATE.write_bytes(self.before), True)

    def test_rewound_after_successful_write(self):
        self.plan("blue")
        def rewind(label, _):
            if label.startswith("실제 기존 화면"):
                data = self.state()
                del data["pending"]["confirming"]
                sw.save(data)
                raise KeyboardInterrupt()
        with patch.object(sw, "confirm", side_effect=rewind), self.assertRaises(KeyboardInterrupt):
            sw.run(self.host, *self.args)
        self.assertEqual(self.host.route.call_count, self.route_count + 1)
        self.assertNotIn("confirming", self.state()["pending"])

    def test_preparation_save_failure(self):
        self.plan("blue")
        replace = os.replace
        def fail(src, dst):
            if Path(dst) == sw.STATE and json.loads(Path(src).read_bytes()).get("pending", {}).get("phase") == "armed":
                raise OSError("arm not written")
            replace(src, dst)
        with patch.object(os, "replace", side_effect=fail), self.assertRaises(OSError):
            sw.run(self.host, *self.args)
        self.assertEqual(self.host.route.call_count, self.route_count)
        self.assertEqual(self.state()["jobs"]["final"]["status"], "rejected")

    def test_read_denied_during_failure(self):
        read = sw.release.read_artifact
        def deny(path):
            if self.hit and path == sw.STATE:
                raise PermissionError()
            return read(path)
        self.hit = False
        with patch.object(sw.release, "read_artifact", side_effect=deny):
            self.blocked(lambda: None)

    def report_failure(self, after):
        self.plan("blue")
        replace = os.replace
        injected = []
        def reject(label, _):
            if label.startswith("실제 기존 화면"):
                raise ValueError("postcheck")
        def fail(src, dst):
            if not injected and Path(dst) == sw.STATE:
                job = json.loads(Path(src).read_bytes()).get("pending", {})
                if job.get("recovery"):
                    injected.append(True)
                    if after:
                        replace(src, dst)
                    raise OSError("report")
            replace(src, dst)
        with patch.object(sw, "confirm", side_effect=reject), patch.object(os, "replace", side_effect=fail):
            with self.assertRaises(OSError):
                sw.run(self.host, *self.args)
        self.assertTrue(injected)
        self.assertEqual(self.state()["pending"]["phase"], "restored")
        sw.run(self.host, "resume", "final")
        self.assertEqual(self.host.route.call_count, self.route_count + 2)
        self.assertEqual(self.state()["jobs"]["final"]["status"], "restored")

    def test_before_report(self):
        self.report_failure(False)

    def test_after_report(self):
        self.report_failure(True)
