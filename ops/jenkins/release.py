"""Build from a fresh main checkout. Only the build command publishes an archive."""
import argparse
import hashlib
import io
import json
import platform
import re
import stat
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

REPO = "tlagusejr/plm-studio"
REMOTE = f"https://github.com/{REPO}.git"
JOBS = {"build-test", "e2e", "integration-gate", "mysql-8.0"}
ARCHIVE = Path("release.zip")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def positive(value):
    return type(value) is int and value > 0


def api(path):
    request = urllib.request.Request(
        f"https://api.github.com/repos/{REPO}/actions/{path}",
        headers={"Accept": "application/vnd.github+json", "User-Agent": "plm-release"},
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        require(response.url == request.full_url, "unexpected API redirect")
        return json.load(response)


def check_result(item, sha):
    require(item["head_sha"] == sha and item["head_branch"] == "main"
            and item["status"] == "completed" and item["conclusion"] == "success",
            "expected completed successful main result for requested SHA")


def ci(sha):
    runs = api(f"workflows/ci.yml/runs?branch=main&event=push&head_sha={sha}&per_page=1")
    run, = runs["workflow_runs"]
    check_result(run, sha)
    require(run["event"] == "push" and run["path"] == ".github/workflows/ci.yml"
            and all(run[key]["full_name"] == REPO for key in ("repository", "head_repository")),
            "wrong push workflow or repository")
    identity = {key: run[key] for key in ("id", "run_number", "run_attempt")}
    require(all(map(positive, identity.values())), "invalid CI identifiers")
    result = api(f"runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100")
    jobs = result["jobs"]
    require(result["total_count"] == len(jobs) == len(JOBS)
            and {job["name"] for job in jobs} == JOBS, "incomplete or duplicate CI jobs")
    for job in jobs:
        check_result(job, sha)
        require(job["run_id"] == run["id"] and job["run_attempt"] == run["run_attempt"],
                "mixed CI runs or attempts")
    return identity


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def check_source(sha):
    require(re.fullmatch("[0-9a-f]{40}", sha), "expected full lowercase commit SHA")
    require(output("git", "remote", "get-url", "origin") == REMOTE
            and output("git", "rev-parse", "HEAD") == sha
            and output("git", "ls-remote", "--exit-code", REMOTE, "refs/heads/main")
            == f"{sha}\trefs/heads/main"
            and not output("git", "status", "--porcelain", "--untracked-files=no"),
            "checkout, trusted main or working tree changed")


def runtime():
    require(sys.version_info[:2] == (3, 13)
            and platform.system() == "Linux" and platform.machine() in ("aarch64", "arm64")
            and output("javac", "-version").startswith("javac 21.")
            and output("java", "--version").split()[1].startswith("21.")
            and output("node", "--version").startswith("v24."), "wrong build runtime")


def build():
    subprocess.run(["./gradlew", "--no-daemon", "--parallel", "--max-workers=2",
                    "clean", "check", ":plm-app:bootJar", "--warning-mode", "all"], check=True)
    jar, = Path("plm-app/build/libs").glob("*.jar")
    data = read_artifact(jar)
    check_jar(data, compare_source=True)
    server = digest(data)
    for args in (["ci"], ["run", "test:run"]):
        subprocess.run(["npm", *args], cwd="frontend", check=True)


    # Vite resolves plugins relative to its config. Keep generated files outside dist.
    config = Path("frontend/.plm-vite.mjs")
    with config.open("xb") as target:
        target.write(Path(__file__).with_name("vite.release.mjs").read_bytes())
    try:
        subprocess.run(["npm", "run", "build", "--", "--config", config.name], cwd="frontend", check=True)
    finally:
        config.unlink()
    evidence = json.loads(read_artifact(Path("frontend/.plm-output.json")))
    expected = {"server.jar": server, **{"web/" + name: record for name, record in evidence.items()}}
    require(inspect(collect(jar)) == expected, "build output differs from Gradle or Vite evidence")
    return jar, expected


def digest(data):
    require(data, "empty artifact")
    return {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def check_jar(data, compare_source=False):
    with zipfile.ZipFile(io.BytesIO(data)) as jar:
        manifest = jar.read("META-INF/MANIFEST.MF").decode().splitlines()
        loader = "org.springframework.boot.loader.launch.JarLauncher"
        start = "studio.plm.PlmStudioApplicationKt"
        for key, name, prefix in (("Main-Class", loader, ""), ("Start-Class", start, "BOOT-INF/classes/")):
            require([line for line in manifest if line.startswith(key + ":")] == [f"{key}: {name}"]
                    and jar.read(prefix + name.replace(".", "/") + ".class").startswith(b"\xca\xfe\xba\xbe"),
                    "wrong executable JAR")
        application = "BOOT-INF/classes/studio/plm/PlmStudioApplication.class"
        names = set(jar.namelist())
        require(len(names) == len(jar.namelist()) and application in names
                and jar.read(application).startswith(b"\xca\xfe\xba\xbe")
                and jar.testzip() is None, "incomplete application JAR")
        classpath = {json.loads(line.removeprefix("- ")) for line in
                     jar.read("BOOT-INF/classpath.idx").decode().splitlines()}
        require(classpath <= names and all(jar.getinfo(n).file_size for n in classpath),
                "incomplete boot classpath")
        modules = ("plm-core", "pms", "pdm")
        for lib in (*modules, "spring-boot", "flyway-core", "flyway-mysql", "mysql-connector-j", "kotlin-stdlib"):
            entry, = [n for n in classpath if re.fullmatch(rf"BOOT-INF/lib/{lib}-[0-9].*\.jar", n)]
            with zipfile.ZipFile(io.BytesIO(jar.read(entry))) as nested:
                require(nested.namelist() and nested.testzip() is None, "invalid runtime library")
                if lib in modules:
                    prefix = f"db/migration/{lib.removeprefix('plm-')}/"
                    sql = {n: digest(nested.read(n)) for n in nested.namelist()
                           if n.startswith(prefix) and n.endswith(".sql")}
                    require(sql, "missing module migrations")
                    if compare_source:
                        root = Path(lib, "src/main/resources")
                        require(sql == {path.relative_to(root).as_posix(): digest(path.read_bytes())
                                        for path in (root / prefix).rglob("*.sql")}, "migration mismatch")


def inspect(files):
    check_jar(files["server.jar"])
    index = files["web/index.html"].decode()
    assets = set(files) - {"server.jar", "web/index.html"}
    require(all(re.fullmatch(r"web/assets/[a-zA-Z0-9_-]+\.(js|css)", name) and files[name]
                for name in assets), "unexpected web artifact")
    links = re.findall(r'(?:src|href)="/(assets/[^"]+)"', index)
    require(any(link.endswith(".js") for link in links)
            and all("web/" + link in assets for link in links), "missing web entry assets")
    for extension in ("js", "css"):
        require(any(re.fullmatch(rf"web/assets/PdmBomPage-[\w-]+\.{extension}", n) for n in assets),
                "missing BOM page output")
    return {name: digest(data) for name, data in sorted(files.items())}


def read_artifact(path):
    require(path.resolve() == path.absolute() and path.is_file(), "linked or invalid artifact")
    return path.read_bytes()


def collect(jar):
    require(list(Path("plm-app/build/libs").glob("*.jar")) == [jar], "changed JAR set")
    dist = Path("frontend/dist")
    files = {}
    for path in [jar, *dist.rglob("*")]:
        require(not path.is_symlink() and path.resolve() == path.absolute(), "linked artifact")
        if path == dist / "assets" and path.is_dir():
            continue
        key = "server.jar" if path == jar else "web/" + path.relative_to(dist).as_posix()
        files[key] = read_artifact(path)
    return files


def verify(path, sha, number):
    with zipfile.ZipFile(path) as archive:
        require(len(set(archive.namelist())) == len(archive.infolist())
                and all(stat.S_IFMT(entry.external_attr >> 16) in (0, stat.S_IFREG)
                        for entry in archive.infolist()), "duplicate or linked ZIP entry")
        files = {name: archive.read(name) for name in archive.namelist()}
    manifest = json.loads(files.pop("manifest.json"))
    require(manifest["schema"] == 1 and manifest["commit"] == sha and manifest["build"] == number
            and set(manifest["ci"]) == {"id", "run_number", "run_attempt"}
            and all(map(positive, manifest["ci"].values()))
            and manifest["files"] == inspect(files), "release manifest mismatch")
    return manifest


def package(path, sha, number, identity, snapshot):
    jar, expected = snapshot
    files = collect(jar)
    require(inspect(files) == expected, "changed after build")
    manifest = {"schema": 1, "commit": sha, "build": number, "ci": identity, "files": expected}
    with zipfile.ZipFile(path, "x") as archive:
        for name, data in files.items():
            archive.writestr(name, data)
        archive.writestr("manifest.json", json.dumps(manifest, sort_keys=True, indent=2))
    require(verify(path, sha, number) == manifest, "archive changed")
    return manifest


def release(sha, number):
    runtime()
    check_source(sha)
    require(not output("git", "clean", "-ndx"), "expected empty build workspace")
    identity = ci(sha)
    snapshot = build()
    with tempfile.TemporaryDirectory(dir=".") as temp:
        staged = Path(temp) / ARCHIVE
        manifest = package(staged, sha, number, identity, snapshot)
        require(ci(sha) == identity, "CI changed during build")
        check_source(sha)
        require(verify(staged, sha, number) == manifest, "changed before publication")
        with Path(".release-evidence.json").open("x") as evidence:
            json.dump(manifest, evidence)
        staged.replace(ARCHIVE)
    return manifest


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["build", "verify", "confirm"])
    parser.add_argument("sha", type=str)
    parser.add_argument("number", type=int)
    args = parser.parse_args()
    require(re.fullmatch("[0-9a-f]{40}", args.sha) and positive(args.number), "invalid release identity")
    if args.command == "build":
        manifest = release(args.sha, args.number)
    else:
        manifest = verify(ARCHIVE, args.sha, args.number)
        if args.command == "confirm":
            require(json.loads(read_artifact(Path(".release-evidence.json"))) == manifest,
                    "archive differs from original build")
            require(ci(args.sha) == manifest["ci"], "CI changed during archive")
            check_source(args.sha)
    print(json.dumps(manifest, sort_keys=True))


if __name__ == "__main__":
    main()
