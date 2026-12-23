"""임시 Git 저장소에서 실제 게이트를 실행한다. 위반은 실패하고 정상 추가는 통과해야 한다."""
import contextlib
import io
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import migration_gate  # noqa: E402

OLD = "plm-core/src/main/resources/db/migration/core/V202612220100__core_init.sql"
OLD2 = "pms/src/main/resources/db/migration/pms/V202612220200__pms.sql"
PDM = "pdm/src/main/resources/db/migration/pdm"
LIST = "docs/pdm/migration-baselines.json"


class MigrationGateTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        """기준 저장소는 한 번만 만들고 테스트마다 통째로 복사해 격리한다."""
        cls.temp = Path(tempfile.mkdtemp(prefix="plm-gate-"))
        cls.addClassCleanup(cls.remove)
        cls().build(cls.temp / "template")

    def setUp(self):
        self.repo = self.temp / self._testMethodName
        shutil.copytree(self.temp / "template", self.repo)
        self.base = self.git("rev-parse", "HEAD~1")

    def build(self, repo):
        self.repo = repo
        repo.mkdir()
        self.git("init", "-q", "-b", "work")
        self.write(".gitattributes", "* text=auto eol=lf\n")
        self.write(OLD, "CREATE TABLE a (id INT);\n")
        self.write(OLD2, "CREATE TABLE b (id INT);\n")
        self.baselines(self.commit("base"))
        self.commit("gate")

    @classmethod
    def remove(cls):
        def writable(function, path, _):
            os.chmod(path, stat.S_IWRITE)
            function(path)

        shutil.rmtree(cls.temp, onexc=writable)

    def git(self, *args):
        options = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"]
        return subprocess.run(["git", "-C", str(self.repo), *options, *args], check=True, capture_output=True, text=True).stdout.strip()

    def write(self, path, text):
        file = self.repo / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(text.encode())

    def commit(self, message):
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", message)
        return self.git("rev-parse", "HEAD")

    def baselines(self, *commits):
        self.write(LIST, json.dumps({"baselines": [{"commit": c} for c in commits]}))

    def gate(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = migration_gate.main(["--repo", str(self.repo), *args])
        return code, out.getvalue()

    def passes(self, *args):
        code, out = self.gate(*args)
        self.assertEqual(0, code, out)
        return out

    def fails(self, expected, *args):
        code, out = self.gate(*args)
        self.assertEqual(1, code, out)
        self.assertIn(expected, out)
        return out

    def both(self, expected):
        """커밋 전 작업 트리와 커밋 뒤 HEAD에서 모두 실패해야 한다."""
        self.fails("작업 트리: " + expected)
        self.commit("change")
        self.fails("HEAD: " + expected)

    def test_unchanged_and_new_version_pass(self):
        self.passes()
        self.write(f"{PDM}/V202612230000__pdm_scope.sql", "CREATE TABLE c (id INT);\n")
        self.assertIn("신규 1개", self.passes())
        self.commit("new")
        self.assertIn("신규 1개", self.passes())

    def test_command_line_exit_codes(self):
        command = [sys.executable, "-X", "utf8", migration_gate.__file__, "--repo", str(self.repo)]
        self.assertEqual(0, subprocess.run(command, capture_output=True).returncode)
        (self.repo / OLD).unlink()
        self.assertEqual(1, subprocess.run(command, capture_output=True).returncode)

    def test_modified_sql_fails(self):
        self.write(OLD, "CREATE TABLE a (id BIGINT);\n")
        self.both(f"기존 SQL 내용 변경 {OLD}")

    def test_comment_only_change_fails(self):
        self.write(OLD, "CREATE TABLE a (id INT);\n-- note\n")
        self.both("기존 SQL 내용 변경")

    def test_deleted_sql_fails(self):
        (self.repo / OLD2).unlink()
        self.both(f"기존 SQL 삭제 {OLD2}")

    def test_renamed_or_moved_sql_fails(self):
        for target in (OLD.replace("core_init", "core_start"), f"{PDM}/V202612230001__moved.sql"):
            with self.subTest(target):
                (self.repo / target).parent.mkdir(parents=True, exist_ok=True)
                (self.repo / OLD).rename(self.repo / target)
                self.fails(f"작업 트리: 기존 SQL 이동 {OLD} → {target}")
                (self.repo / target).rename(self.repo / OLD)

    def test_case_only_rename_fails(self):
        target = OLD.replace("core_init", "Core_init")
        self.git("mv", OLD, target)
        self.both(f"기존 SQL 이동 {OLD}")

    def test_replacement_with_new_version_fails(self):
        (self.repo / OLD2).unlink()
        self.write(OLD2.replace("0200", "0300"), "CREATE TABLE b (id BIGINT);\n")
        self.both(f"기존 SQL 삭제 {OLD2}")

    def test_mode_and_symlink_change_fail(self):
        self.git("update-index", "--chmod=+x", OLD)
        self.git("commit", "-q", "-m", "mode")
        self.fails(f"HEAD: 기존 SQL 파일형 변경 {OLD} 100644 → 100755")
        blob = self.git("rev-parse", f"HEAD:{OLD}")
        self.git("update-index", "--cacheinfo", f"120000,{blob},{OLD}")
        self.git("commit", "-q", "-m", "link")
        self.fails(f"HEAD: 기존 SQL 파일형 변경 {OLD} 100644 → 120000")

    def test_revert_only_in_worktree_still_fails_on_head(self):
        original = (self.repo / OLD).read_text()
        self.write(OLD, "DROP TABLE a;\n")
        self.commit("bad")
        self.write(OLD, original)
        self.assertNotIn("작업 트리: 기존", self.fails("HEAD: 기존 SQL 내용 변경"))

    def test_lower_equal_and_duplicate_versions_fail(self):
        for name, message in (("V202612220150__low.sql", "높지 않습니다"), ("V202612220200__same.sql", "버전 202612220200 중복")):
            with self.subTest(name):
                self.write(f"{PDM}/{name}", "SELECT 1;\n")
                self.fails(message)
                (self.repo / PDM / name).unlink()
        self.write(f"{PDM}/V202612230001__a.sql", "SELECT 1;\n")
        self.write("pms/src/main/resources/db/migration/pms/V202612230001__b.sql", "SELECT 1;\n")
        self.both("버전 202612230001 중복")

    def test_disallowed_new_files_fail(self):
        for path in (
            f"{PDM}/R__view.sql", f"{PDM}/U202612230001__undo.sql", f"{PDM}/beforeMigrate.sql", f"{PDM}/V202612239999__bad_time.sql",
            f"{PDM}/sub/V202612230001__x.sql", "plm-app/src/main/resources/db/migration/app/V202612230001__x.sql", "pdm/src/main/resources/other.sql",
        ):
            with self.subTest(path):
                self.write(path, "SELECT 1;\n")
                self.fails(path)
                (self.repo / path).unlink()

    def test_ignored_new_file_is_checked(self):
        self.write(".gitignore", "*.sql\n")
        self.write(f"{PDM}/V202612210001__hidden.sql", "SELECT 1;\n")
        self.fails("높지 않습니다")

    def test_code_migration_fails(self):
        self.write("pdm/src/main/kotlin/V1.kt", "class V1 : BaseJavaMigration()\n")
        self.fails("코드 마이그레이션")

    def test_crlf_checkout_of_same_blob_passes(self):
        self.write(OLD, "CREATE TABLE a (id INT);\r\n")
        self.passes()

    def test_later_base_freezes_added_sql(self):
        added = f"{PDM}/V202612230000__pdm_scope.sql"
        self.write(added, "CREATE TABLE c (id INT);\n")
        frozen = self.commit("wave1")
        self.write(added, "CREATE TABLE c (id BIGINT);\n")
        self.passes()
        self.fails("기존 SQL 내용 변경", "--base", frozen)
        self.git("checkout", "-q", "--", added)
        self.baselines(self.base, frozen)
        self.commit("freeze")
        self.passes()
        self.write(added, "CREATE TABLE c (id BIGINT);\n")
        self.both(f"기존 SQL 내용 변경 {added}")

    def test_baseline_list_is_append_only(self):
        frozen = self.git("rev-parse", "HEAD")
        self.baselines(self.base, frozen)
        self.commit("freeze")
        self.baselines(self.base)
        self.fails("뒤에 추가만")
        self.commit("drop entry")
        self.fails("뒤에 추가만")
        self.baselines(self.base, frozen)
        self.passes()
        (self.repo / LIST).unlink()
        self.fails("기준 목록이 없습니다")

    def test_missing_or_unrelated_base_fails(self):
        self.fails("저장소에 없습니다", "--base", "0" * 40)
        self.git("checkout", "-q", "-b", "side", self.base)
        side = self.commit("side")
        self.git("checkout", "-q", "work")
        self.fails("조상이 아닙니다", "--base", side)

    def test_runs_without_stdlib_junction_check(self):
        """Python 3.12 전에는 os.path.isjunction이 없고, 3.10 전에는 zip이 strict를 받지 않는다."""
        self.write(f"{PDM}/V202612230000__pdm_scope.sql", "CREATE TABLE c (id INT);\n")
        old_zip = lambda *iterables: zip(*iterables)
        with mock.patch.object(os.path, "isjunction", None, create=True), mock.patch.object(migration_gate, "zip", old_zip, create=True):
            self.assertIn("신규 1개", self.passes())

    def test_junction_resource_directory_fails_with_and_without_stdlib_check(self):
        """junction은 Windows에만 있으므로 lstat의 reparse 태그를 흉내 낸다."""
        linked = self.repo / PDM
        linked.mkdir(parents=True)
        target, real_lstat = linked.resolve(), os.lstat

        def lstat(path, *args, **kwargs):
            info = real_lstat(path, *args, **kwargs)
            if os.fspath(path) != str(target):
                return info
            return types.SimpleNamespace(st_mode=info.st_mode, st_reparse_tag=0xA0000003)

        expected = f"작업 트리: 리소스 디렉터리 링크는 허용하지 않습니다: {PDM}"
        with mock.patch.object(os, "lstat", lstat):
            with mock.patch.object(os.path, "isjunction", None, create=True):
                self.fails(expected)
            with mock.patch.object(os.path, "isjunction", lambda path: os.fspath(path) == str(target), create=True):
                self.fails(expected)

    def test_allowed_range(self):
        self.write(f"{PDM}/V202612230005__a.sql", "SELECT 1;\n")
        self.passes("--allow-range", "202612230001-202612230009")
        self.fails("배정 범위", "--allow-range", "202612230010-202612230019")


if __name__ == "__main__":
    unittest.main()
