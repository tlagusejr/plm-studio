"""정상 결과는 통과하고, 누락·오래된 결과·실패·스킵·하한 미달은 각각 실패해야 한다."""
import copy
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import verify_results as gate  # noqa: E402

BASELINE = {"stages": {
    "wave1": {"junit": {"pdm": 2}, "vitest": 2, "e2e": 1, "e2eRequired": False, "requiredCases": False},
    "integration": {"junit": {"pdm": 2}, "vitest": 2, "e2e": 1, "e2eRequired": True, "requiredCases": True},
}}
FROZEN = {"groups": [{"name": "phase1", "junit": ["a.T.one"], "vitest": ["tests/a.test.tsx :: g one"], "e2e": ["f.spec.ts :: Flows > Flow 1"]}]}
CASES = {"cases": [{"id": "BOM-01", "owner": "A", "layer": "junit", "case": "순환"}, {"id": "E2E-01", "owner": "C", "layer": "e2e", "case": "흐름"}]}


class VerifyResultsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="plm-results-", ignore_cleanup_errors=True)
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name)
        self.git("init", "-q")
        self.commit()
        self.json("docs/pdm/results-baseline.json", BASELINE)
        self.json("docs/pdm/frozen-tests.json", FROZEN)
        self.json("docs/pdm/required-cases.json", CASES)
        self.run_dir = self.repo / "run"
        gate.start(self.repo, self.run_dir)
        self.now = time.time()
        self.cases = {"one": "", "BOM-01 cycle()": ""}
        self.vitest = {"startTime": self.now * 1000, "success": True, "numTotalTests": 2, "testResults": [{
            "name": "C:/x/frontend/tests/a.test.tsx", "status": "passed",
            "assertionResults": [{"status": "passed", "fullName": "g one"}, {"status": "passed", "fullName": "g two"}]}]}

        def spec(title):
            return {"file": "f.spec.ts", "title": title, "tests": [{"status": "expected", "expectedStatus": "passed", "results": [{"status": "passed"}]}]}

        self.e2e = {
            "stats": {"startTime": self.iso(self.now) + "Z", "expected": 2, "unexpected": 0, "flaky": 0, "skipped": 0}, "errors": [],
            "suites": [{"title": "f.spec.ts", "specs": [], "suites": [{"title": "Flows", "specs": [spec("Flow 1"), spec("E2E-01 flow")]}]}]}
        self.publish()

    def git(self, *args):
        subprocess.run(["git", "-C", str(self.repo), "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", *args], check=True, capture_output=True)

    def commit(self):
        self.git("commit", "-q", "--allow-empty", "-m", "x")

    @staticmethod
    def iso(seconds):
        return datetime.fromtimestamp(seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3]

    def json(self, path, data):
        file = self.repo / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(json.dumps(data), encoding="utf-8")

    def publish(self, stamp=None):
        self.xml = self.repo / "pdm/build/test-results/test/TEST-a.T.xml"
        self.xml.parent.mkdir(parents=True, exist_ok=True)
        body = "".join(f'<testcase classname="a.T" name="{name}">{inner}</testcase>' for name, inner in self.cases.items())
        broken = sum("<failure" in inner for inner in self.cases.values())
        self.xml.write_text(
            f'<testsuite name="a.T" tests="{len(self.cases)}" skipped="0" failures="{broken}" errors="0" timestamp="{self.iso(stamp or self.now)}Z">{body}</testsuite>',
            encoding="utf-8")
        self.json("run/vitest.json", self.vitest)
        self.json("run/e2e.json", self.e2e)

    def problems(self, stage="integration", e2e=False):
        return "\n".join(gate.verify(self.repo, self.run_dir, stage, e2e)[1])

    def fails(self, *expected, stage="integration"):
        text = self.problems(stage)
        for part in expected:
            self.assertIn(part, text)

    def test_complete_results_pass(self):
        counts, problems = gate.verify(self.repo, self.run_dir, "integration", False)
        self.assertEqual([], problems)
        self.assertEqual({"run": 2, "passed": 2, "failed": 0, "skipped": 0}, counts["backend"])
        self.assertEqual(2, counts["e2e"]["run"])

    def test_command_line_exit_codes(self):
        def command():
            return subprocess.run([sys.executable, "-X", "utf8", gate.__file__, "verify", "--repo", str(self.repo), "--run", str(self.run_dir)], capture_output=True).returncode

        self.assertEqual(0, command())
        (self.run_dir / "e2e.json").unlink()
        self.assertEqual(1, command())

    def test_wave1_does_not_need_e2e_or_new_cases(self):
        (self.run_dir / "e2e.json").unlink()
        self.cases = {"one": "", "other": ""}
        self.publish()
        (self.run_dir / "e2e.json").unlink()
        self.assertEqual("", self.problems("wave1"))
        self.assertIn("Playwright JSON이 없습니다", self.problems("wave1", e2e=True))

    def test_each_missing_report_fails(self):
        for file, message in ((self.xml, "JUnit XML이 없습니다"), (self.run_dir / "vitest.json", "Vitest JSON이 없습니다"), (self.run_dir / "e2e.json", "Playwright JSON이 없습니다")):
            with self.subTest(message):
                file.unlink()
                self.fails(message)
                self.publish()
        (self.run_dir / "started.json").unlink()
        self.fails("실행 표시가 없습니다")

    def test_stale_files_and_stale_contents_fail(self):
        for file in (self.xml, self.run_dir / "vitest.json", self.run_dir / "e2e.json"):
            with self.subTest(file.name):
                os.utime(file, (self.now - 60, self.now - 60))
                self.fails(f"이번 실행의 파일이 아닙니다(오래된 결과): {file}")
                self.publish()
        # 오래된 결과를 복사해 파일 시각만 새로워진 경우.
        self.vitest["startTime"] -= 60_000
        self.e2e["stats"]["startTime"] = self.iso(self.now - 60) + "Z"
        self.publish(stamp=self.now - 60)
        self.assertEqual(3, self.problems().count("기록 시각이 아닙니다"))

    def test_head_change_after_start_fails(self):
        self.commit()
        self.fails("HEAD가 바뀌었습니다")

    def test_failure_and_skip_fail_in_every_layer(self):
        self.cases = {"one": "", "BOM-01 cycle()": "", "bad": "<failure/>", "off": "<skipped/>"}
        cases = self.vitest["testResults"][0]["assertionResults"]
        cases += [{"status": "failed", "fullName": "v bad"}, {"status": "pending", "fullName": "v off"}, {"status": "todo", "fullName": "v todo"}]
        self.vitest.update(numTotalTests=5, success=False)
        specs = self.e2e["suites"][0]["suites"][0]["specs"]
        for title, status, expected, results in (
            ("bad", "unexpected", "passed", ["failed"]), ("retry", "flaky", "passed", ["failed", "passed"]),
            ("known failure", "expected", "failed", ["failed"]), ("off", "skipped", "skipped", ["skipped"]),
        ):
            spec = copy.deepcopy(specs[0])
            spec.update(title=title, tests=[{"status": status, "expectedStatus": expected, "results": [{"status": r} for r in results]}])
            specs.append(spec)
        self.publish()
        self.fails(
            "[junit:pdm] 실패: a.T.bad", "[junit:pdm] 스킵: a.T.off", "[vitest] 실패: tests/a.test.tsx :: v bad", "[vitest] 스킵: tests/a.test.tsx :: v off",
            "v todo", "[e2e] 실패: f.spec.ts :: Flows > bad", "실패: f.spec.ts :: Flows > retry", "실패: f.spec.ts :: Flows > known failure", "[e2e] 스킵: f.spec.ts :: Flows > off")

    def test_below_floor_fails(self):
        self.cases = {"one": ""}
        self.vitest["testResults"][0]["assertionResults"].pop()
        self.vitest["numTotalTests"] = 1
        self.e2e.update(suites=[], stats={**self.e2e["stats"], "expected": 0})
        self.publish()
        self.fails("[junit:pdm] 성공 1 < 하한 2", "[vitest] 성공 1 < 하한 2", "[e2e] 성공 0 < 하한 1")

    def test_split_layers_judge_only_their_own_results(self):
        (self.run_dir / "e2e.json").unlink()
        self.assertEqual([], gate.verify(self.repo, self.run_dir, "integration", False, ("junit", "vitest"))[1])
        self.publish()
        (self.run_dir / "vitest.json").unlink()
        self.xml.unlink()
        counts, problems = gate.verify(self.repo, self.run_dir, "integration", False, ("e2e",))
        self.assertEqual([], problems)
        self.assertEqual(["e2e"], list(counts))

    def test_split_layers_keep_every_check(self):
        """나눈 작업의 문제를 합치면 한 번에 판정한 문제와 같아야 한다."""
        self.cases = {"renamed": ""}
        self.vitest["testResults"][0]["assertionResults"] = [{"status": "passed", "fullName": "other"}]
        self.vitest["numTotalTests"] = 1
        self.e2e.update(suites=[], stats={**self.e2e["stats"], "expected": 0})
        self.publish()
        whole = gate.verify(self.repo, self.run_dir, "integration", False)[1]
        split = [p for layers in (("junit", "vitest"), ("e2e",)) for p in gate.verify(self.repo, self.run_dir, "integration", False, layers)[1]]
        self.assertTrue(any("E2E-01" in p for p in whole))
        self.assertEqual(sorted(whole), sorted(split))

    def test_removed_frozen_test_fails_even_above_floor(self):
        self.cases = {"renamed": "", "BOM-01 cycle()": "", "more": ""}
        self.publish()
        self.fails("[phase1/junit] 고정된 테스트가 성공하지 않았습니다: a.T.one")

    def test_required_case_needs_its_exact_id(self):
        self.cases = {"one": "", "BOM-011 other": "", "XBOM-01 other": ""}
        self.publish()
        self.fails("[필수/A/junit] BOM-01 성공 결과 없음")

    def test_load_errors_and_broken_reports_fail(self):
        self.e2e["errors"] = [{"message": "boom"}]
        self.vitest["testResults"].append({"name": "x/frontend/tests/b.test.tsx", "status": "failed", "assertionResults": []})
        self.publish()
        self.fails("Playwright 실행 오류 1건", "사례가 없는 Vitest 파일: tests/b.test.tsx")
        self.xml.write_text("<testsuite", encoding="utf-8")
        (self.run_dir / "vitest.json").write_text("{", encoding="utf-8")
        self.fails("JUnit XML을 읽을 수 없습니다", "Vitest JSON을 읽을 수 없습니다")

    def command(self, *args, actions="true"):
        env = {**os.environ, "GITHUB_ACTIONS": actions}
        done = subprocess.run([sys.executable, "-X", "utf8", gate.__file__, *args, "--repo", str(self.repo)], capture_output=True, text=True, encoding="utf-8", env=env)
        return done.returncode, [line for line in done.stdout.splitlines() if line.startswith("::")]

    def test_failed_server_tests_become_annotations_only_in_github_actions(self):
        verify = ("verify", "--run", str(self.run_dir))
        self.assertEqual((0, []), self.command(*verify))
        self.cases |= {"100% bad()": "<failure/>", "off": "<skipped/>"}
        self.publish()
        self.assertEqual((1, ["::error title=서버 테스트 실패::a.T.100%25 bad()"]), self.command(*verify))
        self.assertEqual((1, []), self.command(*verify, actions=""))

    def test_annotations_stop_at_ten_and_say_how_many_are_left(self):
        self.cases |= {f"bad{i:02}": "<failure/>" for i in range(12)}
        self.publish()
        lines = self.command("verify", "--run", str(self.run_dir))[1]
        self.assertEqual(10, len(lines))
        self.assertTrue(lines[0].endswith("a.T.bad00"))
        self.assertTrue(lines[-1].endswith("a.T.bad09 외 2건"))

    def test_annotate_reads_one_result_folder_without_a_run(self):
        self.cases |= {"bad": "<failure/>"}
        self.publish()
        self.assertEqual((0, ["::error title=서버 테스트 실패::a.T.bad"]), self.command("annotate", "--junit", str(self.xml.parent)))
        self.assertEqual((0, []), self.command("annotate", "--junit", str(self.repo / "none")))


if __name__ == "__main__":
    unittest.main()
