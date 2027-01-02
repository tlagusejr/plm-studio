"""통합 검증 실행기. 모든 명령의 종료 코드를 확인하고 결과 게이트까지 한 번에 실행한다.

    python tools/gates/integration.py --stage wave1          # Wave 1 동결 확인(E2E 제외)
    python tools/gates/integration.py --stage integration --base <동결 SHA>   # 통합본. E2E와 신규 필수 사례 포함

H2만 쓴다. DB_*·SPRING_* 환경 변수를 지우고 MySQL·Docker·testMysql은 실행하지 않는다(MySQL 8.0 실런타임 미검증).
`--part server|e2e`는 CI가 두 작업으로 나눠 동시에 돌릴 때만 쓴다(integration 단계 전용).
server는 E2E를 뺀 전부, e2e는 bootJar·dist 빌드와 E2E를 실행하고 각자 자기 결과를 판정한다. 생략하면 전체를 실행한다.
8080·5173 포트를 이미 쓰고 있으면 그 프로세스를 건드리지 않고 실패한다. 로그와 결과는 .local/gates/<실행 ID>에 남는다.
"""
import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

import verify_results

REPO = Path(__file__).resolve().parents[2]
FRONTEND = REPO / "frontend"
WINDOWS = os.name == "nt"
NPM = shutil.which("npm.cmd" if WINDOWS else "npm")
NODE = shutil.which("node")
# --part별로 판정할 결과 층. 합치면 verify_results.LAYERS 전체여야 한다.
PART_LAYERS = {"server": ("junit", "vitest"), "e2e": ("e2e",)}

# 실패하면 로그의 ::error 줄을 작업 출력으로 옮길 단계와 줄 수. GitHub는 한 단계의 오류 주석을 10개까지만 보여 주므로
# 서버 테스트와 같은 단계에서 도는 vitest는 절반만 쓴다. 서버 테스트의 줄은 verify_results가 만든다.
ANNOTATED_STEPS = {"vitest": 5, "e2e": 10}


def in_github_actions():
    return os.environ.get("GITHUB_ACTIONS") == "true"


def playwright_reporters():
    return "list,json,github" if in_github_actions() else "list,json"


def clean_env(**extra):
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("DB_", "SPRING_", "PLM_", "GRADLE_OPTS"))}
    return {**env, "PYTHONUTF8": "1", **extra}


class Runner:
    def __init__(self, run):
        self.run_dir, self.steps = run, []

    def step(self, name, command, cwd=REPO, env=None):
        log, began = self.run_dir / f"{name}.log", time.time()
        with log.open("wb") as out:
            code = subprocess.run([str(c) for c in command], cwd=cwd, env=env or clean_env(), stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT).returncode
        self.steps.append({"name": name, "command": " ".join(map(str, command)), "exit": code, "seconds": round(time.time() - began, 1), "log": str(log)})
        print(f"[{'ok' if code == 0 else 'FAIL'}] {name} exit={code} {time.time() - began:.0f}s · {log}", flush=True)
        if code and in_github_actions() and name in ANNOTATED_STEPS:
            lines = [line for line in log.read_text(encoding="utf-8", errors="replace").splitlines() if line.startswith("::error")]
            print("\n".join(lines[:ANNOTATED_STEPS[name]]), flush=True)
        return code == 0


def port_open(port):
    with socket.socket() as probe:
        probe.settimeout(1)
        return probe.connect_ex(("127.0.0.1", port)) == 0


def wait_http(url, process, seconds):
    deadline = time.time() + seconds
    while time.time() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"서버가 종료됐습니다(exit={process.returncode}): {url}")
        try:
            with urllib.request.urlopen(url, timeout=2) as response:
                if response.status == 200:
                    return
        except OSError:
            time.sleep(0.5)
    raise RuntimeError(f"서버가 {seconds}초 안에 응답하지 않았습니다: {url}")


