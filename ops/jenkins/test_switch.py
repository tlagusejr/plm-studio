import contextlib
import fcntl
import http.server
import io
import json
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import zipfile
from pathlib import Path
from unittest.mock import Mock, patch

import release
import runtime as rt
import switch as sw
from test_release import artifacts, SHA, OTHER

CI = dict(id=10, run_number=20, run_attempt=1)


def synthetic(sha, build, compatible=True):
    path = Path("inbox", str(build))
    path.mkdir(parents=True)
    with tempfile.TemporaryDirectory() as temp, contextlib.chdir(temp):
        artifacts()
        jar = Path("plm-app/build/libs/app.jar")
        if compatible:
            with zipfile.ZipFile(jar) as source:
                entries = {name: source.read(name) for name in source.namelist()}
            pdm = "BOOT-INF/lib/pdm-1.jar"
            lib = io.BytesIO(entries[pdm])
            with zipfile.ZipFile(lib, "a") as nested:
                for name in ("shared/SharedVolumeSettings", "vault/SharedVolume"):
                    nested.writestr("studio/plm/pdm/" + name + ".class", b"demo")
            entries[pdm] = lib.getvalue()
            entries["BOOT-INF/classes/studio/plm/app/observability/ClientErrorJournal.class"] = b"demo"
            with zipfile.ZipFile(jar, "w") as bundle:
                for name, data in entries.items():
                    bundle.writestr(name, data)
        Path("frontend/dist/assets/" + sha + ".js").write_text(sha)
        manifest = release.package(Path("release.zip"), sha, build, CI,
                                   (jar, release.inspect(release.collect(jar))))
        data = Path("release.zip").read_bytes()
    (path / "release.zip").write_bytes(data)
    (path / "result.json").write_text(json.dumps(dict(manifest=manifest, manual=True, building=False,
        result="SUCCESS", number=build, artifacts=["release.zip"], main=sha, zip=release.digest(data))))


