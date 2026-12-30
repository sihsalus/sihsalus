"""The QLTY FUA transaction uses the real release engine and a synthetic Docker boundary."""

from copy import deepcopy
from importlib import util
from pathlib import Path
import subprocess
import sys
from unittest.mock import Mock, patch

from test_deploy import ComponentFixture, deploy
from test_release_manifest import digest, release


with patch.dict(sys.modules, {"deploy": deploy}):
    spec = util.spec_from_file_location("fua", deploy.DIRECTORY / "deploy-qlty-fua.py")
    fua = util.module_from_spec(spec)
    spec.loader.exec_module(fua)

APP = fua.SERVICE
PG = fua.inventory.PG
NEW = digest("new")
OLD = digest("old")
REV = "e" * 40


class FuaUpdate(ComponentFixture):
    def setUp(self):
        super().setUp()
        self.current["target"]["nodeId"] = fua.qlty.QLTY_NODE
        self.current["compose"]["profiles"] = ["fua"]
        for name, image_id in ((PG, digest("postgres")), (APP, OLD)):
            self.current["services"][name] = {"image": image_id, "imageId": image_id}
            self.engine.images[image_id] = {"id": image_id, "os": "linux", "arch": "amd64"}
        self.engine.images[NEW] = {**self.engine.images[OLD], "id": NEW, "revision": REV, "source": fua.SOURCE}
        self.engine.images[self.current["services"]["frontend"]["imageId"]]["node"] = fua.qlty.QLTY_NODE
        self.engine.runtime = deepcopy(self.current)
        self.target = deepcopy(self.current)
        self.target["services"][APP] = {"image": NEW, "imageId": NEW}
        self.engine.target = self.target
        self.select(self.current)
        self.before = (self.root / ".env").read_bytes()
        initial = self.state / "11111111-1111-4111-8111-111111111111"
        initial.mkdir()
        release.write_new(initial / "result.json", {"status": "verified", "target": release.manifest_digest(self.current)})
        for name in ("target", "previous"):
            release.write_new(initial / f"{name}.json", self.current)

        self.backup = Mock()
        self.http = "200"
        self.disk = patch.object(fua.shutil, "disk_usage", return_value=Mock(free=5 * 1024 ** 3)).start()
        self.external = patch.object(deploy, "verify_external").start()
        self.instances = patch.object(fua.inventory, "runtime_snapshot", side_effect=self.snapshot).start()
        patch.object(release, "run", side_effect=self.run_command).start()

    def execute(self, command, **kwargs):
        if command[0] == "bash" and Path(command[1]).name == "qlty-pre-fua-backup.sh":
            self.assertEqual(command[2:], [digest(PG)[7:], digest("postgres")])
            self.assertFalse(self.up_commands())
            with self.assertRaises(release.ManifestError), release.release_lock(self.root):
                self.fail("backup requires the release lock")
            self.backup()
            return subprocess.CompletedProcess(command, 0)
        return super().execute(command, **kwargs)

    def snapshot(self, root, selected):
        return {name: {"id": digest(name)[7:], "image": artifact["imageId"], "health": "healthy"}
                for name, artifact in self.engine.runtime["services"].items()}

    def run_command(self, command, **kwargs):
        if command[:2] == ["docker", "exec"]:
            if command[2] == digest(PG)[7:]:
                self.assertIn("default_transaction_read_only=on", command[5])
                return "2222\n2223\n"
            self.assertEqual(command[2], digest(APP)[7:])
            self.assertIn("127.0.0.1:3000/health", command[-1])
            return ""
        if command[0] == "curl":
            self.assertEqual(command[-1], fua.qlty.QLTY_URL + "/services/fua-generator/")
            return self.http
        return self.engine.run(command, **kwargs)

    def test_dry_run_then_apply_then_replay(self):
        self.assertEqual(fua.update(self.root, REV, NEW, OLD), "prepared")
        self.assertEqual((self.root / ".env").read_bytes(), self.before)
        self.assertFalse(self.up_commands())
        self.backup.assert_not_called()
        self.assertEqual(fua.update(self.root, REV, NEW, OLD, True), "updated")
        self.assertEqual(fua.update(self.root, REV, NEW, OLD, True), "unchanged")
        self.backup.assert_called_once()
        self.assertEqual(len(self.up_commands()), 1)
        self.assertEqual(self.up_commands()[0][-1], APP)
        self.assertIn("--no-deps", self.up_commands()[0])
        self.assertEqual(deploy.current_release(self.root)["services"], self.target["services"])
        self.assertEqual(self.engine.runtime["sources"], self.current["sources"])
        self.assertIn(b"SECRET=keep-private", (self.root / ".env").read_bytes())

    def test_unreviewed_image_environment_or_storage_cannot_start(self):
        for args in (("latest", NEW, OLD), (REV, "latest", OLD), (REV, NEW, digest("drift")), ("a" * 40, NEW, OLD)):
            with self.subTest(args=args), self.assertRaises(release.ManifestError):
                fua.update(self.root, *args, True)
        for key, value in (("source", "other"), ("arch", "arm64"), ("id", OLD)):
            with self.subTest(key=key), patch.dict(self.engine.images[NEW], {key: value}), self.assertRaises(release.ManifestError):
                fua.update(self.root, REV, NEW, OLD, True)
        with patch.object(fua.qlty, "QLTY_NODE", "other"), self.assertRaises(release.ManifestError):
            fua.update(self.root, REV, NEW, OLD, True)
        self.disk.return_value.free = 1
        with self.assertRaises(release.ManifestError):
            fua.update(self.root, REV, NEW, OLD, True)
        self.backup.assert_not_called()
        self.assertFalse(self.up_commands())

    def test_backup_or_gateway_failure_keeps_previous_selection(self):
        self.http = "503"
        with self.assertRaises(release.ManifestError):
            fua.update(self.root, REV, NEW, OLD, True)
        self.backup.assert_not_called()
        self.http = "200"
        self.backup.side_effect = subprocess.CalledProcessError(1, "backup")
        with self.assertRaises(subprocess.CalledProcessError):
            fua.update(self.root, REV, NEW, OLD, True)
        self.assertFalse(self.up_commands())
        self.assertEqual((self.root / ".env").read_bytes(), self.before)

    def test_failed_application_recovers_only_fua(self):
        self.fail_once = True
        with self.assertRaises(release.ManifestError):
            fua.update(self.root, REV, NEW, OLD, True)
        self.assert_recovered()

    def test_public_failure_after_recreation_recovers_only_fua(self):
        self.external.side_effect = [None, release.ManifestError("external"), None]
        with self.assertRaisesRegex(release.ManifestError, "external"):
            fua.update(self.root, REV, NEW, OLD, True)
        self.assert_recovered()

    def assert_recovered(self):
        self.assertEqual([c[-1] for c in self.up_commands()], [APP, APP])
        self.assertTrue(all("--no-deps" in c for c in self.up_commands()))
        self.assertEqual(deploy.current_release(self.root)["services"], self.current["services"])
        self.assertEqual(self.engine.runtime["services"], self.current["services"])
        self.assertEqual(release.read_json(deploy.history(self.root)[0])["operation"], "rollback")

    def test_changes_to_pg_or_other_services_are_never_allowed(self):
        with release.release_lock(self.root) as state:
            for name in (PG, "frontend", "gateway"):
                target = deepcopy(self.target)
                target["services"][name] = target["services"][APP]
                for components in ([APP], [APP, name]):
                    with self.subTest(name=name, components=components), self.assertRaises(release.ManifestError):
                        release.apply_release(target, self.current, self.root, state=state, services=components, verify=Mock())
            with self.assertRaises(release.ManifestError):
                deploy.apply(self.target, self.current, self.root, state, [APP], None)
        self.assertFalse(self.up_commands())
