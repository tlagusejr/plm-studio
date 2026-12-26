"""Operator-only, single-host release journal and route changes."""
import argparse
import contextlib
import copy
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


class JournalConflict(ValueError):
    """Disk evidence did not match before an attempted write."""


def journal_identity():
    info = STATE.lstat()
    return info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns


def advance_pending(state, **changes):
    """Accept the prior journal only if this write failed without replacing it."""
    prior = json.dumps(state, sort_keys=True).encode()
    identity = journal_identity()
    state["pending"].update(changes)

    def unchanged():
        return journal_identity() == identity and matches_journal(prior)

    def guard():
        if not unchanged():
            raise JournalConflict("pending journal changed")

    try:
        rt.atomic(STATE, json.dumps(state, sort_keys=True).encode(), before_replace=guard)
    except JournalConflict:
        raise
    except (Exception, KeyboardInterrupt):
        if unchanged():
            job = state["pending"]
            job.clear()
            job.update(json.loads(prior)["pending"])
        raise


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
    require(rt.same_json(json.loads(release.read_artifact(STATE)), state)
            and release.read_artifact(LIVE) == live
            and release.read_artifact(Path("routes", job["id"] + ".saved")) == rt.config(state["active"]),
            "journal or route changed externally")


def verify_signal(host, job, direction, row):
    epoch = job.get("signals", {}).get(direction)
    if direction == "restore":
        prepared = job.get("preparedRestore")
        if epoch and prepared:
            require(epoch == prepared, "restore intent differs from preparation")
        if not epoch:
            epoch = prepared or job.get("sourceEpoch")
    if epoch:
        host.verify_epoch(row["slot"] if row else "empty", epoch)


def final_check(host, snapshot, promoted):
    job = snapshot["pending"]
    old, target = snapshot["active"], job["target"]
    row, adjacent = (target, old) if promoted else (old, target)
    consistent(snapshot, rt.config(row))
    permit(job)
    host.proxy()
    if row:
        host.check(row)
    verify_signal(host, job, "forward" if promoted else "restore", row)
    rt.probe(row, True, adjacent)
    # The initial 503 has no web manifest. Check the failed candidate's
    # retained chunks through the proxy separately in this case.
    if not row:
        host.served_assets(target)
    for item in (old, target):
        if item:
            rt.assets(item)
            rt.verify(item)
    consistent(snapshot, rt.config(row))
    permit(job)


def finish(snapshot, status, host=None):
    # Build the proposed record on a private copy. Neither a failed check nor
    # an uncertain directory fsync may turn the pending snapshot into history.
    state = copy.deepcopy(snapshot)
    job = state["pending"]
    before = None
    if status in ("promoted", "restored"):
        def before():
            final_check(host, snapshot, status == "promoted")
    if status == "promoted":
        state.update(active=job["target"], previous=state["active"])
    if status == "restored":
        job["recovery"][-1]["postcheck"] = "verified"
    state.pop("pending")
    state["jobs"][job["id"]] = dict(args=job["args"], status=status, completed=time.time_ns())
    for key in ("sourceEpoch", "preparedRestore"):
        if key in job:
            state["jobs"][job["id"]][key] = job[key]
    if "failedSignals" in job:
        state["jobs"][job["id"]]["failedSignals"] = job["failedSignals"]
    if "signals" in job:
        state["jobs"][job["id"]]["signals"] = job["signals"]
    if "recovery" in job:
        state["jobs"][job["id"]]["recovery"] = job["recovery"]
    if status == "promoted":
        state["jobs"][job["id"]]["release"] = job["target"]
    data = json.dumps(state, sort_keys=True).encode()
    try:
        rt.atomic(STATE, data, before_replace=before)
        event(status)
    except (Exception, KeyboardInterrupt):
        if matches_journal(data):
            event("completion-visible")
        elif not matches_journal(json.dumps(snapshot, sort_keys=True).encode()):
            event("journal-uncertain")
        raise


def matches_journal(expected):
    try:
        return release.read_artifact(STATE) == expected
    except (OSError, ValueError):
        return False


