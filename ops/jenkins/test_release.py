import contextlib
import json
import hashlib
import io
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import release as r

SHA = "a" * 40
OTHER = "b" * 40


def artifacts():
    libs = Path("plm-app/build/libs")
    libs.mkdir(parents=True)
    with zipfile.ZipFile(libs / "app.jar", "w") as jar:
        jar.writestr("META-INF/MANIFEST.MF",
                     "Main-Class: org.springframework.boot.loader.launch.JarLauncher\r\n"
                     "Start-Class: studio.plm.PlmStudioApplicationKt\r\n")
        for name in ("org/springframework/boot/loader/launch/JarLauncher.class",
                     "BOOT-INF/classes/studio/plm/PlmStudioApplicationKt.class"):
            jar.writestr(name, b"\xca\xfe\xba\xbe")
        jar.writestr("BOOT-INF/classes/studio/plm/PlmStudioApplication.class", b"\xca\xfe\xba\xbe")
        names = []
        for lib in ("plm-core", "pms", "pdm", "spring-boot", "flyway-core", "flyway-mysql",
                    "kotlin-stdlib", "mysql-connector-j"):
            name = f"BOOT-INF/lib/{lib}-1.jar"
            names.append(f'- "{name}"')
            buffer = io.BytesIO()
            with zipfile.ZipFile(buffer, "w") as nested:
                nested.writestr("demo.class", b"demo")
                if lib in ("plm-core", "pms", "pdm"):
                    migration = f"db/migration/{lib.removeprefix('plm-')}/V1__demo.sql"
                    source = Path(lib, "src/main/resources", migration)
                    source.parent.mkdir(parents=True)
                    source.write_bytes(b"demo")
                    nested.writestr(migration, b"demo")
            jar.writestr(name, buffer.getvalue())
        jar.writestr("BOOT-INF/classpath.idx", "\n".join(names))
    dist = Path("frontend/dist")
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text('<script src="/assets/demo.js"></script>')
    (dist / "assets/demo.js").write_text('import("./PdmBomPage-demo.js")')
    (dist / "assets/PdmBomPage-demo.js").write_text('import "./child.js"')
    (dist / "assets/child.js").write_text("demo")
    (dist / "assets/PdmBomPage-demo.css").write_text("body{}")
    records = {}
    for path in dist.rglob("*"):
        if path.is_file():
            data = path.read_bytes()
            records[str(path.relative_to(dist))] = dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
    Path("frontend/.plm-output.json").write_text(json.dumps(records))


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        self.enterContext(contextlib.chdir(self.enterContext(tempfile.TemporaryDirectory())))
        self.enterContext(patch.object(r, "runtime"))
        self.git = self.enterContext(patch.object(r, "output"))
        self.git.side_effect = [r.REMOTE, SHA, SHA + "\trefs/heads/main", "", "",
                                r.REMOTE, SHA, SHA + "\trefs/heads/main", ""]
        self.api = self.enterContext(patch.object(r, "api"))
        self.run_command = self.enterContext(patch.object(subprocess, "run"))
        status = dict(head_branch="main", head_sha=SHA, status="completed", conclusion="success")
        repo = {"full_name": r.REPO}
        self.run = dict(**status, id=12, run_number=5, run_attempt=2, event="push",
                        path=".github/workflows/ci.yml", repository=repo, head_repository=repo)
        self.jobs = [dict(**status, run_id=12, run_attempt=2, name=name) for name in sorted(r.JOBS)]
        self.api.side_effect = lambda path: ({"workflow_runs": [self.run]} if "workflows/" in path
                                            else {"total_count": len(self.jobs), "jobs": self.jobs})
        r.ARCHIVE.write_bytes(b"previous good archive")

    def rejected(self, error=ValueError):
        with self.assertRaises(error):
            r.release(SHA, 42)
        self.assertEqual(r.ARCHIVE.read_bytes(), b"previous good archive")

    def test_success(self):
        artifacts()
        manifest = r.release(SHA, 42)
        self.assertEqual(r.verify(r.ARCHIVE, SHA, 42), manifest)
        self.assertEqual(manifest["ci"], {"id": 12, "run_number": 5, "run_attempt": 2})
        self.assertEqual(set(manifest["files"]), {"server.jar", "web/index.html", "web/assets/demo.js",
            "web/assets/PdmBomPage-demo.js", "web/assets/PdmBomPage-demo.css", "web/assets/child.js"})
        self.assertEqual([call.args[0] for call in self.run_command.call_args_list], [
            ["./gradlew", "--no-daemon", "--parallel", "--max-workers=2", "clean", "check",
             ":plm-app:bootJar", "--warning-mode", "all"],
            ["npm", "ci"], ["npm", "run", "test:run"], ["npm", "run", "build", "--", "--config", ".plm-vite.mjs"]])
        self.assertIn("runs/12/attempts/2/jobs?", self.api.call_args_list[1].args[0])

    def test_missing_duplicate_or_wrong_jobs(self):
        original = self.jobs.copy()
        for jobs in ([], original[:-1], original + original[:1], original[:-1] + original[:1]):
            self.jobs = jobs
            with self.assertRaises(ValueError):
                r.ci(SHA)
        for key, value in (("head_sha", OTHER), ("run_id", 13), ("run_attempt", 1),
                           ("status", "queued"), ("conclusion", "failure"), ("conclusion", "cancelled")):
            self.jobs = [dict(original[0], **{key: value}), *original[1:]]
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                r.ci(SHA)

    def test_wrong_workflow(self):
        original = self.run
        for key, value in (("head_branch", "topic"), ("head_sha", OTHER), ("event", "pull_request"),
                           ("status", "in_progress"), ("conclusion", None), ("path", "another.yml"),
                           ("head_repository", {"full_name": "fork/project"})):
            self.run = dict(original, **{key: value})
            with self.subTest(key=key), self.assertRaises(ValueError):
                r.ci(SHA)
        self.api.side_effect = [{"workflow_runs": []}]
        self.rejected()
        self.run_command.assert_not_called()

    def test_invalid_checkout(self):
        for values in (["other"], [r.REMOTE, OTHER], [r.REMOTE, SHA, OTHER + "\trefs/heads/main"],
                       [r.REMOTE, SHA, SHA + "\trefs/heads/main", "modified"],
                       [r.REMOTE, SHA, SHA + "\trefs/heads/main", "", "old files"]):
            self.git.side_effect = values
            self.rejected()
        self.run_command.assert_not_called()

    def test_main_moved(self):
        artifacts()
        self.git.side_effect = [r.REMOTE, SHA, SHA + "\trefs/heads/main", "", "",
                                r.REMOTE, SHA, OTHER + "\trefs/heads/main"]
        self.rejected()

    def test_ci_changed_before_publication(self):
        artifacts()
        with patch.object(r, "ci", side_effect=[dict(id=12, run_number=5, run_attempt=n)
                                                for n in (2, 3)]):
            self.rejected()

    def test_api_unavailable(self):
        self.api.side_effect = TimeoutError()
        self.rejected(TimeoutError)
        self.run_command.assert_not_called()

    def test_bad_input_before_git(self):
        for sha in ("main", SHA.upper(), SHA[:7], SHA + "\n", "a" * 39 + ";"):
            with self.assertRaises(ValueError):
                r.release(sha, 42)
        self.git.assert_not_called()

    def test_failed_server_or_web(self):
        artifacts()
        for index in range(4):
            self.git.side_effect = [r.REMOTE, SHA, SHA + "\trefs/heads/main", "", ""]
            self.run_command.side_effect = [None] * index + [subprocess.CalledProcessError(1, "build")]
            self.rejected(subprocess.CalledProcessError)

    def test_missing_bom_js(self):
        artifacts()
        Path("frontend/dist/assets/PdmBomPage-demo.js").unlink()
        self.rejected()

    def test_missing_bom_css(self):
        artifacts()
        Path("frontend/dist/assets/PdmBomPage-demo.css").unlink()
        self.rejected()

    def test_extra_bom_chunk(self):
        artifacts()
        Path("frontend/dist/assets/PdmBomPage-other.js").write_text('import "./other.js"')
        self.rejected()

    def test_swapped_bom_chunk(self):
        artifacts()
        Path("frontend/dist/assets/PdmBomPage-demo.js").write_text('import "./other.js"')
        self.rejected()

    def test_missing_application_class(self):
        self.reject_missing_entry("/PlmStudioApplication.class")

    def test_missing_library(self):
        self.reject_missing_entry("/flyway-core-1.jar")

    def reject_missing_entry(self, suffix):
        artifacts()
        path = Path("plm-app/build/libs/app.jar")
        with zipfile.ZipFile(path) as jar:
            entries = {n: jar.read(n) for n in jar.namelist() if not n.endswith(suffix)}
        with zipfile.ZipFile(path, "w") as jar:
            for name, data in entries.items():
                jar.writestr(name, data)
        self.rejected()

    def test_missing_transitive_chunk(self):
        artifacts()
        Path("frontend/dist/assets/child.js").unlink()
        self.rejected()

    def test_empty_css(self):
        artifacts()
        Path("frontend/dist/assets/PdmBomPage-demo.css").write_bytes(b"")
        self.rejected()

    def test_server_changed_during_web_build(self):
        artifacts()

        def mutate(args, **kwargs):
            if args == ["npm", "ci"]:
                with zipfile.ZipFile("plm-app/build/libs/app.jar", "a") as jar:
                    jar.writestr("extra", b"unexpected")

        self.run_command.side_effect = mutate
        self.rejected()

    def test_change_after_build_before_package(self):
        artifacts()
        snapshot = r.build()
        Path("frontend/dist/assets/child.js").write_bytes(b"swap")
        with self.assertRaisesRegex(ValueError, "changed after build"):
            r.package(Path("new.zip"), SHA, 42, {}, snapshot)
        self.assertFalse(Path("new.zip").exists())

    def test_missing_migration(self):
        artifacts()
        Path("pdm/src/main/resources/db/migration/pdm/V1__demo.sql").write_bytes(b"different")
        self.rejected()

    def test_invalid_jar(self):
        artifacts()
        Path("plm-app/build/libs/app.jar").write_bytes(b"invalid")
        self.rejected(zipfile.BadZipFile)

    def test_duplicate_jar(self):
        artifacts()
        Path("plm-app/build/libs/old.jar").touch()
        self.rejected()

    def test_unexpected_files(self):
        artifacts()
        Path("frontend/dist/config.yml").write_text("demo")
        self.rejected()

    def test_missing_asset(self):
        artifacts()
        Path("frontend/dist/assets/demo.js").unlink()
        self.rejected()

    def test_symlink(self):
        artifacts()
        Path("frontend/dist/assets/extra.js").symlink_to("demo.js")
        self.rejected()

    def test_rewritten_manifest_after_publication(self):
        artifacts()
        manifest = r.release(SHA, 42)
        with zipfile.ZipFile(r.ARCHIVE) as archive:
            files = {name: archive.read(name) for name in archive.namelist()}
        files["web/assets/child.js"] = b"replacement"
        manifest["files"]["web/assets/child.js"] = r.digest(files["web/assets/child.js"])
        files["manifest.json"] = json.dumps(manifest)
        with zipfile.ZipFile(r.ARCHIVE, "w") as archive:
            for name, data in files.items():
                archive.writestr(name, data)
        with patch("sys.argv", ["release.py", "confirm", SHA, "42"]):
            with self.assertRaisesRegex(ValueError, "differs from original build"):
                r.main()

    def test_tampering(self):
        artifacts()
        r.release(SHA, 42)
        with zipfile.ZipFile(r.ARCHIVE) as archive:
            files = {name: archive.read(name) for name in archive.namelist()}
        for name, value in (("web/assets/demo.js", b"changed"), ("manifest.json", json.dumps(
                dict(json.loads(files["manifest.json"]), commit=OTHER)))):
            with zipfile.ZipFile(r.ARCHIVE, "w") as archive:
                for key, data in files.items():
                    archive.writestr(key, value if key == name else data)
            with self.assertRaises(ValueError):
                r.verify(r.ARCHIVE, SHA, 42)


if __name__ == "__main__":
    unittest.main()
