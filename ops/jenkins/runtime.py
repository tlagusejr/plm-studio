"""Local ARM64 runtime. No commands, contexts or compose overrides from the release."""
import http.client
import io
import json
import os
import platform
import re
import stat
import uuid
import subprocess
import tempfile
import time
import zipfile
from pathlib import Path

import release
from release import require

HERE = Path(__file__).resolve().parent
PORT = {"blue": 18139, "green": 18140, "proxy": 18138}
SHA = r"[a-f0-9]{40}"


def atomic(path, data, public=False, before_replace=None):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        out.write(data)
        if public:
            os.fchmod(out.fileno(), 0o644)
        out.flush()
        os.fsync(out.fileno())
    try:
        if before_replace:
            before_replace()
        os.replace(out.name, path)
    finally:
        Path(out.name).unlink(missing_ok=True)
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def version(row):
    return f"{row['commit']}-{row['build']}"


def archive(row):
    return Path("releases", version(row) + ".zip")


def features(data):
    with zipfile.ZipFile(io.BytesIO(data)) as bundle, zipfile.ZipFile(
            io.BytesIO(bundle.read("server.jar"))) as jar:
        require("BOOT-INF/classes/studio/plm/app/observability/ClientErrorJournal.class" in jar.namelist(),
                "missing client error journal")
        pdm, = [name for name in jar.namelist() if re.fullmatch(r"BOOT-INF/lib/pdm-[0-9].*\.jar", name)]
        with zipfile.ZipFile(io.BytesIO(jar.read(pdm))) as library:
            require("studio/plm/pdm/shared/SharedVolumeSettings.class" in library.namelist()
                    and "studio/plm/pdm/vault/SharedVolume.class" in library.namelist(),
                    "missing shared volume")


def same_json(actual, expected):
    # Python equality aliases bool, int and float, including in nested dicts.
    return json.dumps(actual, sort_keys=True) == json.dumps(expected, sort_keys=True)


def same_manifest(actual, expected):
    return (type(actual["schema"]) is int and type(actual["build"]) is int
            and all(type(item["bytes"]) is int for item in actual["files"].values())
            and same_json(actual, expected))


def verify(row):
    data = release.read_artifact(archive(row))
    require(same_json(release.digest(data), row["zip"]) and
            same_manifest(release.verify(archive(row), row["commit"], row["build"]), row["manifest"]),
            "retained release mismatch")
    features(data)


def current(row):
    sha = row["commit"]
    require(release.output("git", "ls-remote", "--exit-code", release.REMOTE, "refs/heads/main")
            == f"{sha}\trefs/heads/main" and release.ci(sha) == row["manifest"]["ci"],
            "main or CI moved")


def ingest(sha, build, slot):
    require(re.fullmatch(SHA, sha) and release.positive(build), "invalid identity")
    source = Path("inbox", str(build))
    result = json.loads(release.read_artifact(source / "result.json"))
    row = dict(commit=sha, build=build, slot=slot, manifest=result["manifest"])
    require(result["result"] == "SUCCESS" and result["manual"] is True
            and result["building"] is False and release.positive(result["number"]) and result["number"] == build
            and result["artifacts"] == ["release.zip"] and result["main"] == sha,
            "no final manual success")
    data = release.read_artifact(source / "release.zip")
    row["zip"] = release.digest(data)
    require(same_json(row["zip"], result["zip"]), "archive differs from approved download")
    path = archive(row)
    if not path.exists():
        with tempfile.TemporaryDirectory(dir="releases") as temp:
            staged = Path(temp) / "release.zip"
            staged.write_bytes(data)
            require(same_manifest(release.verify(staged, sha, build), row["manifest"]), "wrong build log")
            features(data)
            atomic(path, data)
    verify(row)
    current(row)
    return row


def chunks(row):
    for name, expected in row["manifest"]["files"].items():
        if name.startswith("web/assets/"):
            yield Path(name.removeprefix("web/")), expected


