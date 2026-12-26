"""Single master reads live.conf late, or no forward command was invoked."""
import unittest

import runtime as rt
import switch as sw
import test_finalization as final
import test_switch as fixture


class PreparedTest(unittest.TestCase):
    setUp = fixture.SwitchTest.setUp
    approve = fixture.SwitchTest.approve
    first = fixture.SwitchTest.first
    state = fixture.SwitchTest.state
    plan = final.FinalTest.plan
    confirm = final.FinalTest.confirm

    def scenario(self, mode, fault):
        self.plan(mode)
        h = self.host
        slot = self.old["slot"] if self.old else "empty"
        source = "0" * 32
        marker = rt.epoch_file(slot)
        marker.write_bytes(rt.marker(source))
        self.serving = source
        self.fault = fault
        self.transient = False
        sent = []
        h.container.return_value = "a" * 64
        h.observed_epoch.side_effect = lambda: self.serving
        for name in ("route", "stage_epoch", "check_epoch_file", "check_source_epoch", "verify_epoch"):
            method = getattr(rt.Runtime, name)
            getattr(h, name).side_effect = lambda *args, fn=method: fn(h, *args)

        def arm():
            if self.fault == "file" and h.route_slot != slot:
                self.transient = True
                raise SystemExit()
            rt.Runtime.arm_epoch(h)
            if self.fault == "armed" and h.route_slot == slot:
                self.serving = h.staged

        def command(*_):
            sent.append(h.staged)
            if self.fault:
                raise OSError("lost forward reply")
            self.serving = h.staged

        def container(*_):
            if (self.fault in ("late", "unknown", "changed", "immediate") and h.route_slot == slot
                    and sw.LIVE.read_bytes() == rt.config(self.old)):
                self.serving = h.staged
                if self.fault != "immediate":
                    raise SystemExit()
            return "a" * 64

        def probe(row, proxy=False, adjacent=None):
            if proxy and self.transient and sw.LIVE.read_bytes() == rt.config(self.old):
                self.transient = False
                raise OSError("one transient read")

        h.container.side_effect = container
        h.arm_epoch.side_effect = arm
        h.docker.side_effect = command
        self.probe.side_effect = probe
        with self.assertRaises(OSError if fault in ("immediate", "armed") else SystemExit):
            sw.run(h, *self.args)
        self.fault = None
        if fault in ("unknown", "changed"):
            applied = self.serving
            if fault == "unknown":
                self.serving = "e" * 32
            else:
                marker.write_bytes(rt.marker("f" * 32))
            with self.assertRaises(ValueError):
                sw.run(h, "resume", "final")
            self.assertNotIn("final", self.state()["jobs"])
            self.assertEqual(len(sent), 1)
            self.serving = applied
            marker.write_bytes(rt.marker(applied))
        for _ in range(2):
            sw.run(h, "resume", "final")
        self.assertFalse(self.transient)
        self.assertEqual(marker.read_bytes(), rt.marker(self.serving))
        job = self.state()["jobs"]["final"]
        self.assertEqual(job["status"], "restored")
        self.assertNotIn("restore", job.get("signals", {}))
        self.assertEqual(len(sent), int(fault != "file"))
        if fault == "file":
            self.assertEqual(self.serving, source)
        else:
            self.assertEqual(job["preparedRestore"], self.serving)
        self.approve("next", self.sha, 1 if mode == "rollback" else 2)
        sw.run(h, self.args[0], "next", *self.args[2:])
        self.assertEqual(self.state()["jobs"]["next"]["status"], "promoted")
        self.assertEqual(len(sent), 1 + int(fault != "file"))


for mode in ("empty", "blue", "rollback"):
    for fault in ("late", "immediate", "armed", "file", "unknown", "changed"):
        setattr(PreparedTest, f"test_{mode}_{fault}",
                lambda self, m=mode, f=fault: self.scenario(m, f))
