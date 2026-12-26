"""Operator-only, single-host release journal and route changes."""
import argparse
import contextlib
import fcntl
import http.client
import json
import os
import re
import signal
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import release
import runtime as rt
from release import require

STATE = Path("journal.json")
LIVE = Path("routes/live.conf")
SAFETY = ("shared-volume", "isolated-logs", "same-synthetic-db", "single-migrator",
          "bidirectional-schema", "late-commit-cache", "permissions-delegation",
          "session-csrf", "files-audit", "notifications", "chat-mcp-policy",
          "protected-metrics", "no-rewind")


def save(state):
    rt.atomic(STATE, json.dumps(state, sort_keys=True).encode())


def event(name):
    print(f"{time.time_ns()} {name}", flush=True)


def confirm(label, token):
    require(sys.stdin.isatty() and input(f"{label} [{token}] > ") == token, "operator stopped")


def permit(job):
    doc = json.loads(release.read_artifact(Path("approvals", job["id"] + ".json")))
    require(doc["id"] == job["id"] and doc["from"] == job["from"] and doc["to"] == job["to"]
            and type(doc["expires"]) is int and time.time() < doc["expires"]
            and all(doc["checks"][key] is True for key in SAFETY), "missing safety approval")
    return doc


@contextlib.contextmanager
def readiness(host):
    def expired(*_):
        raise RuntimeError("readiness deadline")
    previous = signal.signal(signal.SIGALRM, expired)
    host.deadline = time.monotonic() + 60
    signal.setitimer(signal.ITIMER_REAL, 60)
    try:
        yield
        require(time.monotonic() <= host.deadline, "readiness deadline")
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)
        host.deadline = None


def wait_for(row, proxy=False, adjacent=None, seconds=10):
    until = time.monotonic() + seconds
    while True:
        try:
            rt.probe(row, proxy, adjacent)
            return
        except (OSError, ValueError, http.client.HTTPException, KeyError):
            if time.monotonic() >= until:
                raise
            time.sleep(0.25)


def stable(row, adjacent=None):
    wait_for(row, True, adjacent)
    event("first-normal")
    for _ in range(2):
        time.sleep(0.25)
        rt.probe(row, True, adjacent)
    event("stable")


def check(host, row):
    if row:
        rt.verify(row)
        rt.assets(row)
        host.check(row)
        rt.probe(row)


def consistent(state, live):
    job = state["pending"]
    require(json.loads(release.read_artifact(STATE)) == state
            and release.read_artifact(LIVE) == live
            and release.read_artifact(Path("routes", job["id"] + ".saved")) == rt.config(state["active"]),
            "journal or route changed externally")


def verify_signal(host, job, direction, row):
    epoch = job.get("signals", {}).get(direction)
    if epoch:
        host.verify_epoch(row["slot"] if row else "empty", epoch)


def finish(state, status, host=None):
    job = state["pending"]
    before = None
    if status in ("promoted", "restored"):
        promoted = status == "promoted"
        row = job["target"] if promoted else state["active"]
        direction = "forward" if promoted else "restore"
        snapshot = json.loads(json.dumps(state))

        def before():
            consistent(snapshot, rt.config(row))
            permit(job)

        before()
        host.proxy()
        if row:
            host.check(row)
        verify_signal(host, job, direction, row)
        rt.probe(row, True, state["active"] if promoted else job["target"])
        if promoted:
            state.update(active=row, previous=state["active"])
    if status == "restored":
        job["recovery"][-1]["postcheck"] = "verified"
    state.pop("pending")
    state["jobs"][job["id"]] = dict(args=job["args"], status=status, completed=time.time_ns())
    if "failedSignals" in job:
        state["jobs"][job["id"]]["failedSignals"] = job["failedSignals"]
    if "signals" in job:
        state["jobs"][job["id"]]["signals"] = job["signals"]
    if "recovery" in job:
        state["jobs"][job["id"]]["recovery"] = job["recovery"]
    if status == "promoted":
        state["jobs"][job["id"]]["release"] = job["target"]
    rt.atomic(STATE, json.dumps(state, sort_keys=True).encode(), before_replace=before)
    event(status)


