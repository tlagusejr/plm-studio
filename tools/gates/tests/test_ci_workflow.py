"""필수 검사 integration-gate는 나눈 작업이 모두 success일 때만 통과해야 한다. ci.yml에 적힌 확인 스크립트를 그대로 실행한다."""
import itertools
import os
import re
import shutil
import subprocess
import textwrap
import unittest
from pathlib import Path

WORKFLOW = (Path(__file__).resolve().parents[3] / ".github/workflows/ci.yml").read_text(encoding="utf-8")
JOBS = dict(re.findall(r"^  ([\w-]+):\n((?:(?:    .*)?\n)+)", WORKFLOW.split("\njobs:\n", 1)[1] + "\n", re.M))
GATE = JOBS["integration-gate"]
RESULTS = ("success", "failure", "cancelled", "skipped")


class IntegrationGateJobTest(unittest.TestCase):
    def test_waits_for_every_split_job_and_always_runs(self):
        needs = re.search(r"^    needs: \[(.+)\]$", GATE, re.M).group(1).split(", ")
        self.assertEqual(sorted(set(JOBS) - {"integration-gate", "mysql"}), sorted(needs))
        self.assertRegex(GATE, r"(?m)^    if: always\(\)$")
        self.assertEqual(sorted(needs), sorted(re.findall(r"\$\{\{ needs\.([\w-]+)\.result \}\}", GATE)))
        self.assertNotIn("continue-on-error", WORKFLOW)

    @unittest.skipIf(os.name == "nt" or not shutil.which("bash"), "CI의 bash 스크립트다")
    def test_only_all_success_passes(self):
        variables = re.findall(r"^          (\w+): \$\{\{ needs\.", GATE, re.M)
        script = textwrap.dedent(GATE.split("        run: |\n", 1)[1])
        for results in itertools.product((*RESULTS, ""), repeat=len(variables)):
            with self.subTest(results):
                code = subprocess.run(["bash", "-e", "-c", script], env={**os.environ, **dict(zip(variables, results))}, capture_output=True).returncode
                self.assertEqual(all(r == "success" for r in results), code == 0)


if __name__ == "__main__":
    unittest.main()
