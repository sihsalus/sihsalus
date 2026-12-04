"""Guard actual Compose selections and redact exclusively synthetic test secrets."""

from copy import deepcopy
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from urllib.parse import quote

import fixtures


ROOT = Path(__file__).resolve().parents[2]
DIGEST = "sha256:" + "a" * 64


class RuntimeFixtureTests(unittest.TestCase):
    def test_health_and_audit_failures_stop_before_the_browser(self):
        cases = {
            "valid": ("1\n1\n1\n1\n", 0),
            "binlog-or-trust-invalid": ("0\n1\n1\n1\n", 0),
            "global-privileges": ("1\n0\n1\n1\n", 0),
            "missing-or-wrong-trigger": ("1\n1\n0\n1\n", 0),
            "missing-validation": ("1\n1\n1\n0\n", 0),
            "database-error": ("", 42),
            "unexpected-output": ("1\n1\n1\n1\n1\n", 0),
            "ready-http": ("", 0),
            "ready-transport": ("", 0),
        }
        for name, (checks, sql_exit) in cases.items():
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                temporary = Path(directory)
                state = temporary / "state"
                mode = "keycloak" if name == "ready-transport" else "local"
                fixture, model = self.render(state, mode)
                repository = temporary / "repository"
                runtime = repository / "tests/runtime"
                runtime.mkdir(parents=True)
                for script in ("run.sh", "fixtures.py"):
                    shutil.copyfile(ROOT / "tests/runtime" / script, runtime / script)
                for service in model["services"].values():
                    for mount in service.get("volumes", []):
                        if mount["type"] == "bind":
                            mount["source"] = str(repository / Path(mount["source"]).relative_to(ROOT))
                (temporary / "model.json").write_text(json.dumps(model))
                commands = temporary / "bin"
                commands.mkdir()
                docker = commands / "docker"
                docker.write_text("#!/usr/bin/env python3\n" + '''import json, os, pathlib, sys
args = sys.argv[1:]
if args == ['context', 'show']: print('default')
elif args[0] == 'info': print('synthetic-version')
elif args[0] == 'compose':
    if 'config' in args: print(pathlib.Path(os.environ['AUDIT_TEST_MODEL']).read_text())
    elif 'logs' in args and '--no-log-prefix' in args and args[-1] == 'backend':
        for module in ('unrelated', 'emrapi', 'initializer'):
            print('DEBUG - ModuleUtil.refreshApplicationContext(939) |2026-12-04T21:15:03,456| Done running module started: ' + module)
        print("An OpenMRS object could not be constructed or saved from the following CSV line:")
        print("java.lang.IllegalArgumentException: failed " + os.environ['SMOKE_INITIAL_PASSWORD'])
    elif 'exec' in args:
        command = args[-1]
        if '--user="$MYSQL_USER"' not in command or 'MYSQL_PWD="$MYSQL_PASSWORD"' not in command:
            sys.exit(90)
        if 'SELECT COUNT(*) FROM patient' in command: print(0)
        else:
            query = sys.stdin.read()
            pathlib.Path(os.environ['AUDIT_TEST_SQL']).write_text(query)
            sys.stdout.write(os.environ['AUDIT_TEST_CHECKS'])
            sys.exit(int(os.environ['AUDIT_TEST_SQL_EXIT']))
    elif 'ps' in args and 'json' in args: print('[]')
elif args[0] == 'inspect' or args[:2] == ['image', 'inspect']: print('[]')
''')
                (commands / "curl").write_text("""#!/bin/sh
case "$*:$RUNTIME_TEST_CASE" in
  */ready:ready-http) printf '503' ;;
  */ready:ready-transport) printf '000'; exit 7 ;;
  *) printf '200' ;;
esac
""")
                (commands / "npm").write_text('#!/bin/sh\ntouch "$AUDIT_TEST_BROWSER"\n')
                (commands / "timeout").write_text('#!/bin/sh\nshift 2\nexec "$@"\n')
                for command in commands.iterdir(): command.chmod(0o700)
                browser = temporary / "browser-called"
                environment = {**os.environ, **fixture["environment"],
                               "PATH": str(commands) + ":" + os.environ["PATH"],
                               "GITHUB_ACTIONS": "true", "RUNNER_ENVIRONMENT": "github-hosted", "RUNNER_OS": "Linux",
                               "GITHUB_SHA": "a" * 40, "SMOKE_STATE": str(state),
                               "RUNTIME_TEST_CASE": name,
                               "DOCKER_HOST": "", "DOCKER_CONTEXT": "",
                               "AUDIT_TEST_MODEL": str(temporary / "model.json"),
                               "AUDIT_TEST_SQL": str(temporary / "checks.sql"),
                               "AUDIT_TEST_CHECKS": checks, "AUDIT_TEST_SQL_EXIT": str(sql_exit),
                               "AUDIT_TEST_BROWSER": str(browser)}
                result = subprocess.run(["bash", str(runtime / "run.sh"), mode],
                                        env=environment, capture_output=True, timeout=20)
                evidence = repository / "runtime-smoke-results" / mode
                recorded = json.loads((evidence / "result.json").read_text())
                if name == "valid":
                    self.assertEqual(result.returncode, 0, result.stderr.decode())
                    self.assertTrue(browser.exists())
                    self.assertEqual(recorded["lastStage"], "complete")
                    self.assertFalse((evidence / "initializer-error.log").exists())
                    callbacks = (evidence / "module-startup.log").read_text().splitlines()
                    self.assertEqual([line.split(": ")[-1] for line in callbacks], ["emrapi", "initializer"])
                elif name.startswith("ready-"):
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(recorded["lastStage"], "health")
                    self.assertFalse(browser.exists())
                    expected = "ready=503\n" if name == "ready-http" else "ready=000\nready_curl_exit=7\n"
                    self.assertEqual((evidence / "health.log").read_text(), "startup=200\n" + expected)
                    self.assertEqual((evidence / "initializer-error.log").read_text(),
                                     "java.lang.IllegalArgumentException: failed [REDACTED]\n")
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertFalse(browser.exists())
                    self.assertEqual(recorded["lastStage"], "clinical-audit-database")
                    self.assertNotEqual(recorded["exitCode"], 0)

    def test_non_runner_cannot_reach_docker(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            marker = root / "docker-was-called"
            docker = root / "docker"
            docker.write_text('#!/bin/sh\ntouch "$RUNTIME_TEST_MARKER"\n')
            docker.chmod(0o700)
            environment = {**os.environ, "PATH": str(root) + ":" + os.environ["PATH"],
                           "GITHUB_ACTIONS": "false", "RUNTIME_TEST_MARKER": str(marker)}
            result = subprocess.run([sys.executable, str(ROOT / "tests/runtime/fixtures.py"),
                                     "run", str(root / "state"), "local", DIGEST], env=environment,
                                    capture_output=True, timeout=10)
            self.assertEqual(result.returncode, 2)
            self.assertFalse(marker.exists())

    def render(self, directory, mode):
        fixture = fixtures.prepare(directory, mode, DIGEST)
        command = ["docker", "compose", "--project-name", fixture["project"], "--env-file", ".env.template",
                   "-f", "docker-compose.yml"]
        if mode == "keycloak":
            command += ["-f", "compose/keycloak.yml", "-f", "tests/runtime/compose.yml",
                        "-f", "tests/runtime/keycloak.yml", "--profile", "keycloak"]
        else:
            command += ["-f", "tests/runtime/compose.yml"]
        # Explicit files prevent a developer's .env from selecting a live stack.
        result = subprocess.run(command + ["config", "--format", "json"], cwd=ROOT,
                                env={**os.environ, **fixture["environment"]},
                                capture_output=True, text=True, timeout=30, check=True)
        subprocess.run([sys.executable, str(ROOT / "tests/runtime/fixtures.py"), "validate",
                        str(directory), str(ROOT)], input=result.stdout,
                       capture_output=True, text=True, timeout=10, check=True)
        return fixture, json.loads(result.stdout)

    def test_actual_local_and_keycloak_models_remain_isolated(self):
        for mode in ("local", "keycloak"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                fixture, model = self.render(Path(directory), mode)
                fixtures.validate_model(model, fixture, ROOT)
                backend = model["services"]["backend"]
                self.assertEqual(backend["environment"]["OMRS_EXTRA_INITIALIZER_STARTUP_LOAD"], "fail_on_error")
                self.assertEqual(backend["environment"]["JDK_JAVA_OPTIONS"], "-Dlog.level=org.openmrs.module.ModuleUtil:DEBUG")
                self.assertEqual(backend["environment"]["OMRS_ADMIN_USER_PASSWORD"], fixture["initialPassword"])
                self.assertEqual(backend["environment"]["SIHSALUS_FORCED_PASSWORD_CHANGE_ENABLED"], "true")
                self.assertEqual(backend["environment"]["OAUTH2_ENABLED"], "true" if mode == "keycloak" else "false")
                self.assertEqual(model["services"]["frontend"]["build"]["dockerfile"], "Dockerfile")
                if mode == "keycloak":
                    context = Path(model["services"]["keycloak"]["build"]["context"])
                    self.assertEqual(context, ROOT / "oauth")
                    self.assertTrue((context / "Dockerfile").is_file())
                    oauth_mount = next(mount for mount in backend["volumes"]
                                       if mount["target"].endswith("/oauth2login.xml"))
                    self.assertEqual(Path(oauth_mount["source"]),
                                     ROOT / "oauth/openmrs_config/globalproperties/oauth2login.xml")
                    self.assertTrue(Path(oauth_mount["source"]).is_file())

    def test_existing_external_resources_and_writable_binds_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture, model = self.render(Path(directory), "local")
            for mutation in ("volume", "container", "port", "bind", "image", "services"):
                with self.subTest(mutation=mutation):
                    bad = deepcopy(model)
                    if mutation == "volume": bad["volumes"]["db-data"]["name"] = "existing-production-data"
                    if mutation == "container": bad["services"]["backend"]["container_name"] = "sihsalus-backend"
                    if mutation == "port": bad["services"]["gateway"]["ports"][0]["host_ip"] = "0.0.0.0"
                    if mutation == "bind":
                        next(mount for mount in bad["services"]["db"]["volumes"] if mount["type"] == "bind")["read_only"] = False
                    if mutation == "image": bad["services"]["backend"]["image"] = "ghcr.io/sihsalus/sihsalus-backend:latest"
                    if mutation == "services": bad["services"]["unreviewed"] = {}
                    with self.assertRaises(ValueError): fixtures.validate_model(bad, fixture, ROOT)

    def test_logs_redact_generated_and_session_credentials(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = fixtures.prepare(Path(directory), "local", DIGEST)
            password = fixture["initialPassword"]
            text = (f"password={password}\nencoded={quote(password, safe='')}\n"
                    "Authorization: Basic YWRtaW46ZmFrZQ==\nSet-Cookie: JSESSIONID=fake-session\n"
                    "GET /callback?code=synthetic-code&state=synthetic-state&session_state=synthetic-session HTTP/1.1\n"
                    'POST /keycloak/login-actions/authenticate?session_code=private-session&execution=private-flow&tab_id=private-tab&client_data=private-context HTTP/1.1\n'
                    "token=eyJhbGciOiJub25lIn0.eyJzdWIiOiJzeW50aGV0aWMifQ.signature\n"
                    "java.lang.IllegalStateException: bootstrap failed\n")
            sanitized = fixtures.sanitize(text, fixture)
            for secret in (password, quote(password, safe=""), "YWRtaW46ZmFrZQ==", "fake-session",
                           "synthetic-code", "synthetic-state", "synthetic-session", "eyJhbGciOiJub25lIn0",
                           "private-session", "private-flow", "private-tab", "private-context"):
                self.assertNotIn(secret, sanitized)
            self.assertIn("java.lang.IllegalStateException: bootstrap failed", sanitized)

    def test_first_csv_exception_survives_large_tables_and_later_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            destination = Path(directory) / "initializer-error.log"
            marker = b"ERROR - BaseCsvLoader: " + fixtures.CSV_ROW_ERROR + b"\n"
            raw = (b"ERROR unrelated\njava.lang.IllegalStateException: unrelated\n" + marker
                   + b"| unused cell |\n" * 700
                   + b"java.lang.IllegalArgumentException: cannot save role\n"
                   + b"Caused by: java.lang.IllegalStateException: " + b"x" * 8150
                   + b"Caused by: java.lang.Error: split-credential\n"
                   + b"Caused by: org.example.MetadataException: missing synthetic privilege\n"
                   + b"BEGINNING OF CSV FILE ERROR SUMMARY\n"
                   + marker + b"java.lang.IllegalArgumentException: second row\n"
                   + b"Caused by: java.lang.Error: next cause\n")
            fixtures.capture_initializer_error(io.BytesIO(raw), destination)
            self.assertEqual(destination.read_bytes(),
                             b"java.lang.IllegalArgumentException: cannot save role\n"
                             b"Caused by: org.example.MetadataException: missing synthetic privilege\n")

    def test_first_module_failure_and_callbacks_survive_the_csv_table(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory)
            time = b" |2026-12-04T21:15:03,456| "
            callback = b"DEBUG - ModuleUtil.refreshApplicationContext(926)" + time + b"Run module contextRefreshed: emrapi"
            failure = b"WARN - ModuleFactory.startModuleInternal(759)" + time
            consumer = b"DEBUG - ModuleUtil.refreshApplicationContext(931)" + time + b"Run module started: initializer"
            rows = [b"WARN - Other.method(1)" + time + b"irrelevant", callback,
                    failure + b"Error while trying to start module: metadatamapping",
                    b"org.openmrs.module.ModuleException: synthetic-secret", b"\tat org.example.Other.run(Other.java:1)",
                    b"Caused by: java.lang.NoClassDefFoundError: synthetic-cookie", consumer,
                    b"java.lang.IllegalStateException: unrelated", failure + b"unrelated failure", fixtures.CSV_ROW_ERROR,
                    b"| discarded cell |\n" * 700, b"java.lang.IllegalArgumentException: missing role",
                    failure + b"Error while trying to start module: too-late", consumer.replace(b"initializer", b"too-late")]
            fixtures.capture_initializer_error(io.BytesIO(b"\n".join(rows) + b"\n"), state / "initializer-error.log")
            self.assertEqual((state / "initializer-error.log").read_bytes(), b"java.lang.IllegalArgumentException: missing role\n")
            self.assertEqual((state / "module-startup.log").read_bytes().splitlines(), [
                callback, consumer, failure.rstrip() + b" moduleId=metadatamapping",
                b"org.openmrs.module.ModuleException", b"Caused by: java.lang.NoClassDefFoundError"])

    def test_module_failure_before_initializer_exposes_only_native_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory)
            failure = b"ERROR - ModuleFactory.startModules(265) |2026-12-04T21:15:03,456| "
            rows = [b"unrelated " + failure, b"x" * 8192 + failure, failure + b"unknown message with a synthetic password",
                    b"org.example.StartupException: synthetic field", b"INFO - SomethingElse.start(3) |time| unrelated",
                    b"Caused by: org.example.UnrelatedException: after another record"]
            fixtures.capture_initializer_error(io.BytesIO(b"\n".join(rows) + b"\n"), state / "initializer-error.log")
            self.assertEqual((state / "module-startup.log").read_bytes().splitlines(),
                             [failure.rstrip(), b"org.example.StartupException"])

            missing = (b"Module EMR API Module cannot be started because it requires the following module(s): "
                       b"event 2.0,metadatamapping Please install and start these modules first.")
            fixtures.capture_initializer_error(io.BytesIO(failure + missing + b"\n"), state / "initializer-error.log")
            self.assertEqual((state / "module-startup.log").read_bytes(),
                             failure + b"moduleName=EMR API Module requires=event 2.0,metadatamapping\n")

    def test_core_privilege_error_before_csv_keeps_only_first_failure_and_exception_types(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory)
            site = b"ERROR - Context.checkCoreDataset(1249) |2026-12-04T21:15:03,456| "
            failure = site + b"Error while setting core privileges"
            module = b"WARN - ModuleFactory.startModuleInternal(759) |2026-12-04T21:15:02,456|"
            exception = b"org.openmrs.api.APIException"
            cause = b"Caused by: java.sql.SQLException"
            rows = [site + b"Error while setting core roles", failure + b": synthetic field",
                    module + b" Error while trying to start module: sample", failure,
                    exception + b": synthetic privilege", b"\tat org.example.Core.run(Core.java:1)",
                    *([cause + b": private details"] * 7), failure,
                    b"org.example.RepeatedException: second occurrence", fixtures.CSV_ROW_ERROR,
                    b"java.lang.IllegalArgumentException: synthetic CSV", failure]
            destination = state / "initializer-error.log"
            fixtures.capture_initializer_error(io.BytesIO(b"\n".join(rows) + b"\n"), destination)
            self.assertEqual((state / "module-startup.log").read_bytes().splitlines(),
                             [module + b" moduleId=sample", failure, exception, *([cause] * 5)])
            self.assertEqual(destination.read_bytes(), b"java.lang.IllegalArgumentException: synthetic CSV\n")

            fixtures.capture_initializer_error(io.BytesIO(fixtures.CSV_ROW_ERROR + b"\n" + failure + b"\n"), destination)
            self.assertEqual((state / "module-startup.log").read_bytes(),
                             b"No native module startup event was captured.\n")

    def test_core_start_modules_keeps_only_a_bounded_display_name(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory)
            site = b"ERROR - ModuleFactory.startModules(276) |2026-12-04T21:15:03,456|"
            other_site = b"WARN - ModuleUtil.refreshApplicationContext(949) |2026-12-04T21:15:03,456|"
            cases = [(site, b"EMR API Module", b" moduleName=EMR API Module"),
                     (site, b"EMR API Module /callback?code=synthetic", b""),
                     (site, b"a" * 81, b""), (other_site, b"EMR API Module", b"")]
            for origin, value, expected in cases:
                with self.subTest(origin=origin, value=value):
                    source = io.BytesIO(origin + b" Error while starting module: " + value + b"\n")
                    fixtures.capture_initializer_error(source, state / "initializer-error.log")
                    self.assertEqual((state / "module-startup.log").read_bytes(), origin + expected + b"\n")

    def test_list_parser_keeps_missing_identifier_without_the_503_privilege_dump(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "state"
            fixture = fixtures.prepare(state, "local", DIGEST)
            message = ("java.lang.IllegalArgumentException: The object identified by "
                       f"'Synthetic privilege {fixture['initialPassword']}' could not be found in database.")
            privileges = ";".join(f"Synthetic hospital privilege {i}" for i in range(503))
            detail = " The parent or encompassing object referencing the following list was therefore not created/updated: ["
            row_error = (message + detail + privileges + "].\n").encode()
            self.assertGreater(len(row_error), 12 * 1024)
            raw = b"ERROR - BaseCsvLoader: " + fixtures.CSV_ROW_ERROR + b"\n" + row_error
            evidence = Path(directory) / "evidence"
            fixtures.capture_initializer_error(io.BytesIO(raw), state / "initializer-error.log")
            subprocess.run([sys.executable, "-B", str(ROOT / "tests/runtime/fixtures.py"),
                            "sanitize", str(state), str(evidence)],
                           env={**os.environ, **fixture["environment"]}, check=True)
            self.assertEqual((evidence / "initializer-error.log").read_text(),
                             message.replace(fixture["initialPassword"], "[REDACTED]") + "\n")

    def test_existing_fixture_is_not_overwritten_and_digest_is_required(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            with self.assertRaises(ValueError): fixtures.prepare(path, "local", "latest")
            fixtures.prepare(path, "local", DIGEST)
            with self.assertRaises(FileExistsError): fixtures.prepare(path, "keycloak", DIGEST)

    def test_generated_credentials_are_not_written_to_fixture_files(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            fixture = fixtures.prepare(path, "keycloak", DIGEST)
            self.assertEqual(sorted(p.name for p in path.iterdir()), ["fixture.json"])
            text = (path / "fixture.json").read_text()
            self.assertEqual(set(json.loads(text)), {"project", "mode", "baseURL", "backendDigest"})
            for key, value in fixture["environment"].items():
                if value and any(part in key for part in ("PASSWORD", "SECRET", "TOKEN")):
                    self.assertNotIn(value, text)


if __name__ == "__main__":
    unittest.main()