def end_to_end(runner):
    """빌드한 bootJar와 dist를 메모리 H2로 띄워 실제 API E2E를 실행한다. 시작한 프로세스만 종료한다."""
    busy = [port for port in (8080, 5173) if port_open(port)]
    if busy:
        print(f"[FAIL] e2e: 포트 {busy}를 다른 프로세스가 쓰고 있습니다.")
        return False
    jars = [j for j in (REPO / "plm-app/build/libs").glob("*.jar") if not j.name.endswith("-plain.jar")]
    if len(jars) != 1:
        print(f"[FAIL] e2e: 실행할 bootJar가 하나가 아닙니다: {jars}")
        return False
    java = Path(os.environ["JAVA_HOME"], "bin", "java.exe" if WINDOWS else "java") if os.environ.get("JAVA_HOME") else "java"
    servers = [
        ("backend", [java, "-jar", jars[0], "--spring.profiles.active=test"], REPO, "http://127.0.0.1:8080/api/v1/demo/users",
         clean_env(PLM_DEMO="true", PLM_SEED="true", PLM_VAULT_ROOT=str(runner.run_dir / "vault"))),
        ("frontend", [NODE, "node_modules/vite/bin/vite.js", "preview", "--host", "127.0.0.1", "--port", "5173", "--strictPort"], FRONTEND,
         "http://127.0.0.1:5173/", clean_env()),
    ]
    started = []
    try:
        for name, command, cwd, url, env in servers:
            log = (runner.run_dir / f"e2e-{name}.log").open("wb")
            process = subprocess.Popen([str(c) for c in command], cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
            started.append((process, log))
            wait_http(url, process, 120)
        return runner.step("e2e", [NODE, "node_modules/@playwright/test/cli.js", "test", f"--reporter={playwright_reporters()}"], FRONTEND,
                           clean_env(PLAYWRIGHT_JSON_OUTPUT_NAME=str(runner.run_dir / "e2e.json")))
    except RuntimeError as error:
        print(f"[FAIL] e2e: {error}")
        return False
    finally:
        for process, log in reversed(started):
            process.terminate()
            try:
                process.wait(20)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(20)
            log.close()


def main():
    parser = argparse.ArgumentParser(description="통합 검증 실행기")
    parser.add_argument("--stage", choices=("wave1", "integration"), required=True)
    parser.add_argument("--base", action="append", default=[], help="마이그레이션 게이트에 추가할 동결 SHA")
    parser.add_argument("--e2e", action="store_true", help="wave1 단계에서도 E2E를 실행한다")
    parser.add_argument("--part", choices=tuple(PART_LAYERS), help="CI에서 나눠 실행할 때만 쓴다")
    args = parser.parse_args()
    if args.part and (args.stage != "integration" or args.e2e):
        parser.error("--part는 --stage integration에서만 쓰고 --e2e와 함께 쓰지 않습니다.")
    if args.part == "e2e" and args.base:
        parser.error("--part e2e는 마이그레이션 게이트를 실행하지 않으므로 --base와 함께 쓰지 않습니다.")
    if not NPM or not NODE:
        parser.error("PATH에 node와 npm이 필요합니다.")

    run = REPO / ".local/gates" / datetime.now().strftime("%Y%m%d-%H%M%S")
    verify_results.start(REPO, run)
    runner = Runner(run)
    python = [sys.executable, "-X", "utf8"]
    gradle = [REPO / ("gradlew.bat" if WINDOWS else "gradlew")]
    bases = [part for base in args.base for part in ("--base", base)]

    def frontend():
        # 앞 단계가 실패하면 뒤 단계의 결과는 의미가 없다.
        return (
            runner.step("npm-ci", [NPM, "ci"], FRONTEND)
            and (args.part == "e2e" or runner.step("vitest", [NPM, "run", "test:run", "--", "--reporter=default", "--reporter=json", *(["--reporter=github-actions"] if in_github_actions() else []), f"--outputFile.json={run / 'vitest.json'}"], FRONTEND))
            and runner.step("frontend-build", [NPM, "run", "build"], FRONTEND)
        )

    def gradle_step(*tasks):
        return runner.step("gradle", [*gradle, *tasks, "--warning-mode", "all"])

    if args.part == "e2e":
        # E2E가 띄울 bootJar와 dist만 만든다. 테스트와 마이그레이션 게이트는 server 쪽이 실행한다.
        with ThreadPoolExecutor() as pool:
            jobs = [pool.submit(gradle_step, "clean", ":plm-app:bootJar"), pool.submit(frontend)]
            ok = all([job.result() for job in jobs])
    else:
        ok = runner.step("migration-gate", [*python, "tools/gates/migration_gate.py", *bases])
        with ThreadPoolExecutor() as pool:
            jobs = [
                *(pool.submit(runner.step, f"fixtures-{name}", [*python, f"tools/gates/tests/test_{name}.py", "-v"]) for name in ("migration_gate", "verify_results")),
                pool.submit(gradle_step, "clean", "check", ":plm-app:bootJar"),
                pool.submit(frontend),
            ]
            ok = all([job.result() for job in jobs]) and ok
    e2e = args.part != "server" and (args.e2e or args.stage == "integration")
    if e2e:
        ok = ok and end_to_end(runner)
    ok = runner.step("results-gate", [*python, "tools/gates/verify_results.py", "verify", "--run", run, "--stage", args.stage,
                      *(["--layers", *PART_LAYERS[args.part]] if args.part else ["--e2e"] if e2e else [])]) and ok
    print((run / "results-gate.log").read_text(encoding="utf-8"))
    head = verify_results.head_of(REPO)
    dirty = subprocess.run(["git", "-C", str(REPO), "status", "--porcelain"], capture_output=True, text=True, encoding="utf-8", check=True).stdout.splitlines()
    summary = {"stage": args.stage, "head": head, "dirty": dirty, "ok": ok, "e2e": e2e, "mysql": "MySQL 8.0 실런타임 미검증", "steps": runner.steps}
    if args.part:
        summary["part"] = args.part
    (run / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    if dirty:
        print(f"주의: 커밋하지 않은 변경 {len(dirty)}건이 있어 {head[:12]}의 결과로 인정할 수 없습니다.")
    part_label = f" · part={args.part}" if args.part else ""
    print(f"{'통과' if ok else '실패'} · {args.stage}{part_label} · {head} · {run / 'summary.json'} · MySQL 8.0 실런타임 미검증")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
