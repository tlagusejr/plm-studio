"""필수 검사 integration-gate는 나눈 작업이 모두 success일 때만 통과해야 한다. ci.yml에 적힌 확인 스크립트를 그대로 실행한다.

나눈 작업은 맡은 검증 명령을 건너뛰거나 실패를 무시하지 않고 실행해야 한다. 검증 단계의 run에는 정해진 명령만 한 줄에 하나씩 둔다.
CI의 Python에는 YAML 라이브러리가 없어 ci.yml이 쓰는 모양(블록 매핑, 단계 목록, |·> 문자열, 주석)만 직접 읽는다.
"""
import itertools
import json
import os
import re
import shutil
import subprocess
import textwrap
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
WORKFLOW = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
JOBS = dict(re.findall(r"^  ([\w-]+):\n((?:(?:    .*)?\n)+)", WORKFLOW.split("\njobs:\n", 1)[1] + "\n", re.M))
GATE = JOBS["integration-gate"]
RESULTS = ("success", "failure", "cancelled", "skipped")

FROZEN = [entry["commit"] for entry in json.loads((ROOT / "docs/pdm/migration-baselines.json").read_text(encoding="utf-8"))["baselines"]]
# CI의 --base는 동결 목록에 없는 a62b129와, 동결 목록의 8f974ba부터 끝까지다. 목록에 기준을 더하면 ci.yml에도 더한다.
BASES = ["a62b1291a1de1f081bf6b52a0f4458b26f96220b", *FROZEN[FROZEN.index("8f974bace9ad2842f960da4d4008bbf75dd177e3"):]]

SERVER = "python tools/gates/integration.py --stage integration --part server"
COMMANDS = {
    "build-test": ("python tools/gates/tests/test_integration.py -v", "python tools/gates/tests/test_ci_workflow.py -v", SERVER),
    "e2e": ("python tools/gates/integration.py --stage integration --part e2e",),
    "mysql": ("./gradlew :plm-app:testMysql",),
}
SKIP_STEP_KEYS = {"if", "shell", "continue-on-error"}
SKIP_JOB_KEYS = {"if", "needs", "defaults", "continue-on-error"}


def indent_of(line):
    return len(line) - len(line.lstrip(" "))


def mapping(lines, indent):
    """indent 칸의 키마다 (같은 줄의 값, 아래 줄들)을 모은다. 읽지 못하는 모양은 지나치지 않고 실패한다."""
    found, below = {}, []
    for line in lines:
        if line.strip() and not line.lstrip().startswith("#") and indent_of(line) <= indent:
            key = re.fullmatch(rf" {{{indent}}}([\w-]+):(?: +(.*))?", line)
            if not key:
                raise ValueError(f"ci.yml에서 읽지 못하는 줄: {line!r}")
            below = []
            found[key[1]] = (key[2] or "", below)
        else:
            below.append(line)
    return found


def script_lines(value, below):
    """단계의 run에서 셸이 실행하는 줄. 블록(|, >) 안의 #은 내용이고 밖의 #은 YAML 주석이다."""
    body = list(itertools.takewhile(lambda line: not line.strip() or indent_of(line) > 8, below))
    style = re.sub(r"(^|\s)#.*", "", value).strip()
    if re.fullmatch(r"[|>][+-]?", style):
        text = textwrap.dedent("\n".join(body))
        if style.startswith(">"):
            text = re.sub(r"(?<=.)\n(?=\S)", " ", text)
    else:
        # 따옴표 없는 값은 아래 줄까지 한 줄이다.
        text = " ".join(filter(None, (re.sub(r"(^|\s)#.*", "", part).strip() for part in (value, *body))))
    return [line.strip() for line in text.splitlines() if line.strip() and not line.strip().startswith("#")]


def steps_of(job):
    steps = []
    for line in job.get("steps", ("", []))[1]:
        if line.startswith("      - "):
            steps.append(["        " + line[8:]])
        elif steps:
            steps[-1].append(line)
    return [mapping(step, 8) for step in steps]


def command_of(line):
    """서버 게이트 줄에서는 --base 목록을 뗀다. 다른 줄은 그대로다."""
    return re.sub(rf"^({re.escape(SERVER)})(?: --base [0-9a-f]{{40}})*$", r"\1", line)