class SwitchTest(unittest.TestCase):
    def setUp(self):
        self.enterContext(contextlib.chdir(Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()))
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.enterContext(patch.object(release, "ci", return_value=CI))
        self.main = self.enterContext(patch.object(release, "output"))
        self.enterContext(patch.object(sw, "confirm"))
        self.enterContext(patch.object(time, "sleep"))
        self.probe = self.enterContext(patch.object(rt, "probe"))
        self.host = Mock(spec=rt.Runtime)
        self.host.init.side_effect = lambda: sw.LIVE.write_bytes(rt.config(None))
        self.host.route.side_effect = sw.LIVE.write_bytes
        self.host.reusable.return_value = False
        self.host.image.side_effect = lambda name: name
        self.host.build.side_effect = lambda row: row.update(
            images={kind: dict(tag=kind, digest=kind) for kind in ("app", "web")})
        Path("approvals").mkdir()
        sw.run(self.host, "init", "init")
        synthetic(SHA, 1)
        synthetic(OTHER, 2)

    def state(self):
        return json.loads(sw.STATE.read_bytes())

    def approve(self, token, sha, number, missing=None):
        self.main.return_value = sha + "\trefs/heads/main"
        old = self.state()["active"]
        doc = {"id": token, "from": rt.version(old) if old else "empty", "to": f"{sha}-{number}",
               "expires": int(time.time()) + 600, "checks": {k: k != missing for k in sw.SAFETY}}
        Path("approvals", token + ".json").write_text(json.dumps(doc))

    def first(self):
        self.approve("first", SHA, 1)
        sw.run(self.host, "deploy", "first", SHA, 1)

    def test_bootstrap_retry_switch_and_rollback(self):
        with self.assertRaises(ValueError):
            sw.run(self.host, "rollback", "none")
        self.first()
        sw.run(self.host, "deploy", "first", SHA, 1)
        self.host.route.assert_called_once()
        with self.assertRaises(ValueError):
            sw.run(self.host, "deploy", "duplicate", SHA, 1)
        self.approve("next", OTHER, 2)
        sw.run(self.host, "deploy", "next", OTHER, 2)
        self.assertEqual(self.state()["active"]["slot"], "green")
        self.approve("back", SHA, 1)
        self.host.reusable.return_value = True
        sw.run(self.host, "rollback", "back")
        sw.run(self.host, "rollback", "back")
        self.assertEqual(self.host.start.call_count, 2)
        self.assertEqual(self.host.build.call_count, 2)
        self.assertEqual(self.state()["active"]["commit"], SHA)
        self.assertEqual(self.state()["previous"]["commit"], OTHER)
        self.assertTrue(Path("assets", OTHER + ".js").exists())

    def test_missing_approval_or_boundary_writes(self):
        self.first()
        for key in sw.SAFETY:
            self.approve(key, OTHER, 2, key)
            with self.assertRaises(ValueError):
                sw.run(self.host, "deploy", key, OTHER, 2)
        self.host.route.assert_called_once()
        self.host.start.assert_called_once()

    def test_failed_result_wrong_log_or_changed_ci(self):
        path = Path("inbox/1/result.json")
        result = json.loads(path.read_bytes())
        for key, value in (("manual", False), ("building", True), ("result", "FAILURE"),
                           ("artifacts", []), ("manifest", {}), ("number", 2), ("zip", {})):
            path.write_text(json.dumps(dict(result, **{key: value})))
            with self.assertRaises(ValueError):
                rt.ingest(SHA, 1, "blue")
        path.write_text(json.dumps(result))
        self.main.return_value = SHA + "\trefs/heads/main"
        with patch.object(release, "ci", return_value=dict(CI, run_attempt=2)), self.assertRaises(ValueError):
            rt.ingest(SHA, 1, "blue")
        synthetic(OTHER, 3, False)
        with self.assertRaisesRegex(ValueError, "journal"):
            rt.ingest(OTHER, 3, "green")
        self.host.route.assert_not_called()

    def test_missing_old_chunk_is_not_repaired_by_candidate(self):
        self.first()
        Path("assets/child.js").unlink()
        self.approve("next", OTHER, 2)
        with self.assertRaises(ValueError):
            sw.run(self.host, "deploy", "next", OTHER, 2)
        self.assertFalse(Path("assets/child.js").exists())
        self.host.route.assert_called_once()

    def test_preflight_preserves_live(self):
        self.first()
        old = sw.LIVE.read_bytes()
        self.host.validate.side_effect = ValueError()
        self.approve("next", OTHER, 2)
        with self.assertRaises(ValueError):
            sw.run(self.host, "deploy", "next", OTHER, 2)
        self.assertEqual(sw.LIVE.read_bytes(), old)
        self.assertEqual(self.state()["jobs"]["next"]["status"], "rejected")
        self.host.route.assert_called_once()

    def test_post_failure_keeps_candidate_running(self):
        self.first()
        old = sw.LIVE.read_bytes()
        self.approve("next", OTHER, 2)

        def response(row, proxy=False, adjacent=None):
            if proxy and row["commit"] == OTHER:
                raise RuntimeError()

        self.probe.side_effect = response
        with self.assertRaises(RuntimeError):
            sw.run(self.host, "deploy", "next", OTHER, 2)
        self.assertEqual(sw.LIVE.read_bytes(), old)
        self.assertEqual(self.state()["jobs"]["next"]["status"], "restored")
        self.assertIsNone(self.state()["previous"])
        self.assertEqual(self.host.start.call_count, 2)

    def damage_after_reload(self, path):
        self.first()
        old = sw.LIVE.read_bytes()
        self.approve("next", OTHER, 2)
        original = []

        def damage(label, _):
            if label.startswith("실제 기존 화면"):
                original.append(path.read_bytes())
                path.write_bytes(b"damaged")

        with patch.object(sw, "confirm", side_effect=damage), self.assertRaises(ValueError):
            sw.run(self.host, "deploy", "next", OTHER, 2)
        self.assertEqual(self.state()["active"]["commit"], SHA)
        self.assertIsNone(self.state()["previous"])
        self.assertNotIn("next", self.state()["jobs"])
        self.assertEqual(path.read_bytes(), b"damaged")
        return old, original[0]

    def candidate_damage(self, path, failed, intact):
        old, original = self.damage_after_reload(path)
        self.assertEqual(sw.LIVE.read_bytes(), old)
        pending = self.state()["pending"]
        self.assertEqual(pending["phase"], "restored")
        report = pending["recovery"][-1]
        self.assertEqual(report[failed], "failed")
        self.assertEqual(report[intact], "verified")
        self.assertEqual(report["postcheck"], "pending")
        with self.assertRaises(ValueError):
            sw.run(self.host, "resume", "next")
        self.assertEqual(path.read_bytes(), b"damaged")
        path.rename(Path("quarantined"))
        path.write_bytes(original)
        sw.run(self.host, "resume", "next")
        job = self.state()["jobs"]["next"]
        self.assertEqual(job["status"], "restored")
        self.assertEqual(job["recovery"][0], report)
        self.assertEqual(job["recovery"][-1]["postcheck"], "verified")
        self.assertEqual(Path("quarantined").read_bytes(), b"damaged")
        self.assertEqual(self.host.route.call_count, 3)
        self.assertEqual(self.host.start.call_count, 2)

    def test_candidate_only_chunk_does_not_block_safe_route(self):
        self.candidate_damage(Path("assets", OTHER + ".js"), "candidateAssets", "candidateArchive")

    def test_candidate_only_archive_does_not_invalidate_served_chunks(self):
        self.candidate_damage(Path("releases", OTHER + "-2.zip"), "candidateArchive", "candidateAssets")

    def test_damaged_shared_chunk_blocks_route_change(self):
        old, _ = self.damage_after_reload(Path("assets/child.js"))
        self.assertNotEqual(sw.LIVE.read_bytes(), old)
        self.assertEqual(self.state()["pending"]["phase"], "armed")
        self.assertEqual(self.host.route.call_count, 2)

    def test_damaged_old_only_chunk_blocks_route_change(self):
        old, _ = self.damage_after_reload(Path("assets", SHA + ".js"))
        self.assertNotEqual(sw.LIVE.read_bytes(), old)
        self.assertEqual(self.state()["pending"]["phase"], "armed")

    def test_proxy_missing_old_asset_prevents_automatic_restore(self):
        self.host.served_assets.side_effect = ValueError("old asset unavailable on proxy")
        old, _ = self.damage_after_reload(Path("assets", OTHER + ".js"))
        self.assertNotEqual(sw.LIVE.read_bytes(), old)
        self.assertEqual(self.state()["pending"]["phase"], "armed")
        self.assertEqual(self.host.served_assets.call_args.args[0]["commit"], SHA)

    def test_approval_withdrawn_at_postcheck_blocks_automatic_restore(self):
        self.first()
        self.approve("next", OTHER, 2)

        def withdraw(label, _):
            if label.startswith("실제 기존 화면"):
                self.approve("next", OTHER, 2, "no-rewind")

        with patch.object(sw, "confirm", side_effect=withdraw), self.assertRaises(ValueError):
            sw.run(self.host, "deploy", "next", OTHER, 2)
        pending = self.state()["pending"]
        self.assertEqual(sw.LIVE.read_bytes(), rt.config(pending["target"]))
        self.assertEqual(pending["phase"], "armed")
        self.assertEqual(self.host.route.call_count, 2)

    def test_interrupted_reload_requires_safe_resume(self):
        self.first()
        old = sw.LIVE.read_bytes()
        self.approve("next", OTHER, 2)

        def crash(data):
            sw.LIVE.write_bytes(data)
            raise SystemExit()

        self.host.route.side_effect = crash
        with self.assertRaises(SystemExit):
            sw.run(self.host, "deploy", "next", OTHER, 2)
        with self.assertRaises(ValueError):
            sw.run(self.host, "deploy", "other", OTHER, 2)
        self.host.route.side_effect = sw.LIVE.write_bytes
        self.approve("next", OTHER, 2, "no-rewind")
        with self.assertRaises(ValueError):
            sw.run(self.host, "resume", "next")
        self.assertNotEqual(sw.LIVE.read_bytes(), old)
        self.approve("next", OTHER, 2)
        sw.run(self.host, "resume", "next")
        self.assertEqual(sw.LIVE.read_bytes(), old)
        self.assertEqual(self.host.start.call_count, 2)

    def test_init_retry_and_interrupted_prepare(self):
        sw.run(self.host, "init", "init")
        self.host.init.assert_called_once()
        self.approve("first", SHA, 1)
        self.host.start.side_effect = SystemExit()
        with self.assertRaises(SystemExit):
            sw.run(self.host, "deploy", "first", SHA, 1)
        sw.run(self.host, "resume", "first")
        self.host.start.assert_called_once()
        self.host.route.assert_not_called()
        self.assertIsNone(self.state()["active"])

    def test_pending_requests_prevent_promotion_and_unsafe_reuse(self):
        self.first()
        self.approve("next", OTHER, 2)
        self.host.drained.side_effect = ValueError("requests remain")
        with self.assertRaises(ValueError):
            sw.run(self.host, "deploy", "next", OTHER, 2)
        self.assertEqual(self.state()["active"]["commit"], SHA)
        self.assertEqual(self.state()["pending"]["phase"], "restored")
        self.host.drained.side_effect = None
        sw.run(self.host, "resume", "next")
        self.assertEqual(self.host.route.call_count, 3)
        self.assertEqual(self.host.start.call_count, 2)

    def test_wrong_image_or_missing_rollback_material(self):
        self.first()
        self.approve("next", OTHER, 2)
        sw.run(self.host, "deploy", "next", OTHER, 2)
        self.approve("back", SHA, 1)
        self.host.image.side_effect = None
        self.host.image.return_value = "changed"
        with self.assertRaises(ValueError):
            sw.run(self.host, "rollback", "back")
        self.assertEqual(self.state()["active"]["commit"], OTHER)
        self.assertEqual(self.host.route.call_count, 2)

    def test_image_context_contains_only_verified_files_and_templates(self):
        self.approve("first", SHA, 1)
        row = rt.ingest(SHA, 1, "blue")
        host = object.__new__(rt.Runtime)
        host.env = {"JRE": "jre", "NGINX": "nginx"}
        host.image = Mock(return_value="sha256:" + "1" * 64)

        def build(*args):
            self.assertEqual(args[0], "build")
            self.assertIn("--network=none", args)
            root = Path(args[-1])
            self.assertEqual({str(p.relative_to(root)) for p in root.rglob("*") if p.is_file()},
                             set(row["manifest"]["files"]) | {"Dockerfile", "slot.conf"})
            for key, expected in row["manifest"]["files"].items():
                self.assertEqual(release.digest((root / key).read_bytes()), expected)
            self.assertIn(rt.version(row), (root / "slot.conf").read_text())

        host.docker = Mock(side_effect=build)
        host.build(row)
        self.assertEqual(host.docker.call_count, 2)
        self.assertEqual(set(row["images"]), {"app", "web"})

    def test_changed_bind_or_cache_stops_readiness(self):
        host = object.__new__(rt.Runtime)
        host.env = dict(VOLUME_SOURCE="assets", BLUE_LOG="routes", CONFIG_TREE="config",
                        MYSQL_HOST="synthetic", VOLUME_ID="demo", BIND_ROOT="/files")
        host.container = Mock(return_value="cid")
        mounts = [dict(Destination=dst, Source=src, RW=rw) for dst, src, rw in
                  [("/srv/plm", "other", True), ("/run/plm", "config", False),
                   ("/var/log/plm", "routes", True)]]
        info = {"State": {"Running": True}, "Image": "app", "Mounts": mounts,
                "Config": {"Env": ["PLM_CACHE_PROVIDER=caffeine"]}}
        host.docker = Mock(side_effect=lambda *args: json.dumps([info]))
        row = {"slot": "blue", "images": {"app": {"digest": "app"}}}
        with self.assertRaisesRegex(ValueError, "bind"):
            host.check(row)
        mounts[0]["Source"] = "assets"
        with self.assertRaisesRegex(ValueError, "configuration"):
            host.check(row)

    def test_exclusive_lock(self):
        with open("lock", "a") as lock, patch.object(sys, "argv", ["switch", "deploy", str(Path.cwd()), "x", "--init"]):
            fcntl.flock(lock, fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError):
                sw.main()

    def test_old_worker_and_tcp_request_block_slot_reuse(self):
        host = object.__new__(rt.Runtime)
        host.compose = Mock(return_value="container")
        host.execute = Mock(side_effect=subprocess.CalledProcessError(1, "mock"))
        with self.assertRaises(subprocess.CalledProcessError):
            host.drained("green")
        host.execute = Mock(side_effect=["", "sl local_address remote_address st\n0: 0000:1F90 00:01 01"])
        with self.assertRaises(ValueError):
            host.drained("green")