def recovery_report(host, state):
    job = state["pending"]
    target = job["target"]
    report = dict(at=time.time_ns(), postcheck="pending")
    job.setdefault("recovery", []).append(report)
    # A damaged archive and a broken open browser are different incidents.
    # Neither is a reason to leave new requests on a failed candidate.
    for key, checks in (("candidateAssets", (rt.assets, host.served_assets)),
                        ("candidateArchive", (rt.verify,))):
        try:
            for check_material in checks:
                check_material(target)
            report[key] = "verified"
        except Exception:
            report[key] = "failed"
            event(key + "-failed")
    save(state)
    require("failed" not in report.values(), "route restored, recovery checks incomplete")
    return report


def confirm_exit(job, service, cid):
    permit(job)
    confirm(f"{service} {cid} 종료 확인. 미완료 요청·쓰기·감사·업로드·로그를 대조하고 증거 보존", job["id"])
    permit(job)


def serving_previous(host, old, target):
    try:
        rt.probe(old, True)
        return True
    except (ValueError, KeyError, OSError, http.client.HTTPException):
        host.expect_candidate(target)
        return False


def apply_route(host, state, live, restoring=False):
    job = state["pending"]
    old, target = state["active"], job["target"]
    saved = rt.config(old)
    destination = old if restoring else target
    data = rt.config(destination)

    def final_guard():
        consistent(state, data)
        approval = permit(job)
        if job.get("failedSignals"):
            require(approval.get("failedReload") == job["failedSignals"][-1], "failure approval changed")

    def record_signal(epoch):
        final_guard()
        direction = "restore" if restoring else "forward"
        job.setdefault("signals", {})[direction] = epoch
        save(state)

    def guard(signal):
        if destination:
            host.check(destination)
            rt.probe(destination)
            host.served_assets(destination)
        send = True
        if restoring and job.get("signals", {}).get("forward"):
            # Even an apparently healthy original worker may be replaced by
            # an already parsed candidate. Require a distinct recovery epoch.
            send = True
        elif restoring:
            if live == saved:
                send = not serving_previous(host, old, target)
            elif signal:
                # A previous forward switch may have stopped after replacing the file.
                try:
                    rt.probe(old, True)
                    send = False
                except (ValueError, KeyError, OSError, http.client.HTTPException):
                    pass
        else:
            if old:
                host.check(old)
            rt.probe(old, True, target)
        require(json.loads(STATE.read_bytes()) == state
                and Path("routes", job["id"] + ".saved").read_bytes() == saved
                and LIVE.read_bytes() == (data if signal else live), "routing evidence changed")
        permit(job)
        return send

    host.route_slot = destination["slot"] if destination else "empty"
    host.record_signal = record_signal
    host.final_guard = final_guard
    host.route_guard = guard
    try:
        return host.route(data)
    finally:
        del host.route_guard, host.route_slot, host.record_signal, host.final_guard