def problems(workflow):
    top = mapping(workflow.splitlines(), 0)
    jobs = mapping(top["jobs"][1], 2)
    found = ["workflow: defaults"] if "defaults" in top else []
    gate = mapping(jobs["integration-gate"][1], 4)
    found += [f"integration-gate: {key}" for key in sorted({"defaults", "continue-on-error"} & gate.keys())]
    found += [f"integration-gate: {key}" for step in steps_of(gate) for key in sorted(SKIP_STEP_KEYS & step.keys())]
    for name, commands in COMMANDS.items():
        job = mapping(jobs.get(name, ("", []))[1], 4)
        found += [f"{name}: {key}" for key in sorted(SKIP_JOB_KEYS & job.keys())]
        executed = []
        for step in steps_of(job):
            lines = script_lines(*step["run"]) if "run" in step else []
            if not lines or SKIP_STEP_KEYS & step.keys():
                continue
            disallowed = [line for line in lines if command_of(line) not in commands]
            # 다른 줄(set +e, exit 0 등)이 섞였거나 || true·허용되지 않은 옵션이 붙은 단계는 실행한 것으로 치지 않는다.
            if not disallowed:
                executed += lines
            elif any(command in line for line in lines for command in commands):
                found += [f"{name}: 허용되지 않은 줄/옵션 포함: {line}" for line in disallowed]
        found += [f"{name}: 실행하지 않음 {command}" for command in commands if command not in map(command_of, executed)]
        if SERVER in commands:
            given = {base for line in executed if command_of(line) == SERVER for base in re.findall(r"--base (\w+)", line)}
            found += [f"{name}: 빠진 --base {base}" for base in BASES if base not in given]
    return found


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