class LoopbackTest(unittest.TestCase):
    def test_actual_status_and_version(self):
        row = dict(commit=SHA, build=1, slot="blue", manifest={"files": {
            "web/index.html": release.digest(b"synthetic"),
            "web/assets/new.js": release.digest(b"chunk")}})
        old = {"manifest": {"files": {"web/assets/old.js": release.digest(b"old")}}}
        responses = {"/actuator/health": b'{"status":"UP"}',
                     "/api/v1/auth/me": b'{"code":"UNAUTHENTICATED"}',
                     "/assets/new.js": b"chunk", "/assets/old.js": b"old"}

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(401 if self.path in ("/api/v1/auth/me", "/actuator/prometheus") else 200)
                self.send_header("X-Plm-Release", rt.version(row))
                self.end_headers()
                self.wfile.write(responses.get(self.path, b"synthetic"))

            def log_message(self, *_):
                pass

        with socketserver.TCPServer(("127.0.0.1", 0), Handler) as server:
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, args=(0.02,))
            thread.start()
            try:
                self.assertEqual(rt.request(port, "/", row), b"synthetic")
                with patch.dict(rt.PORT, blue=port, proxy=port):
                    rt.probe(row)
                    rt.probe(row, True, old)
                    responses["/assets/old.js"] = b"wrong"
                    with self.assertRaisesRegex(ValueError, "chunk"):
                        rt.probe(row, True, old)
                with self.assertRaises(ValueError):
                    rt.request(port, "/", dict(row, build=2))
            finally:
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()