def recover(host, state):
    job = state["pending"]
    old = state["active"]
    if job["phase"] == "initializing":
        if not LIVE.exists():
            rt.atomic(LIVE, rt.config(None), public=True)
        require(LIVE.read_bytes() == rt.config(None), "unexpected initial route")
        host.init()
        host.proxy()
        stable(None)
        finish(state, "initialized")
        return
    host.proxy()
    if job["phase"] == "preparing":
        require(LIVE.read_bytes() == rt.config(old), "unexpected route")
        stable(old)
        finish(state, "rejected")
        return
    require(job["phase"] in ("armed", "restoring", "restored"), "unknown recovery phase")
    saved = Path("routes", job["id"] + ".saved").read_bytes()
    live = LIVE.read_bytes()
    require(saved == rt.config(old) and live in (saved, rt.config(job["target"])),
            "unknown routing state")
    if job["phase"] == "restored" or (job["phase"] == "armed" and job.get("confirming")):
        consistent(state, saved if job["phase"] == "restored" else rt.config(job["target"]))
    permit(job)
    check(host, old)
    if old:
        host.served_assets(old)

    # The file can be replaced before the signal, and the reply can be lost after it.
    # Even a legacy "restored" journal needs fresh evidence from the proxy.
    job["phase"] = "restoring"
    save(state)
    signals = job.get("signals", {})
    reload_needed = live != saved or "forward" in signals
    if "restore" in signals:
        require(live == saved, "recovery file changed")
        reload_needed = False
        try:
            verify_signal(host, job, "restore", old)
        except TimeoutError:
            # Timeout is not failure evidence. Only a separately reconciled
            # terminal failure permits a new attempt with a fresh generation.
            epoch = signals["restore"]
            require(permit(job).get("failedReload") == epoch, "unsettled reload")
            confirm("이전 신호의 최종 실패·대기 명령 없음·worker 배출 증거 확인", job["id"])
            host.single_worker()
            if host.observed_epoch() != epoch:
                require(permit(job).get("failedReload") == epoch, "failure approval changed")
                job.setdefault("failedSignals", []).append(signals.pop("restore"))
                save(state)
                reload_needed = True
    elif not reload_needed:
        # No dispatch intent (including pre-signal interruptions).
        for attempt in range(6):
            if serving_previous(host, old, job["target"]):
                break
            if attempt < 5:
                time.sleep(0.1)
        else:
            reload_needed = True
    permit(job)
    require(LIVE.read_bytes() == live, "route changed during recovery")
    if reload_needed and apply_route(host, state, live, restoring=True):
        event("restore-reload-sent")
    require(LIVE.read_bytes() == saved, "restored route changed")
    verify_signal(host, job, "restore", old)
    stable(old)
    require(LIVE.read_bytes() == saved, "route changed during verification")
    job["phase"] = "restored"
    save(state)
    event("restored-route")
    recovery_report(host, state)
    confirm("복귀 세션·저장·감사·양쪽 파일·로그·진행 요청 완료 확인", job["id"])
    consistent(state, saved)
    host.confirm_exit = lambda service, cid: confirm_exit(job, service, cid)
    host.drained(job["target"]["slot"])
    check(host, old)
    rt.probe(old, True)
    consistent(state, saved)
    recovery_report(host, state)
    permit(job)
    finish(state, "restored", host)


def prepare(host, state, job, target):
    old = state["active"]
    permit(job)
    check(host, old)
    if state["previous"]:
        rt.verify(state["previous"])
        rt.assets(state["previous"])
        for image in state["previous"]["images"].values():
            require(host.image(image["tag"]) == image["digest"], "lost previous image")
    rt.probe(old, True, state["previous"])
    confirm("기준 화면·연속 조회·양방향 호환·DB 단일 적용 확인", job["id"])
    if job["args"][0] == "deploy":
        host.build(target)
    else:
        rt.verify(target)
        rt.assets(target)
    rt.assets(target, publish=True)
    permit(job)
    host.proxy()
    check(host, old)
    rt.probe(old, True)
    with readiness(host):
        if not host.reusable(target):
            host.confirm_exit = lambda service, cid: confirm_exit(job, service, cid)
            host.start(target)
        wait_for(target, seconds=55)
        host.check(target)
        check(host, old)
    host.validate(rt.config(target))
    host.validate(rt.config(old))
    confirm("교차 파일·로그·지표·세션·경계 쓰기 및 양방향 안전 확인", job["id"])
    if job["args"][0] == "deploy":
        rt.current(target)
    check(host, old)
    check(host, target)
    rt.probe(old, True, target)
    require(LIVE.read_bytes() == rt.config(old), "route changed during preparation")
    permit(job)
    rt.atomic(Path("routes", job["id"] + ".saved"), LIVE.read_bytes())
    job.update(phase="armed", target=target)
    save(state)


