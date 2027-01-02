"""테스트 결과 게이트. 이번 실행이 남긴 JUnit XML, Vitest JSON, Playwright JSON만 인정한다.

    python tools/gates/verify_results.py start --run .local/gates/run
    ... 테스트 실행 ...
    python tools/gates/verify_results.py verify --run .local/gates/run --stage wave1|integration [--e2e]
    python tools/gates/verify_results.py annotate --junit <JUnit XML 폴더>   # 판정 없이 실패 이름만 알린다

`--layers`는 CI가 작업을 나눌 때 그 작업이 만든 결과만 판정한다. 나눈 작업의 층을 합치면 전체여야 한다.

결과 위치: <module>/build/test-results/test, <run>/vitest.json, <run>/e2e.json.
GitHub Actions에서는 실패한 서버 테스트의 이름을 로그인 없이도 보이는 주석(::error)으로 남긴다.
기준: docs/pdm/results-baseline.json(하한), frozen-tests.json(계속 성공해야 하는 이름), required-cases.json(신규 필수 사례).
종료 코드: 0 통과, 1 위반. MySQL 8.0 실런타임은 검증하지 않는다.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

LAYERS = ("junit", "vitest", "e2e")
MAX_ANNOTATIONS = 10  # GitHub가 한 단계에서 보여 주는 오류 주석의 한도와 같다.
CLOCK_SLACK = 2.0  # 초 단위 파일 시각과 시계 반올림만 흡수한다.


def head_of(repo):
    return subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()


def iso_seconds(text):
    value = datetime.fromisoformat(text.replace("Z", "+00:00"))
    return (value if value.tzinfo else value.replace(tzinfo=timezone.utc)).timestamp()


class Report:
    def __init__(self):
        self.passed, self.failed, self.skipped, self.problems = [], [], [], []

    def add(self, kind, name):
        getattr(self, kind).append(name)

    @property
    def counts(self):
        return {"run": len(self.passed) + len(self.failed), "passed": len(self.passed), "failed": len(self.failed), "skipped": len(self.skipped)}


def fresh(report, file, started, inner):
    if not started - CLOCK_SLACK <= file.stat().st_mtime <= time.time() + CLOCK_SLACK:
        report.problems.append(f"이번 실행의 파일이 아닙니다(오래된 결과): {file}")
    if inner is None or not started - CLOCK_SLACK <= inner <= time.time() + CLOCK_SLACK:
        report.problems.append(f"이번 실행의 기록 시각이 아닙니다(오래된 결과): {file}")


def read_junit(folder, started):
    report = Report()
    files = sorted(folder.glob("TEST-*.xml")) if folder.is_dir() else []
    if not files:
        report.problems.append(f"JUnit XML이 없습니다: {folder}")
    for file in files:
        try:
            suite = ET.parse(file).getroot()
            stamp = suite.get("timestamp")
            fresh(report, file, started, iso_seconds(stamp) if stamp else None)
            cases = suite.findall("testcase")
            for case in cases:
                kinds = {child.tag for child in case}
                kind = "failed" if kinds & {"failure", "error"} else "skipped" if "skipped" in kinds else "passed"
                report.add(kind, f"{case.get('classname')}.{case.get('name')}")
            if len(cases) != int(suite.get("tests")):
                report.problems.append(f"JUnit 집계와 사례 수가 다릅니다: {file}")
            if not cases:
                report.problems.append(f"사례가 없는 JUnit XML: {file}")
            broken = int(suite.get("failures")) + int(suite.get("errors"))
            if broken and not report.failed:
                report.problems.append(f"JUnit 집계에 실패·오류 {broken}건: {file}")
        except (ET.ParseError, TypeError, ValueError) as error:
            report.problems.append(f"JUnit XML을 읽을 수 없습니다: {file} ({error})")
    return report


def read_json(report, file, label):
    if not file.is_file():
        report.problems.append(f"{label} JSON이 없습니다: {file}")
        return None
    try:
        return json.loads(file.read_text(encoding="utf-8-sig"))
    except ValueError as error:
        report.problems.append(f"{label} JSON을 읽을 수 없습니다: {file} ({error})")
        return None


def read_vitest(file, started):
    report = Report()
    data = read_json(report, file, "Vitest")
    if data is None:
        return report
    try:
        fresh(report, file, started, data["startTime"] / 1000)
        for suite in data["testResults"]:
            name = suite["name"].replace("\\", "/").rpartition("/frontend/")[2]
            for case in suite["assertionResults"]:
                kind = {"passed": "passed", "failed": "failed"}.get(case["status"], "skipped")
                report.add(kind, f"{name} :: {case['fullName'].strip()}")
            if suite["status"] != "passed" or not suite["assertionResults"]:
                report.problems.append(f"성공하지 않았거나 사례가 없는 Vitest 파일: {name}")
        if data["success"] is not True:
            report.problems.append("Vitest 전체 결과가 성공이 아닙니다.")
        if data["numTotalTests"] != sum(len(s["assertionResults"]) for s in data["testResults"]):
            report.problems.append("Vitest 집계와 사례 수가 다릅니다.")
    except (KeyError, TypeError, AttributeError) as error:
        report.problems.append(f"Vitest JSON 형식이 다릅니다: {file} ({error!r})")
    return report


def read_playwright(file, started):
    report = Report()
    data = read_json(report, file, "Playwright")
    if data is None:
        return report

    def visit(suite, titles):
        for spec in suite.get("specs", []):
            name = " > ".join([f"{spec['file']} ::", *titles, spec["title"]]).replace(":: > ", ":: ")
            for test in spec["tests"]:
                results = test["results"]
                if not results or test["status"] == "skipped":
                    report.add("skipped", name)
                # test.fail()의 예상된 실패와 재시도 뒤 성공은 성공으로 세지 않는다.
                elif test["status"] == "expected" and test["expectedStatus"] == "passed" and [r["status"] for r in results] == ["passed"]:
                    report.add("passed", name)
                else:
                    report.add("failed", name)
        for child in suite.get("suites", []):
            visit(child, [*titles, child["title"]])

    try:
        fresh(report, file, started, iso_seconds(data["stats"]["startTime"]))
        for suite in data["suites"]:
            visit(suite, [])
        if data["errors"]:
            report.problems.append(f"Playwright 실행 오류 {len(data['errors'])}건")
        stats = data["stats"]
        if stats["expected"] + stats["unexpected"] + stats["flaky"] + stats["skipped"] != len(report.passed) + len(report.failed) + len(report.skipped):
            report.problems.append("Playwright 집계와 사례 수가 다릅니다.")
    except (KeyError, TypeError, ValueError) as error:
        report.problems.append(f"Playwright JSON 형식이 다릅니다: {file} ({error!r})")
    return report


def load(repo, name):
    return json.loads((repo / "docs/pdm" / name).read_text(encoding="utf-8"))


def verify(repo, run, stage, e2e, layers=None):
    repo, run = Path(repo), Path(run)
    marker = run / "started.json"
    if not marker.is_file():
        return {}, [f"실행 표시가 없습니다. 먼저 start를 실행하세요: {marker}"]
    start = json.loads(marker.read_text(encoding="utf-8"))
    problems = []
    if start["head"] != head_of(repo):
        problems.append("실행을 시작한 뒤 HEAD가 바뀌었습니다. 다시 실행하세요.")
    baseline = load(repo, "results-baseline.json")["stages"][stage]
    started = start["startedAt"]
    if layers is None:
        layers = [layer for layer in LAYERS if layer != "e2e" or e2e or baseline["e2eRequired"]]

    reports = {}
    if "junit" in layers:
        reports = {f"junit:{module}": read_junit(repo / module / "build/test-results/test", started) for module in baseline["junit"]}
    if "vitest" in layers:
        reports["vitest"] = read_vitest(run / "vitest.json", started)
    if "e2e" in layers:
        reports["e2e"] = read_playwright(run / "e2e.json", started)

    passed = {layer: [] for layer in LAYERS}
    for name, report in reports.items():
        layer, _, module = name.partition(":")
        passed[layer] += report.passed
        floor = baseline[layer][module] if module else baseline[layer]
        problems += [f"[{name}] {p}" for p in report.problems]
        problems += [f"[{name}] 실패: {case}" for case in report.failed]
        problems += [f"[{name}] 스킵: {case}" for case in report.skipped]
        if len(report.passed) < floor:
            problems.append(f"[{name}] 성공 {len(report.passed)} < 하한 {floor}")

    active = [layer for layer in LAYERS if layer in layers]
    for group in load(repo, "frozen-tests.json")["groups"]:
        for layer in active:
            missing = sorted(set(group.get(layer, [])) - set(passed[layer]))
            problems += [f"[{group['name']}/{layer}] 고정된 테스트가 성공하지 않았습니다: {case}" for case in missing]
    if baseline["requiredCases"]:
        for case in load(repo, "required-cases.json")["cases"]:
            if case["layer"] not in active and case["layer"] in LAYERS:
                continue
            pattern = re.compile(rf"(?<![A-Z0-9-]){re.escape(case['id'])}(?![0-9A-Z-])")
            if not any(pattern.search(name) for name in passed[case["layer"]]):
                problems.append(f"[필수/{case['owner']}/{case['layer']}] {case['id']} 성공 결과 없음: {case['case']}")
    counts = {name: report.counts for name, report in reports.items()}
    if "junit" in layers:
        counts["backend"] = {key: sum(c[key] for n, c in counts.items() if n.startswith("junit:")) for key in ("run", "passed", "failed", "skipped")}
    return counts, problems


def annotate(failed):
    """GitHub Actions에서만 실패한 서버 테스트 이름을 주석으로 출력한다."""
    if os.environ.get("GITHUB_ACTIONS") != "true":
        return
    for index, name in enumerate(failed[:MAX_ANNOTATIONS], 1):
        rest = f" 외 {len(failed) - index}건" if index == MAX_ANNOTATIONS < len(failed) else ""
        text = f"{name}{rest}".replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
        print(f"::error title=서버 테스트 실패::{text}")


def start(repo, run):
    run = Path(run)
    run.mkdir(parents=True, exist_ok=True)
    for name in ("vitest.json", "e2e.json"):
        (run / name).unlink(missing_ok=True)
    (run / "started.json").write_text(json.dumps({"startedAt": time.time(), "head": head_of(repo)}), encoding="utf-8")


def main(argv=None):
    parser = argparse.ArgumentParser(description="테스트 결과 게이트")
    parser.add_argument("command", choices=("start", "verify", "annotate"))
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--run", type=Path, help="이번 실행의 결과 디렉터리(start, verify)")
    parser.add_argument("--junit", type=Path, help="실패 이름을 읽을 JUnit XML 폴더(annotate)")
    parser.add_argument("--stage", choices=("wave1", "integration"), default="integration")
    parser.add_argument("--e2e", action="store_true", help="wave1 단계에서도 E2E 결과를 요구한다")
    parser.add_argument("--layers", nargs="+", choices=LAYERS, help="이 층의 결과만 판정한다(CI의 나눈 작업용)")
    args = parser.parse_args(argv)
    if args.command == "annotate":
        if not args.junit:
            parser.error("annotate에는 --junit이 필요합니다.")
        annotate(read_junit(args.junit, 0).failed)
        return 0
    if not args.run:
        parser.error(f"{args.command}에는 --run이 필요합니다.")
    if args.command == "start":
        start(args.repo, args.run)
        return 0
    counts, problems = verify(args.repo, args.run, args.stage, args.e2e, args.layers)
    for name, count in counts.items():
        print(f"[results] {name}: 실행 {count['run']} · 성공 {count['passed']} · 실패 {count['failed']} · 스킵 {count['skipped']}")
    if args.layers:
        print(f"[results] 이 작업의 판정 대상: {', '.join(args.layers)} (나머지는 다른 작업에서 판정)")
    elif "e2e" not in counts:
        print("[results] e2e: 이 단계에서 실행하지 않음(미검증)")
    for problem in problems:
        print(f"  ! {problem}")
    annotate([name for prefix, mark, name in (p.partition("] 실패: ") for p in problems) if mark and prefix.startswith("[junit:")])
    print(f"[results] {args.stage} {'실패' if problems else '통과'} · MySQL 8.0 실런타임 미검증")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
