"""Synthetic reload delivery, separate from proxy response and file replacement."""
import json
import unittest
from pathlib import Path
from unittest.mock import patch

import runtime as rt
import switch as sw
import test_switch as fixture


class EpochTest(unittest.TestCase):
    setUp = fixture.SwitchTest.setUp
    first = fixture.SwitchTest.first
    approve = fixture.SwitchTest.approve
    state = fixture.SwitchTest.state

    def change(self, bootstrap, restore, drift):
        if not bootstrap:
            self.first()
        self.approve("next", fixture.OTHER, 2)
        old = sw.LIVE.read_bytes()
        target = rt.config({"slot": "blue" if bootstrap else "green"})
        file = sw.LIVE if drift == "live" else Path("routes/next.saved")
        altered = []

        def confirm(label, _):
            if label.startswith("실제 기존 화면") and restore:
                raise ValueError("post failure")
            if drift and label.startswith("복귀 세션" if restore else "실제 기존 화면"):
                altered.append(file)
                file.write_bytes(old if drift == "live" and not restore else target)

        with patch.object(sw, "confirm", side_effect=confirm):
            if drift or restore:
                with self.assertRaises(ValueError):
                    sw.run(self.host, "deploy", "next", fixture.OTHER, 2)
            else:
                sw.run(self.host, "deploy", "next", fixture.OTHER, 2)
        if drift:
            self.assertEqual(altered, [file])
            self.assertNotIn("next", self.state()["jobs"])
            self.assertIn("pending", self.state())
            self.assertEqual(file.read_bytes(), old if drift == "live" and not restore else target)
            signals = self.host.route.call_count
            with self.assertRaises(ValueError):
                sw.run(self.host, "resume", "next")
            self.assertEqual(signals, self.host.route.call_count)
            file.write_bytes(old if restore or drift == "saved" else target)
            sw.run(self.host, "resume", "next")
            self.assertEqual(self.state()["jobs"]["next"]["status"], "restored")
        else:
            self.assertEqual(self.state()["jobs"]["next"]["status"], "restored" if restore else "promoted")


for initial in (False, True):
    for recovery in (False, True):
        for mutation in ("live", "saved", None):
            setattr(EpochTest, f"test_initial_{initial}_restore_{recovery}_{mutation}",
                    lambda self, a=initial, b=recovery, c=mutation: self.change(a, b, c))


class DeliveryTest(unittest.TestCase):
    setUp = fixture.SwitchTest.setUp
    first = fixture.SwitchTest.first
    approve = fixture.SwitchTest.approve
    state = fixture.SwitchTest.state

    def uncertain(self, initial, delay, failed=False, lost_restore=True):
        if not initial:
            self.first()
        self.approve("next", fixture.OTHER, 2)
        h = self.host
        h.container.return_value = "a" * 64
        h.route.side_effect = lambda data: rt.Runtime.route(h, data)
        h.stage_epoch.side_effect = lambda: rt.Runtime.stage_epoch(h)
        h.arm_epoch.side_effect = lambda: rt.Runtime.arm_epoch(h)
        h.check_epoch_file.side_effect = lambda *args: rt.Runtime.check_epoch_file(h, *args)
        h.verify_epoch.side_effect = lambda *args: rt.Runtime.verify_epoch(h, *args)
        clock = [0]
        deliveries = []
        observed = ["0" * 32]

        def tick(dt):
            clock[0] += dt
            for deadline, value in deliveries:
                if deadline <= clock[0]:
                    observed[0] = value

        def send(*_):
            n = len(deliveries)
            deliveries.append((delay + .1 * n if not failed or n != 1 else float("inf"), h.staged))
            if n == 0 or (n == 1 and lost_restore):
                raise OSError("ack lost")
            if n > 1:
                tick(1)

        h.docker.side_effect = send
        h.observed_epoch.side_effect = lambda: observed[0]
        with patch.object(sw.time, "sleep", side_effect=tick):
            with self.assertRaises(OSError):
                sw.run(h, "deploy", "next", fixture.OTHER, 2)
            if not lost_restore:
                self.assertGreaterEqual(clock[0], delay + .1)
                self.assertEqual(self.state()["jobs"]["next"]["signals"]["restore"], observed[0])
                self.assertEqual(len(deliveries), 2)
                return
            job = self.state()["pending"]
            self.assertEqual(job["phase"], "restoring")
            self.assertEqual(len(deliveries), 2)
            self.assertNotEqual(job["signals"]["forward"], job["signals"]["restore"])
            if failed or delay >= 2.75:
                with self.assertRaisesRegex(ValueError, "unsettled reload"):
                    sw.run(h, "resume", "next")
                self.assertEqual(len(deliveries), 2)
                self.assertEqual(self.state()["pending"]["phase"], "restoring")
            if failed:
                path = Path("approvals/next.json")
                doc = json.loads(path.read_bytes())
                doc["failedReload"] = job["signals"]["restore"]
                path.write_text(json.dumps(doc))
            sw.run(h, "resume", "next")
            sw.run(h, "resume", "next")
            self.assertEqual(len(deliveries), 3 if failed else 2)
            result = self.state()["jobs"]["next"]
            self.assertEqual(result["status"], "restored")
            self.assertEqual(result["signals"]["restore"], observed[0])
            if failed:
                self.assertEqual(result["failedSignals"], [job["signals"]["restore"]])

    def test_initial_forward_ack_only_lost(self):
        self.uncertain(True, 1.10, lost_restore=False)

    def test_blue_forward_ack_only_lost(self):
        self.uncertain(False, 1.10, lost_restore=False)

    def test_terminal_failure_requires_separate_evidence(self):
        self.uncertain(False, .18, True)


for initial in (False, True):
    for delay in (.18, 1.10, 2.75, 4.00):
        setattr(DeliveryTest, f"test_initial_{initial}_delay_{int(delay*100)}",
                    lambda self, a=initial, b=delay: self.uncertain(a, b))