class VerificationCommandsTest(unittest.TestCase):
    """지금의 ci.yml은 통과하고, 검증을 하나씩 빼거나 약하게 만든 사본은 실패한다."""

    def edit(self, pattern, replacement, text=WORKFLOW):
        """주석이 아닌 곳을 바꾼 사본. 바뀐 것이 없으면 사본 확인이 헛돌므로 실패한다."""
        copy, count = re.subn(pattern, replacement, text, flags=re.M)
        self.assertTrue(count, pattern)
        return copy

    def edit_command(self, command, replacement):
        return self.edit(rf"^(?![ \t]*#)(.*?){re.escape(command)}", lambda match: match[1] + replacement)

    def commands(self):
        return [(job, command) for job, commands in COMMANDS.items() for command in commands]

    def test_current_workflow_passes(self):
        self.assertEqual([], problems(WORKFLOW))

    def test_each_command_is_required(self):
        for job, command in self.commands():
            removed = self.edit_command(command, "true")
            copies = {
                "삭제": removed,
                "YAML 주석에만 남음": f"{removed}\n# run: {command}\n",
                "run 안의 주석에만 남음": self.edit_command(command, f"true # {command}"),
                "|| true": self.edit_command(command, f"{command} || true"),
                "앞에 echo": self.edit_command(command, f"echo {command}"),
            }
            for label, copy in copies.items():
                with self.subTest(command=command, copy=label):
                    self.assertIn(f"{job}: 실행하지 않음 {command}", problems(copy))

    def test_each_base_is_required(self):
        for base in BASES:
            line = rf"^( *)--base {base}\n"
            expected = f"build-test: 빠진 --base {base}"
            with self.subTest(base=base, copy="삭제"):
                self.assertEqual([expected], problems(self.edit(line, "")))
            with self.subTest(base=base, copy="YAML 주석에만 남음"):
                self.assertEqual([expected], problems(f"# --base {base}\n" + self.edit(line, "")))
            with self.subTest(base=base, copy="run 안의 주석에만 남음"):
                self.assertIn(expected, problems(self.edit(line, rf"\1# --base {base}\n")))

    def test_verification_steps_cannot_be_skipped_or_ignore_failure(self):
        for job, command in (*self.commands(), ("integration-gate", 'echo "build-test=')):
            at = WORKFLOW.rindex("        run:", 0, WORKFLOW.index(command))
            for key in ("if: false", "continue-on-error: true", "shell: bash {0}"):
                with self.subTest(command=command, key=key):
                    copy = f"{WORKFLOW[:at]}        {key}\n{WORKFLOW[at:]}"
                    self.assertTrue(problems(copy))

    def test_jobs_cannot_be_skipped_or_ignore_failure(self):
        for job in COMMANDS:
            for key in ("if: false", "needs: [integration-gate]", "continue-on-error: true", "defaults:"):
                with self.subTest(job=job, key=key):
                    copy = self.edit(rf"^  {job}:\n", f"  {job}:\n    {key}\n")
                    self.assertIn(f"{job}: {key.split(':')[0]}", problems(copy))
        with self.subTest("workflow defaults"):
            self.assertIn("workflow: defaults", problems(self.edit(r"^jobs:\n", "defaults:\n  run:\n    shell: cat {0}\njobs:\n")))

    def test_extra_script_lines_cannot_hide_a_failure(self):
        first = "python tools/gates/tests/test_integration.py -v"
        mysql = "./gradlew :plm-app:testMysql"
        copies = {
            "set +e": ("build-test", first, self.edit(rf"^( +){re.escape(first)}$", rf"\1set +e\n\1{first}")),
            "exit 0": ("build-test", first, self.edit(rf"^( +){re.escape(first)}$", rf"\1exit 0\n\1{first}")),
            "다음 줄의 || true": ("mysql", mysql, self.edit(rf"^( +)run: {re.escape(mysql)}$", rf"\1run: {mysql}\n\1  || true")),
        }
        for label, (job, command, copy) in copies.items():
            with self.subTest(label):
                self.assertIn(f"{job}: 실행하지 않음 {command}", problems(copy))

    def test_disallowed_lines_and_options_report_specific_reason(self):
        first = "python tools/gates/tests/test_integration.py -v"
        e2e = "python tools/gates/integration.py --stage integration --part e2e"
        mysql = "./gradlew :plm-app:testMysql"
        cases = {
            "허용되지 않은 줄(set +e)": (
                "build-test",
                first,
                "set +e",
                self.edit(rf"^( +){re.escape(first)}$", rf"\1set +e\n\1{first}"),
            ),
            "허용되지 않은 줄(echo)": (
                "build-test",
                first,
                "echo debug",
                self.edit(rf"^( +){re.escape(first)}$", rf"\1echo debug\n\1{first}"),
            ),
            "허용되지 않은 옵션(--info)": (
                "mysql",
                mysql,
                f"{mysql} --info",
                self.edit(rf"^( +)run: {re.escape(mysql)}$", rf"\1run: {mysql} --info"),
            ),
            "e2e 명령에 허용되지 않은 옵션(--base)": (
                "e2e",
                e2e,
                f"{e2e} --base {'0' * 40}",
                self.edit(rf"^( +)run: {re.escape(e2e)}$", rf"\1run: {e2e} --base {'0' * 40}"),
            ),
        }
        for label, (job, command, offending, copy) in cases.items():
            with self.subTest(label):
                found = problems(copy)
                self.assertIn(f"{job}: 실행하지 않음 {command}", found)
                self.assertIn(f"{job}: 허용되지 않은 줄/옵션 포함: {offending}", found)

    def test_gradle_cache_excludes_nested_lock_and_gc_properties(self):
        paths = re.findall(r"^          path: \|\n((?:            .+\n)+)", WORKFLOW, re.M)
        self.assertEqual(3, len(paths))
        for block in paths:
            entries = [line.strip() for line in block.splitlines()]
            self.assertNotIn("~/.gradle/caches/modules-2", entries)
            self.assertIn("~/.gradle/caches/modules-2/*/*", entries)
            self.assertIn("!~/.gradle/caches/modules-2/**/*.lock", entries)
            self.assertIn("!~/.gradle/caches/modules-2/**/gc.properties", entries)

    def test_log_tails_do_not_repeat_annotations(self):
        """실행기가 이미 보여 준 ::error 줄을 로그 끝부분이 다시 알리지 않게 명령 처리를 멈춘다."""
        for name in ("build-test", "e2e"):
            with self.subTest(name):
                job = mapping(mapping(WORKFLOW.split("\njobs:\n", 1)[1].splitlines(), 2)[name][1], 4)
                scripts = [script_lines(*step["run"]) for step in steps_of(job) if "run" in step]
                script = next(lines for lines in scripts if any("tail -n" in line for line in lines))
                order = [script.index(line) for line in ('echo "::stop-commands::$token"', 'tail -n 200 "$log"', 'echo "::$token::"')]
                self.assertEqual(sorted(order), order)

    def test_harmless_changes_pass(self):
        copies = {
            "액션 버전": self.edit(r"(uses: [\w/-]+)@[0-9a-f]{40} # v[\d.]+$", rf"\1@{'0' * 40} # v99.0.0"),
            "단계 이름": self.edit(r"^(      - name: ).+$", r"\1다른 이름"),
            "기준 추가": self.edit(rf"^( *)(--base {BASES[-1]})$", rf"\1\2\n\1--base {'0' * 40}"),
        }
        for label, copy in copies.items():
            with self.subTest(label):
                self.assertEqual([], problems(copy))


if __name__ == "__main__":
    unittest.main()
