"""Flyway SQL 불변 게이트. 기준 커밋에 있던 마이그레이션은 바꿀 수 없고 더 높은 새 버전만 추가할 수 있다.

    python tools/gates/migration_gate.py [--base SHA ...] [--allow-range 202612230001-202612230009]

기준은 docs/pdm/migration-baselines.json의 모든 커밋과 --base로 준 커밋이다. HEAD 트리와 작업 트리를 각각 검사하므로
커밋 전 변경, 추적하지 않는 파일, .gitignore로 숨긴 파일도 걸린다. DB에 접속하지 않는다(MySQL 8.0 실런타임 미검증).
종료 코드: 0 통과, 1 위반.
"""
import argparse
import json
import os
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path

BASELINES = "docs/pdm/migration-baselines.json"
MODULES = {"plm-core": "core", "pms": "pms", "pdm": "pdm"}
SKIP_DIRS = {".git", ".gradle", ".local", "build", "node_modules"}
VERSIONED = re.compile(r"^([^/]+)/src/main/resources/db/migration/([^/]+)/V(\d{12})__[a-z0-9_]+\.sql$")
CODE_MIGRATION = re.compile(r"\b(?:BaseJavaMigration|JavaMigration)\b")


class GateError(Exception):
    pass


def git(repo, *args, check=True, stdin=None):
    done = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, input=stdin)
    if check and done.returncode != 0:
        raise GateError(f"git {' '.join(args[:3])} 실패: {done.stderr.decode('utf-8', 'replace').strip()}")
    return done


def is_migration(path):
    """main 리소스의 모든 SQL과 db/migration 아래 모든 파일. 허용 위치 밖에 둔 SQL도 검사 대상이다."""
    if "/src/main/resources/" not in f"/{path}":
        return False
    return "/db/migration/" in f"/{path}".lower() or path.lower().endswith(".sql")


def tree_files(repo, commit):
    """경로 → (모드, blob)."""
    files = {}
    for entry in git(repo, "ls-tree", "-r", "-z", commit).stdout.decode("utf-8").split("\0"):
        if entry:
            meta, path = entry.split("\t", 1)
            mode, _, blob = meta.split()
            if is_migration(path):
                files[path] = (mode, blob)
    return files


def is_junction(path):
    """Windows junction인지. 3.12 전에는 os.path.isjunction이 없어 같은 판정(lstat의 reparse 태그)을 직접 한다."""
    native = getattr(os.path, "isjunction", None)
    if native:
        return native(path)
    try:
        info = os.lstat(path)
    except (OSError, ValueError):
        return False
    # st_reparse_tag는 Windows에만 있다. 0xA0000003은 IO_REPARSE_TAG_MOUNT_POINT다.
    return getattr(info, "st_reparse_tag", 0) == 0xA0000003


def walk(repo):
    for folder, dirs, names in os.walk(repo):
        for name in list(dirs):
            full = Path(folder, name)
            if name in SKIP_DIRS:
                dirs.remove(name)
            elif full.is_symlink() or is_junction(full):
                dirs.remove(name)
                yield full, True
        for name in names:
            yield Path(folder, name), False


def work_files(repo, code_problems):
    files, regular = {}, []
    for full, linked_dir in walk(repo):
        path = full.relative_to(repo).as_posix()
        if linked_dir:
            if "/src/main/resources" in f"/{path}":
                code_problems.append(f"작업 트리: 리소스 디렉터리 링크는 허용하지 않습니다: {path}")
        elif is_migration(path):
            if full.is_symlink():
                files[path] = ("120000", "symlink")
            else:
                regular.append(path)
        elif "/src/main/" in f"/{path}" and path.endswith((".kt", ".java")):
            if CODE_MIGRATION.search(full.read_text(encoding="utf-8", errors="replace")):
                code_problems.append(f"작업 트리: 코드 마이그레이션은 허용하지 않습니다: {path}")
    if regular:
        # 저장소 속성(eol)을 적용한 blob이라 체크아웃 줄바꿈 차이는 변경으로 보지 않는다.
        blobs = git(repo, "hash-object", "--stdin-paths", stdin="".join(f"{p}\n" for p in regular).encode()).stdout.decode().split()
        # zip(strict=True)는 3.10부터라 개수를 직접 확인한다.
        if len(blobs) != len(regular):
            raise GateError("git hash-object 결과 수가 파일 수와 다릅니다.")
        files.update((path, (None, blob)) for path, blob in zip(regular, blobs))
    return files


def version_of(path):
    match = VERSIONED.match(path)
    return match.group(3) if match else None


def compare(label, base, before, now):
    """기준에 있던 파일은 경로·모드·내용이 그대로여야 하고, 새 파일은 기준 최고 버전보다 높아야 한다."""
    problems = []
    added = {path: value for path, value in now.items() if path not in before}
    for path, (mode, blob) in sorted(before.items()):
        if path not in now:
            moved = [p for p, value in added.items() if value[1] == blob]
            problems.append(f"{label}: 기존 SQL {'이동 ' + path + ' → ' + moved[0] if moved else '삭제 ' + path} (기준 {base[:12]})")
            continue
        now_mode, now_blob = now[path]
        if now_mode is not None and now_mode != mode:
            problems.append(f"{label}: 기존 SQL 파일형 변경 {path} {mode} → {now_mode} (기준 {base[:12]})")
        elif now_blob != blob:
            problems.append(f"{label}: 기존 SQL 내용 변경 {path} (기준 {base[:12]})")
    highest = max((version_of(p) or "" for p in before), default="")
    for path in sorted(added):
        version = version_of(path)
        if version and version <= highest:
            problems.append(f"{label}: 새 버전 {version}이 기준 최고 {highest}보다 높지 않습니다: {path} (기준 {base[:12]})")
    return problems