def assets(row, publish=False):
    # The retained manifest is sufficient to verify the cache even if the ZIP is lost.
    if publish:
        with zipfile.ZipFile(archive(row)) as bundle:
            for path, _ in chunks(row):
                if not path.exists():
                    atomic(path, bundle.read("web/" + path.as_posix()), public=True)
    for path, expected in chunks(row):
        require(release.digest(release.read_artifact(path)) == expected,
                "missing or conflicting retained chunk")


def probe_chunks(row, port, direct=False):
    for path, expected in chunks(row):
        data = request(port, "/" + path.as_posix(), row if direct else None)
        require(release.digest(data) == expected, "wrong chunk")


def request(port, path, row=None, status=200):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        conn.request("GET", path)
        response = conn.getresponse()
        require(response.status == status and
                (status != 503 or response.getheader("X-Plm-Release") is None) and
                (not row or response.getheader("X-Plm-Release") == version(row)), "wrong response")
        return response.read()
    finally:
        conn.close()


def probe(row, proxy=False, adjacent=None):
    port = PORT["proxy" if proxy else row["slot"]]
    if not row:
        request(port, "/", status=503)
        return
    require(json.loads(request(port, "/actuator/health", row))["status"] == "UP", "not healthy")
    require(json.loads(request(port, "/api/v1/auth/me", row, 401))["code"] == "UNAUTHENTICATED",
            "unexpected auth response")
    request(port, "/actuator/prometheus", row, 401)
    index = request(port, "/", row)
    require(release.digest(index) == row["manifest"]["files"]["web/index.html"], "wrong index")
    for item in (row, adjacent):
        if item:
            probe_chunks(item, port, direct=not proxy)


def config(row):
    route = "proxy_pass http://web-" + row["slot"] + ":8080;" if row else "return 503;"
    slot = row["slot"] if row else "empty"
    return (HERE / "nginx.conf").read_text().replace("@ROUTE@", route).replace("@SLOT@", slot).encode()


def marker(epoch):
    require(re.fullmatch("[0-9a-f]{32}", epoch), "invalid epoch")
    return f"server {{ listen 127.0.0.1:18081; return 200 {epoch}; }}\n".encode()


def epoch_file(slot):
    require(slot in ("blue", "green", "empty"), "invalid epoch slot")
    return Path("routes", f"epoch-{slot}.inc")


def settings():
    require(platform.system() == "Linux" and platform.machine() in ("aarch64", "arm64"),
            "Linux ARM64 required")
    options = {}
    for line in release.read_artifact(Path("settings")).decode().splitlines():
        if line and not line.startswith("#"):
            key, value = line.split("=", 1)
            require(key not in options and value, "missing or duplicate setting")
            options[key] = value
    require(set(options) == {"JRE", "NGINX", "VOLUME_SOURCE", "VOLUME_ID", "BIND_ROOT",
                             "BLUE_LOG", "GREEN_LOG", "MYSQL_HOST", "CONFIG_TREE"}, "wrong settings")
    for key in ("JRE", "NGINX"):
        require(re.fullmatch(r"[a-z0-9./_-]+@sha256:[a-f0-9]{64}", options[key]), "pin base")
    require(re.fullmatch(r"[a-zA-Z0-9.-]+", options["MYSQL_HOST"])
            and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}", options["VOLUME_ID"]),
            "invalid host or marker")
    paths = [Path.cwd()]
    for key in ("BIND_ROOT", "VOLUME_SOURCE", "BLUE_LOG", "GREEN_LOG", "CONFIG_TREE"):
        raw = options[key]
        path = Path(raw)
        require(re.fullmatch(r"/[a-zA-Z0-9_./-]+", raw) and str(path) == raw
                and ".." not in path.parts and raw != "/", "invalid path")
        if key == "BIND_ROOT":
            continue
        require(path.resolve(strict=True) == path and path.is_dir() and
                all(not path.is_relative_to(p) and not p.is_relative_to(path)
                    and not path.samefile(p) for p in paths), "overlapping or linked directory")
        paths.append(path)
        if key == "CONFIG_TREE":
            require({p.name for p in path.iterdir()} == {"DB_USER", "DB_PASSWORD", "PLM_METRICS_TOKEN"}
                    and all(p.is_file() and not p.is_symlink() and p.stat().st_size
                            and not p.stat().st_mode & 0o077 for p in path.iterdir()), "invalid configtree")
        else:
            require(path.stat().st_uid == 10001 and stat.S_IMODE(path.stat().st_mode) == 0o700,
                    "wrong directory owner or mode")
    return options