def run(host, action, token, sha=None, build=None):
    require(re.fullmatch(r"[A-Za-z0-9_-]{1,64}", token), "invalid operation id")
    require(action in ("deploy", "rollback", "init", "resume"), "unknown action")
    if action == "init" and not STATE.exists():
        require(not LIVE.exists(), "orphaned route")
        for name in ("releases", "routes", "assets"):
            path = Path(name)
            path.mkdir(exist_ok=True)
            require(not path.is_symlink() and not any(path.iterdir()), "nonempty initial state")
        Path("assets").chmod(0o755)
        state = dict(active=None, previous=None, jobs={},
                     pending=dict(id=token, args=["init"], phase="initializing"))
        save(state)
        recover(host, state)
        return
    state = json.loads(release.read_artifact(STATE))
    if action == "resume":
        if "pending" not in state:
            require(state["jobs"].get(token, {}).get("status") == "restored",
                    "no matching recovery")
            host.proxy()
            require(LIVE.read_bytes() == rt.config(state["active"]), "route drift")
            check(host, state["active"])
            stable(state["active"])
            event("already-completed")
            return
        require(state["pending"]["id"] == token, "different pending operation")
        recover(host, state)
        return
    require("pending" not in state, "resume pending operation first")
    old = state["active"]
    host.proxy()
    if action == "init":
        require(state["jobs"].get(token, {}).get("status") == "initialized", "already initialized")
        rt.probe(old, True)
        event("already-initialized")
        return
    args = [action, sha, build]
    require(LIVE.read_bytes() == rt.config(old), "route drift")
    if token in state["jobs"]:
        record = state["jobs"][token]
        require(record["args"] == args and record["status"] == "promoted", "used operation id")
        check(host, old)
        rt.probe(old, True)
        event("already-completed")
        return
    if action == "rollback":
        target = state["previous"]
        require(old and target and target["slot"] != old["slot"], "no previous pair")
    else:
        slot = "green" if old and old["slot"] == "blue" else "blue"
        target = rt.ingest(sha, build, slot)
    require(not old or old["commit"] != target["commit"], "same commit")
    job = dict(id=token, args=args, phase="preparing", to=rt.version(target))
    job["from"] = rt.version(old) if old else "empty"
    state["pending"] = job
    save(state)
    event("preparing")
    try:
        prepare(host, state, job, target)
        apply_route(host, state, rt.config(old))
        event("reloaded")
        verify_signal(host, job, "forward", target)
        stable(target, old)
        consistent(state, rt.config(target))
        job["confirming"] = True
        save(state)
        confirm("실제 기존 화면·지연 쓰기·첫 조회·감사·오류·연속성·요청 완료 확인", token)
        check(host, old)
        check(host, target)
        rt.probe(target, True, old)
        if old:
            host.drained(old["slot"])
        permit(job)
    except (Exception, KeyboardInterrupt):
        event("failure-detected")
        if job.get("confirming"):
            consistent(state, rt.config(target))
        recover(host, json.loads(STATE.read_bytes()))
        raise
    finish(state, "promoted", host)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("deploy", "rollback"))
    parser.add_argument("state", type=Path)
    parser.add_argument("id")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--init", action="store_true")
    group.add_argument("--resume", action="store_true")
    group.add_argument("--release", nargs=2, metavar=("SHA", "BUILD"))
    args = parser.parse_args()
    require(args.state.resolve(strict=True) == args.state and args.state.stat().st_uid == os.getuid()
            and args.state.stat().st_mode & 0o077 == 0, "private state directory required")
    os.umask(0o077)
    os.chdir(args.state)
    with open("lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(sys.stdin.isatty(), "interactive operator required")
        if args.resume:
            action = "resume"
        elif args.command == "deploy":
            require(args.init or args.release, "specify --init or --release")
            action = "init" if args.init else "deploy"
        else:
            require(not args.init and not args.release, "rollback takes no release")
            action = "rollback"
        sha, build = args.release or (None, None)
        run(rt.Runtime(), action, args.id, sha, int(build) if build else None)


if __name__ == "__main__":
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:
        sys.exit(f"중단 ({type(error).__name__}). 기록과 현재 경로를 확인하세요. pending이면 --resume으로 복구하세요.")
