"""Use the real route writer with synthetic archives and an isolated command boundary."""
import json
import unittest
from pathlib import Path

import runtime as rt
import switch as sw
import test_finalization as final
import test_switch as fixture


class DispatchTest(unittest.TestCase):
    setUp = fixture.SwitchTest.setUp
    approve = fixture.SwitchTest.approve
    first = fixture.SwitchTest.first
    state = fixture.SwitchTest.state
    plan = final.FinalTest.plan

    def confirm(self, label, token):
        if self.restore and label.startswith("실제 기존 화면"):
            raise ValueError("postcheck")

    def trial(self, mode, stage, fault):
        self.restore = False
        self.plan(mode)
        self.restore = fault.startswith("restore")
        h = self.host
        h.container.return_value = "a" * 64
        h.route.side_effect = lambda data: rt.Runtime.route(h, data)
        rt.epoch_file(self.old["slot"]).write_bytes(rt.marker("0" * 32))
        h.check_source_epoch.side_effect = lambda slot: rt.Runtime.check_source_epoch(h, slot)
        h.stage_epoch.side_effect = lambda: rt.Runtime.stage_epoch(h)
        h.check_epoch_file.side_effect = lambda *args: rt.Runtime.check_epoch_file(h, *args)
        h.verify_epoch.side_effect = lambda *args: rt.Runtime.verify_epoch(h, *args)
        sent, damaged = [], {}
        self.down = False
        h.observed_epoch.side_effect = lambda: sent[-1] if sent else "0" * 32
        h.docker.side_effect = lambda *_: sent.append(h.staged)

        def inject(point):
            if point != stage or len(sent) != int(self.restore) or damaged or self.down:
                return
            if fault == "restore-down":
                self.down = True
                return
            target = self.state()["pending"]["target"]
            paths = {
                "old": [rt.archive(self.old)], "target": [rt.archive(target)],
                "both": [rt.archive(self.old), rt.archive(target)],
                "chunk": [Path("assets", self.old["commit"] + ".js")],
                "restore-old": [rt.archive(self.old)],
                "restore-target": [rt.archive(target)],
                "marker": [rt.epoch_file(h.route_slot)],
                "source": [rt.epoch_file(self.old["slot"])],
                "approval": [Path("approvals/final.json")],
                "restore-approval": [Path("approvals/final.json")],
            }
            for path in paths[fault]:
                damaged[path] = path.read_bytes()
                if fault.endswith("approval"):
                    doc = json.loads(damaged[path])
                    doc["checks"]["no-rewind"] = False
                    path.write_text(json.dumps(doc))
                else:
                    path.write_bytes(b"damaged")

        def arm():
            inject("before")
            rt.Runtime.arm_epoch(h)
            inject("after")

        def probe(row, proxy=False, adjacent=None):
            if self.down and row == self.old and not proxy:
                raise ValueError("DOWN")

        def container(*_):
            if sw.LIVE.read_bytes() != rt.config(self.old):
                inject("replace")
            return "a" * 64

        self.probe.side_effect = probe
        h.container.side_effect = container
        h.arm_epoch.side_effect = arm
        h.validate.side_effect = lambda *_: inject("validate") if self.state()["pending"]["phase"] == "armed" else None
        if not fault:
            sw.run(h, *self.args)
            self.assertEqual(len(sent), 1)
            self.assertEqual(self.state()["jobs"]["final"]["status"], "promoted")
            return
        with self.assertRaises(ValueError):
            sw.run(h, *self.args)
        self.assertTrue(damaged or self.down)
        self.assertEqual(len(sent), int(self.restore) + int(fault == "restore-target"))
        self.assertEqual(len(self.state().get("pending", {}).get("signals", {})), len(sent))
        for path, data in damaged.items():
            path.write_bytes(data)
        self.down = False
        h.arm_epoch.side_effect = lambda: rt.Runtime.arm_epoch(h)
        sw.run(h, "resume", "final")
        sw.run(h, "resume", "final")
        self.assertEqual(len(sent), 2 if self.restore else 0)
        h.check_epoch_file(self.old["slot"], h.observed_epoch())
        self.assertEqual(self.state()["jobs"]["final"]["status"], "restored")

    def evidence(self, field, value, retained):
        self.approve("final", fixture.SHA, 1)
        if retained:
            rt.ingest(fixture.SHA, 1, "blue")
        file = Path("inbox/1/result.json")
        doc = json.loads(file.read_bytes())
        manifest = doc["manifest"]
        if field == "zip":
            doc["zip"]["bytes"] = float(doc["zip"]["bytes"])
        elif field == "bytes":
            item = manifest["files"]["server.jar"]
            item[field] = float(item[field])
        elif field == "run_attempt":
            manifest["ci"][field] = value
        else:
            manifest[field] = value
        file.write_text(json.dumps(doc))
        with self.assertRaises(ValueError):
            rt.ingest(fixture.SHA, 1, "blue")


for mode in ("blue", "rollback"):
    for stage in ("validate", "replace", "before", "after", "control"):
        faults = ["old", "chunk", "both", "target"]
        if stage in ("before", "after"):
            faults += ["restore-down", "restore-old", "restore-target", "marker",
                       "source", "approval", "restore-approval"]
        for fault in faults if stage != "control" else [""]:
            setattr(DispatchTest, f"test_{mode}_{stage}_{fault}",
                    lambda self, m=mode, s=stage, f=fault: self.trial(m, s, f))

for field in ("schema", "build", "run_attempt", "bytes", "zip"):
    for value in ([1.0] if field in ("bytes", "zip") else [True, 1.0]):
        for retained in (False, True):
            setattr(DispatchTest, f"test_{field}_{type(value).__name__}_{retained}",
                    lambda self, f=field, v=value, r=retained: self.evidence(f, v, r))