class Runtime:
    def __init__(self):
        self.env = settings()
        self.env.update(STATE=str(Path.cwd()), PATH=os.environ["PATH"], HOME=os.environ["HOME"])
        self.deadline = None

    def docker(self, *args):
        timeout = 300 if not self.deadline else max(0.01, self.deadline - time.monotonic())
        return subprocess.check_output(["docker", "--host", "unix:///var/run/docker.sock", *args],
                                       env=self.env, stderr=subprocess.DEVNULL, timeout=timeout,
                                       text=True).strip()

    def compose(self, *args):
        return self.docker("compose", "--env-file", "/dev/null", "-p", "plm-switch",
                           "-f", str(HERE / "docker-compose.prod.yml"), *args)

    def container(self, service):
        cid = self.compose("ps", "--all", "-q", service)
        require(re.fullmatch("[a-f0-9]{12,64}", cid), "expected one service")
        return cid

    def execute(self, service, *args):
        return self.docker("exec", self.container(service), *args)

    def image(self, name):
        identity = self.docker("image", "inspect", "-f", "{{.Os}}/{{.Architecture}} {{.Id}}", name)
        require(re.fullmatch(r"linux/arm64 sha256:[0-9a-f]{64}", identity), "wrong image")
        return identity.split()[1]

    def build(self, row):
        row["images"] = {}
        with tempfile.TemporaryDirectory() as temp, zipfile.ZipFile(archive(row)) as bundle:
            root = Path(temp)
            for name in row["manifest"]["files"]:
                bundle.extract(name, root)
                (root / name).chmod(0o644)
            for path in (root / "web", root / "web/assets"):
                path.chmod(0o755)
            slot = (HERE / "slot.conf").read_text().replace("@VERSION@", version(row))
            (root / "slot.conf").write_text(slot.replace("@SLOT@", row["slot"]))
            (root / "Dockerfile").write_bytes((HERE / "Dockerfile").read_bytes())
            for kind in ("app", "web"):
                tag = f"plm-switch-{row['slot']}-{version(row)}:{kind}-{time.time_ns()}"
                self.docker("build", "--network=none", "--platform=linux/arm64", "--target", kind,
                            "--build-arg", "JRE=" + self.env["JRE"], "--build-arg",
                            "NGINX=" + self.env["NGINX"], "-t", tag, temp)
                row["images"][kind] = dict(tag=tag, digest=self.image(tag))

    def reusable(self, row):
        for kind in ("app", "web"):
            service = kind + "-" + row["slot"]
            if not self.compose("ps", "-q", service):
                return False
            if self.docker("inspect", "-f", "{{.Image}}", self.container(service)) != row["images"][kind]["digest"]:
                return False
        return True

    def start(self, row):
        slot = row["slot"]
        for kind, image in row["images"].items():
            require(self.image(image["tag"]) == image["digest"], "tag changed")
            self.env[slot.upper() + "_" + kind.upper()] = image["tag"]
        self.drained(slot, preparing=True)
        for kind in ("app", "web"):
            self.compose("up", "-d", "--no-deps", "--no-build", "--pull", "never",
                         "--force-recreate", kind + "-" + slot)

    def expect_candidate(self, row):
        # Identify the serving route without depending on the failed candidate's archive or chunks.
        index = request(PORT["proxy"], "/", row)
        require(release.digest(index) == row["manifest"]["files"]["web/index.html"],
                "unknown proxy response")

    def served_assets(self, row):
        probe_chunks(row, PORT["proxy"])

    def proxy(self):
        info, = json.loads(self.docker("inspect", self.container("proxy")))
        mounts = {m["Destination"]: (m["Source"], m["RW"]) for m in info["Mounts"]}
        require(info["State"]["Running"] and info["Image"] == self.image(self.env["NGINX"])
                and all(mounts["/" + name] == (str(Path.cwd() / name), False)
                        for name in ("assets", "routes")), "wrong proxy")

    def check(self, row):
        slot = row["slot"]
        for kind in ("app", "web"):
            cid = self.container(kind + "-" + slot)
            info, = json.loads(self.docker("inspect", cid))
            require(info["State"]["Running"] and info["Image"] == row["images"][kind]["digest"],
                    "unexpected container")
            if kind == "app":
                mounts = {m["Destination"]: (m["Source"], m["RW"]) for m in info["Mounts"]}
                for target, key in (("/srv/plm", "VOLUME_SOURCE"), ("/run/plm", "CONFIG_TREE"),
                                    ("/var/log/plm", slot.upper() + "_LOG")):
                    require(mounts[target] == (self.env[key], key != "CONFIG_TREE"), "wrong bind")
                env = info["Config"]["Env"]
                require(all(value in env for value in (
                    "PLM_PDM_VOLUME_PROVIDER=shared", "PLM_PDM_VOLUME_ROOT=/srv/plm",
                    "PLM_CLIENT_ERROR_LOG_DIR=/var/log/plm", "SPRING_PROFILES_ACTIVE=prod",
                    "PLM_CACHE_PROVIDER=none", "SPRING_FLYWAY_ENABLED=false",
                    "PLM_PDM_VOLUME_BIND_ROOT=" + self.env["BIND_ROOT"],
                    "DB_URL=jdbc:mysql://" + self.env["MYSQL_HOST"] + "/plm_switch",
                    "PLM_PDM_VOLUME_ID=" + self.env["VOLUME_ID"])), "configuration drift")
                # A source path can be replaced while an old bind still points to its former inode.
                for mount, key in (("/srv/plm", "VOLUME_SOURCE"), ("/var/log/plm", slot.upper() + "_LOG")):
                    source = Path(self.env[key]).stat()
                    require(self.docker("exec", cid, "stat", "-c", "%d:%i", mount)
                            == f"{source.st_dev}:{source.st_ino}", "replaced bind")
                marker = self.docker("exec", cid, "sh", "-ec",
                                     "for d in /srv/plm /srv/plm/objects /srv/plm/staging /var/log/plm; "
                                     'do test -r "$d" && test -w "$d" && test -x "$d" || exit 1; done; '
                                     "test $(wc -l < /srv/plm/.plm-volume) = 1; "
                                     "test $(wc -c < /srv/plm/.plm-volume) = "
                                     + str(len(self.env["VOLUME_ID"]) + 1) + "; cat /srv/plm/.plm-volume")
                require(marker == self.env["VOLUME_ID"], "wrong marker")

    def single_worker(self):
        self.execute("proxy", "sh", "-ec",
                     'set -- $(cat /proc/1/task/1/children); test "$#" = 1')

    def exited(self, service, cid):
        info, = json.loads(self.docker("inspect", cid))
        labels = info["Config"]["Labels"]
        state = info["State"]
        require(info["Id"] == cid and labels["com.docker.compose.project"] == "plm-switch"
                and labels["com.docker.compose.service"] == service and state["Restarting"] is False
                and state["Paused"] is False and state["Dead"] is False, "uncertain container")
        if state["Status"] == "running" and state["Running"] is True:
            return False
        require(state["Status"] == "exited" and state["Running"] is False and state["Pid"] == 0
                and info["HostConfig"]["RestartPolicy"]["Name"] == "no", "unsafe exit")
        return True

    def drained(self, slot, preparing=False):
        self.single_worker()
        services = {}
        for kind in ("web", "app"):
            service = kind + "-" + slot
            cid = self.compose("ps", "--all", "-q", service)
            if not cid:
                require(preparing, "missing container after switch")
                continue
            require(re.fullmatch("[a-f0-9]{64}", cid), "ambiguous container")
            stopped = self.exited(service, cid)
            services[service] = (cid, stopped)
            if stopped:
                self.confirm_exit(service, cid)
        self.single_worker()
        for service, (cid, stopped) in services.items():
            require(self.container(service) == cid and self.exited(service, cid) == stopped,
                    "container changed during drain")
            if not stopped:
                sockets = self.docker("exec", cid, "cat", "/proc/net/tcp", "/proc/net/tcp6")
                require("local_address" in sockets and all(
                    cols[3] in ("0A", "06") for line in sockets.splitlines()
                    if (cols := line.split()) and cols[1].endswith(":1F90")), "requests remain")

    def init(self):
        for slot in ("blue", "green", "empty"):
            if not epoch_file(slot).exists():
                atomic(epoch_file(slot), marker(uuid.uuid4().hex), public=True)
        if self.compose("ps", "--all", "-q"):
            require(self.compose("ps", "--all", "--services") == "proxy", "project already exists")
            self.proxy()
            return
        self.compose("up", "-d", "--no-build", "--pull", "never", "proxy")

    def validate(self, data):
        atomic(Path("routes/test.conf"), data, public=True)
        self.execute("proxy", "nginx", "-t", "-c", "/routes/test.conf")

    def stage_epoch(self):
        # Slot-specific includes prevent a late reader of the candidate route
        # from loading the recovery marker for a different destination.
        epoch = uuid.uuid4().hex
        atomic(epoch_file(self.route_slot), marker(epoch), public=True)
        self.staged = epoch
        self.record_stage(epoch)

    def arm_epoch(self):
        self.record_signal(self.staged)
        self.check_epoch_file(self.route_slot, self.staged)

    def check_epoch_file(self, slot, epoch):
        require(release.read_artifact(epoch_file(slot)) == marker(epoch), "changed marker")

    def observed_epoch(self):
        value = self.execute("proxy", "curl", "-q", "--noproxy", "*", "-fsS", "--max-time", "2",
                             "http://127.0.0.1:18081/")
        require(re.fullmatch("[0-9a-f]{32}", value), "unknown proxy generation")
        return value

    def verify_epoch(self, slot, epoch):
        self.check_epoch_file(slot, epoch)
        for attempt in range(12):
            if self.observed_epoch() == epoch:
                return
            if attempt < 11:
                time.sleep(0.25)
        raise TimeoutError("application unconfirmed; resume without sending another signal")

    def check_source_epoch(self, slot):
        self.check_epoch_file(slot, self.source_epoch)
        require(self.observed_epoch() == self.source_epoch, "source generation changed")

    def route(self, data):
        cid = self.container("proxy")
        self.proxy()
        self.source_epoch = self.observed_epoch()
        if self.prepared_epoch:
            self.staged = self.prepared_epoch
            self.check_epoch_file(self.route_slot, self.staged)
        elif not self.defer_epoch:
            self.stage_epoch()
        self.validate(data)
        require(self.container("proxy") == cid, "proxy changed during validation")
        atomic(Path("routes/live.conf"), data, public=True,
               before_replace=lambda: self.route_guard(False))
        require(self.container("proxy") == cid, "proxy changed")
        if self.route_guard(True):
            # Only this scope is provably before dispatch. A command error or
            # interruption after it must retain the intent for reconciliation.
            try:
                if self.defer_epoch:
                    # A file-only rollback must leave the serving marker intact.
                    self.stage_epoch()
                    self.validate(data)
                self.arm_epoch()
                self.proxy()
                require(self.container("proxy") == cid, "proxy changed before reload")
                send = self.route_guard(True)
                self.final_guard()
            except (Exception, KeyboardInterrupt):
                self.cancel_signal()
                raise
            if not send:
                self.cancel_signal()
                return False
            self.docker("exec", cid, "nginx", "-c", "/routes/live.conf", "-s", "reload")
            return True
        return False