def check_shape(label, known, files):
    """기준에 없던 파일의 위치·이름과 전체 버전의 유일성."""
    problems, seen = [], {}
    for path, (mode, _) in sorted(files.items()):
        match = VERSIONED.match(path)
        if match:
            seen.setdefault(match.group(3), []).append(path)
        if path in known:
            continue
        if not match or MODULES.get(match.group(1)) != match.group(2):
            problems.append(f"{label}: 허용하지 않는 마이그레이션 위치나 이름: {path}")
            continue
        if mode not in (None, "100644"):
            problems.append(f"{label}: 일반 파일이 아닙니다: {path} ({mode})")
        try:
            datetime.strptime(match.group(3), "%Y%m%d%H%M")
        except ValueError:
            problems.append(f"{label}: 버전이 yyyyMMddHHmm이 아닙니다: {path}")
    problems += [f"{label}: 버전 {version} 중복: {', '.join(paths)}" for version, paths in seen.items() if len(paths) > 1]
    return problems


def parse_baselines(text, source):
    try:
        commits = [entry["commit"] for entry in json.loads(text)["baselines"]]
    except (ValueError, KeyError, TypeError) as error:
        raise GateError(f"기준 목록을 읽을 수 없습니다: {source} ({error})") from error
    if not commits or not all(re.fullmatch(r"[0-9a-f]{40}", c) for c in commits) or len(set(commits)) != len(commits):
        raise GateError(f"기준 목록은 중복 없는 40자리 SHA 하나 이상이어야 합니다: {source}")
    return commits


def load_bases(repo, extra):
    file = repo / BASELINES
    if not file.is_file():
        raise GateError(f"기준 목록이 없습니다: {BASELINES}")
    current = parse_baselines(file.read_text(encoding="utf-8"), "작업 트리")
    bases = list(dict.fromkeys(current + extra))
    for base in bases:
        if git(repo, "cat-file", "-e", f"{base}^{{commit}}", check=False).returncode != 0:
            raise GateError(f"기준 커밋이 저장소에 없습니다: {base}")
        if git(repo, "merge-base", "--is-ancestor", base, "HEAD", check=False).returncode != 0:
            raise GateError(f"기준 커밋이 HEAD의 조상이 아닙니다: {base}")
    # 한 번 등록한 기준은 어떤 커밋에서도 빼거나 바꿀 수 없다.
    for commit in git(repo, "log", "--full-history", "--format=%H", "HEAD", "--", BASELINES).stdout.decode().split():
        shown = git(repo, "show", f"{commit}:{BASELINES}", check=False)
        if shown.returncode != 0:
            raise GateError(f"기준 목록을 삭제한 커밋이 있습니다: {commit}")
        old = parse_baselines(shown.stdout.decode("utf-8"), commit)
        if current[: len(old)] != old:
            raise GateError(f"기준 목록은 뒤에 추가만 할 수 있습니다. {commit[:12]}의 항목이 바뀌거나 빠졌습니다.")
    return bases


def run(repo, extra=(), allow_range=None):
    repo = Path(repo).resolve()
    bases = load_bases(repo, list(extra))
    problems = []
    head, work = tree_files(repo, "HEAD"), work_files(repo, problems)
    trees = {base: tree_files(repo, base) for base in bases}
    if not trees[bases[0]]:
        raise GateError("첫 기준 커밋에 마이그레이션이 없습니다. 기준이 잘못됐습니다.")
    known = set().union(*trees.values())
    for label, files in (("HEAD", head), ("작업 트리", work)):
        for base in bases:
            problems += compare(label, base, trees[base], files)
        problems += check_shape(label, known, files)
        if allow_range:
            low, high = allow_range
            problems += [
                f"{label}: 배정 범위 {low}~{high} 밖의 새 버전: {path}"
                for path in sorted(files) if path not in known and not low <= (version_of(path) or "") <= high
            ]
    return {"bases": bases, "frozen": len(known), "added": sorted(set(work) - known), "problems": list(dict.fromkeys(problems))}


def parse_range(text):
    match = re.fullmatch(r"(\d{12})-(\d{12})", text)
    if not match or match.group(1) > match.group(2):
        raise argparse.ArgumentTypeError("형식: 시작버전-끝버전(각 12자리)")
    return match.groups()


def main(argv=None):
    parser = argparse.ArgumentParser(description="Flyway SQL 불변 게이트")
    parser.add_argument("--repo", default=Path(__file__).resolve().parents[2])
    parser.add_argument("--base", action="append", default=[], help="추가 기준 커밋(40자리 SHA). 통합 때 동결 SHA를 밖에서 준다")
    parser.add_argument("--allow-range", type=parse_range, help="이번 담당에게 배정한 새 버전 범위")
    args = parser.parse_args(argv)
    try:
        report = run(args.repo, args.base, args.allow_range)
    except GateError as error:
        print(f"[migration] 실패: {error}")
        return 1
    print(f"[migration] 기준 {', '.join(b[:12] for b in report['bases'])} · 고정 {report['frozen']}개 · 신규 {len(report['added'])}개")
    for path in report["added"]:
        print(f"  + {path}")
    for problem in report["problems"]:
        print(f"  ! {problem}")
    print(f"[migration] {'실패' if report['problems'] else '통과'} · MySQL 8.0 실런타임 미검증")
    return 1 if report["problems"] else 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