def recovery_report(host, state):
    job = state["pending"]
    target = job["target"]
    report = dict(at=time.time_ns(), postcheck="pending")
    # A damaged archive and a broken open browser are different incidents.
    # Neither is a reason to leave new requests on a failed candidate.
    for label, row in (("candidate", target), ("previous", state["active"])):
        if row is None:
            continue
        for kind, checks in (("Assets", (rt.assets, host.served_assets)), ("Archive", (rt.verify,))):
            key = label + kind
            try:
                for check_material in checks:
                    check_material(row)
                report[key] = "verified"
            except Exception:
                report[key] = "failed"
                event(key + "-failed")
    consistent(state, rt.config(state["active"]))
    advance_pending(state, recovery=[*job.get("recovery", []), report])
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

    direction = "restore" if restoring else "forward"
    previous_signals = job.get("signals", {}).copy()

    if restoring and "forward" in previous_signals:
        allowed = {previous_signals["forward"], job.get("sourceEpoch"), job.get("preparedRestore")}
        require(host.observed_epoch() in allowed - {None}, "unknown serving generation")

    def record_stage(epoch):
        # Persist before live.conf can reference this generation. Staging
        # does not mean that a command was issued.
        if restoring:
            advance_pending(state, preparedRestore=epoch)
        else:
            advance_pending(state, sourceEpoch=host.source_epoch)

    def cancel_signal():
        if job.get("signals", {}) != previous_signals:
            advance_pending(state, signals=previous_signals)
            event("reload-not-dispatched")

    def final_guard():
        if direction in job.get("signals", {}):
            host.check_epoch_file(host.route_slot, job["signals"][direction])
        consistent(state, data)
        approval = permit(job)
        if job.get("failedSignals"):
            require(approval.get("failedReload") == job["failedSignals"][-1], "failure approval changed")

    def record_signal(epoch):
        final_guard()
        source = {} if restoring else {"sourceEpoch": host.source_epoch}
        advance_pending(state, signals={**previous_signals, direction: epoch}, **source)

    def guard(signal):
        if destination:
            host.check(destination)
            rt.probe(destination)
            host.served_assets(destination)
        send = True
        if restoring and job.get("signals", {}).get("forward"):
            # Even an apparently healthy original worker may be replaced by
            # an already parsed candidate. Require a distinct recovery epoch.
            observed = host.observed_epoch()
            if observed == job.get("preparedRestore"):
                require(signal or live == saved, "prepared generation without saved route")
                host.check_epoch_file(host.route_slot, observed)
                rt.probe(old, True)
                send = False
            else:
                require(observed in (job.get("sourceEpoch"), previous_signals["forward"]),
                        "unknown serving generation")
        elif restoring and job.get("sourceEpoch"):
            # No forward intent survived. A transient read is not a reason
            # to replace the active marker or send a new command.
            host.check_epoch_file(host.route_slot, job["sourceEpoch"])
            require(host.observed_epoch() == job["sourceEpoch"], "unexpected serving generation")
            if signal:
                wait_for(old, True)
            send = False
        elif restoring:
            if live == saved:
                send = not serving_previous(host, old, target)
            elif signal:
                # A previous forward switch may have stopped after replacing the file.
                send = not serving_previous(host, old, target)
        else:
            if old:
                host.check(old)
                rt.probe(old)
            rt.probe(old, True, target)
            host.check_source_epoch(old["slot"] if old else "empty")
        # The failed candidate must never be a prerequisite for routing back.
        for item in (old,) if restoring else (old, target):
            if item:
                rt.assets(item)
                rt.verify(item)
        consistent(state, data if signal else live)
        permit(job)
        return send

    host.prepared_epoch = job.get("preparedRestore") if restoring else None
    host.record_stage = record_stage
    host.defer_epoch = restoring and "forward" not in previous_signals
    host.route_slot = destination["slot"] if destination else "empty"
    host.cancel_signal = cancel_signal
    host.record_signal = record_signal
    host.final_guard = final_guard
    host.route_guard = guard
    try:
        return host.route(data)
    finally:
        del host.route_guard, host.route_slot, host.defer_epoch, host.record_stage, host.prepared_epoch
        del host.record_signal, host.final_guard, host.cancel_signal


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
    advance_pending(state, phase="restoring")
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
                remaining = signals.copy()
                failed = remaining.pop("restore")
                advance_pending(state, signals=remaining, preparedRestore=None,
                                failedSignals=[*job.get("failedSignals", []), failed])
                reload_needed = True
    elif job.get("preparedRestore") and host.observed_epoch() == job["preparedRestore"]:
        # A forward command can first read live.conf after its restoration.
        # Never replace an already applied marker or claim a restore command.
        consistent(state, saved)
        verify_signal(host, job, "restore", old)
        reload_needed = False
    elif not reload_needed and job.get("sourceEpoch"):
        verify_signal(host, job, "restore", old)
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
    advance_pending(state, phase="restored")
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
    try:
        finish(state, "restored", host)
    except (Exception, KeyboardInterrupt):
        if matches_journal(json.dumps(state, sort_keys=True).encode()):
            consistent(state, saved)
            permit(job)
            recovery_report(host, state)
        raise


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
    advance_pending(state, phase="armed", target=target)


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
    checkpoint = None
    confirming = False
    try:
        prepare(host, state, job, target)
        apply_route(host, state, rt.config(old))
        event("reloaded")
        verify_signal(host, job, "forward", target)
        stable(target, old)
        consistent(state, rt.config(target))
        confirming = True
        advance_pending(state, confirming=True)
        checkpoint = (json.dumps(state, sort_keys=True).encode(), journal_identity())
        confirm("실제 기존 화면·지연 쓰기·첫 조회·감사·오류·연속성·요청 완료 확인", token)
        check(host, old)
        check(host, target)
        rt.probe(target, True, old)
        if old:
            host.drained(old["slot"])
        permit(job)
        finish(state, "promoted", host)
    except JournalConflict:
        raise
    except (Exception, KeyboardInterrupt):
        event("failure-detected")
        # After a successful checkpoint write even a byte-identical replacement
        # is unexpected. A visible completion or an unknown record cannot authorize a reload.
        if checkpoint is None:
            expected = json.dumps(state, sort_keys=True).encode()
        else:
            expected, identity = checkpoint
            if journal_identity() != identity:
                raise
        if not matches_journal(expected):
            raise
        pending = json.loads(expected)
        if confirming:
            consistent(pending, rt.config(pending["pending"]["target"]))
        recover(host, pending)
        raise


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
