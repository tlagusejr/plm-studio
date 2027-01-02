"""실행기의 단계 구성. 옵션이 없으면 전체를 정해진 순서로 실행하고, --part 두 개를 합치면 빠지는 단계가 없어야 한다."""
import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import integration  # noqa: E402

BASES = ["--base", "aaa", "--base", "bbb"]


class IntegrationRunnerTest(unittest.TestCase):
    def run_gate(self, *argv, fail=()):
        temp = tempfile.TemporaryDirectory(prefix="plm-runner-")
        self.addCleanup(temp.cleanup)
        repo = Path(temp.name)
        calls, summary = [], {}

        class FakeRunner:
            def __init__(self, run):
                run.mkdir(parents=True)
                self.run_dir, self.steps = run, []
                summary["file"] = run / "summary.json"

            def step(self, name, command, cwd=None, env=None):
                calls.append((name, [str(c) for c in command]))
                if name == "results-gate":
                    (self.run_dir / "results-gate.log").write_text("", encoding="utf-8")
                return name not in fail

        def end_to_end(runner):
            calls.append(("e2e", []))
            return "e2e" not in fail

        clean = subprocess.CompletedProcess([], 0, stdout="")
        out = io.StringIO()
        with mock.patch.multiple(integration, REPO=repo, FRONTEND=repo / "frontend", NPM="npm", NODE="node", Runner=FakeRunner, end_to_end=end_to_end), \
                mock.patch.object(integration.verify_results, "start"), \
                mock.patch.object(integration.verify_results, "head_of", return_value="0" * 40), \
                mock.patch.object(integration.subprocess, "run", return_value=clean), \
                mock.patch.object(sys, "argv", ["integration.py", *argv]), \
                contextlib.redirect_stdout(out):
            code = integration.main()
        self.last_stdout = out.getvalue()
        return code, calls, json.loads(summary["file"].read_text(encoding="utf-8"))

    @staticmethod
    def names(calls):
        return [name for name, _ in calls]

    def assert_order(self, calls, *chain):
        names = self.names(calls)
        positions = [names.index(name) for name in chain]
        self.assertEqual(sorted(positions), positions, names)

    def test_full_run_keeps_every_step_in_order(self):
        code, calls, summary = self.run_gate("--stage", "integration", *BASES)
        self.assertEqual(0, code)
        names = self.names(calls)
        self.assertEqual(sorted(["migration-gate", "fixtures-migration_gate", "fixtures-verify_results", "gradle", "npm-ci", "vitest", "frontend-build", "e2e", "results-gate"]), sorted(names))
        self.assertEqual(["migration-gate"], names[:1])
        self.assertEqual(["e2e", "results-gate"], names[-2:])
        self.assert_order(calls, "npm-ci", "vitest", "frontend-build")
        commands = dict(calls)
        self.assertEqual(BASES, commands["migration-gate"][-4:])
        self.assertEqual(["clean", "check", ":plm-app:bootJar", "--warning-mode", "all"], commands["gradle"][1:])
        self.assertEqual(["--stage", "integration", "--e2e"], commands["results-gate"][-3:])
        self.assertEqual({"stage", "head", "dirty", "ok", "e2e", "mysql", "steps"}, set(summary))

    def test_wave1_run_skips_e2e(self):
        code, calls, _ = self.run_gate("--stage", "wave1")
        self.assertEqual(0, code)
        self.assertNotIn("e2e", self.names(calls))
        self.assertEqual(["--stage", "wave1"], dict(calls)["results-gate"][-2:])

    def test_full_run_failure_skips_e2e_but_still_judges_results(self):
        for step in ("migration-gate", "gradle", "vitest", "fixtures-verify_results"):
            with self.subTest(step):
                code, calls, _ = self.run_gate("--stage", "integration", fail=(step,))
                self.assertEqual(1, code)
                self.assertNotIn("e2e", self.names(calls))
                self.assertEqual("results-gate", self.names(calls)[-1])

    def test_parts_together_cover_the_full_run(self):
        _, full, _ = self.run_gate("--stage", "integration", *BASES)
        _, server, _ = self.run_gate("--stage", "integration", "--part", "server", *BASES)
        _, e2e, _ = self.run_gate("--stage", "integration", "--part", "e2e")
        self.assertEqual(set(self.names(full)), set(self.names(server)) | set(self.names(e2e)))
        self.assertEqual(set(self.names(full)) - {"e2e"}, set(self.names(server)))
        # 서버 쪽 명령은 결과 판정 대상만 빼고 전체 실행과 같다.
        for name in set(self.names(server)) - {"results-gate", "vitest"}:
            self.assertEqual(dict(full)[name][1:], dict(server)[name][1:], name)
        self.assertEqual(["--layers", "junit", "vitest"], dict(server)["results-gate"][-3:])
        self.assertEqual(sorted(["gradle", "npm-ci", "frontend-build", "e2e", "results-gate"]), sorted(self.names(e2e)))
        self.assertEqual(["clean", ":plm-app:bootJar", "--warning-mode", "all"], dict(e2e)["gradle"][1:])
        self.assertEqual(["--layers", "e2e"], dict(e2e)["results-gate"][-2:])
        layers = [layer for part in integration.PART_LAYERS.values() for layer in part]
        self.assertEqual(sorted(integration.verify_results.LAYERS), sorted(layers))

    def test_part_failures_fail_the_part(self):
        for part, step in (("server", "gradle"), ("server", "migration-gate"), ("e2e", "gradle"), ("e2e", "frontend-build"), ("e2e", "e2e"), ("e2e", "results-gate")):
            with self.subTest(f"{part}:{step}"):
                self.assertEqual(1, self.run_gate("--stage", "integration", "--part", part, fail=(step,))[0])

    def test_part_is_only_for_the_integration_stage(self):
        for argv in (("--stage", "wave1", "--part", "server"), ("--stage", "integration", "--part", "e2e", "--e2e")):
            with self.subTest(argv), contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                self.run_gate(*argv)

    def test_e2e_part_rejects_base(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as raised:
            self.run_gate("--stage", "integration", "--part", "e2e", *BASES)
        self.assertEqual(2, raised.exception.code)
        self.assertIn("--base", err.getvalue())
        self.assertIn("--part e2e", err.getvalue())

    def test_summary_line_includes_part_only_for_partial_runs(self):
        self.run_gate("--stage", "integration", *BASES)
        full_line = self.last_stdout.strip().splitlines()[-1]
        self.assertIn("통과 · integration · ", full_line)
        self.assertNotIn("part=", full_line)

        for part, extra in (("server", BASES), ("e2e", [])):
            with self.subTest(part=part):
                code, _, summary = self.run_gate("--stage", "integration", "--part", part, *extra)
                self.assertEqual(0, code)
                self.assertEqual(part, summary["part"])
                line = self.last_stdout.strip().splitlines()[-1]
                self.assertIn(f"통과 · integration · part={part} · ", line)

        code, _, _ = self.run_gate("--stage", "integration", "--part", "e2e", fail=("e2e",))
        self.assertEqual(1, code)
        self.assertIn("실패 · integration · part=e2e · ", self.last_stdout.strip().splitlines()[-1])

    def test_github_actions_adds_annotation_reporters(self):
        for actions, expected in (("true", ["--reporter=default", "--reporter=json", "--reporter=github-actions"]), ("", ["--reporter=default", "--reporter=json"])):
            with self.subTest(actions), mock.patch.dict(os.environ, {"GITHUB_ACTIONS": actions}):
                _, calls, _ = self.run_gate("--stage", "integration", "--part", "server")
                self.assertEqual(expected, [c for c in dict(calls)["vitest"] if c.startswith("--reporter")])
                self.assertEqual("list,json,github" if actions else "list,json", integration.playwright_reporters())

    def test_failed_browser_and_screen_tests_are_shown_as_annotations(self):
        """로그 파일에만 남는 ::error 줄을 작업 출력으로 옮긴다. 판정 단계의 출력은 main이 그대로 보여 주므로 옮기지 않는다."""
        script = "import sys; [print(f'::error title=t::{i}') for i in range(12)]; print('::notice::n'); sys.exit(int(sys.argv[1]))"

        def shown(name, code=1, actions="true"):
            with tempfile.TemporaryDirectory() as folder, mock.patch.dict(os.environ, {"GITHUB_ACTIONS": actions}), \
                    contextlib.redirect_stdout(io.StringIO()) as out:
                integration.Runner(Path(folder)).step(name, [sys.executable, "-c", script, code], folder)
            return [line for line in out.getvalue().splitlines() if line.startswith("::")]

        self.assertEqual([f"::error title=t::{i}" for i in range(10)], shown("e2e"))
        self.assertEqual([f"::error title=t::{i}" for i in range(5)], shown("vitest"))
        for quiet in (shown("e2e", code=0), shown("e2e", actions=""), shown("results-gate")):
            self.assertEqual([], quiet)


if __name__ == "__main__":
    unittest.main()
