#!/usr/bin/env python3
"""Synthetic credentials, Compose isolation checks and bounded log redaction."""

import argparse
import base64
from collections import deque
import json
import os
from pathlib import Path
import re
import secrets
import sys
from urllib.parse import quote
from uuid import uuid4


CORE = {"gateway", "frontend", "docs", "backend", "backend-oauth2-config", "db"}
CSV_ROW_ERROR = b"An OpenMRS object could not be constructed or saved from the following CSV line:"
LIST_PARSER_DETAIL = (b" The parent or encompassing object referencing the following list "
                      b"was therefore not created/updated: [")
JAVA_EXCEPTION = re.compile(rb"^(?:Caused by: )?(?:[\w$]+\.)+[\w$]*(?:Exception|Error)(?=[:\s]|$)")
LOG_SITE = rb"\(\d+\) \|[0-9T:., +Z-]{1,35}\|"
MODULE_CALLBACK = re.compile(rb"DEBUG - ModuleUtil\.refreshApplicationContext" + LOG_SITE
                             + rb" (Run module contextRefreshed|Run module started|Done running module started): ([\w.-]{1,80})")
MODULE_FAILURE = re.compile(rb"(?:WARN|ERROR) - (?:ModuleFactory\.(?:startModules|startModuleInternal)"
                            rb"|ModuleUtil\.refreshApplicationContext|WebModuleUtil\.startModule)" + LOG_SITE + rb"(?= )")
CORE_PRIVILEGE_FAILURE = re.compile(rb"ERROR - Context\.checkCoreDataset" + LOG_SITE + rb" Error while setting core privileges")
FAILED_MODULE_ID = re.compile(rb" Error while trying to start module: ([\w.-]{1,80})")
MODULE_NAME = rb"([A-Za-z0-9][\w .()-]{0,79})"
FAILED_MODULE_NAME = re.compile(rb" Error while starting module: " + MODULE_NAME)
MISSING_MODULES = re.compile(rb" Module " + MODULE_NAME + rb" cannot be started because it requires the following module\(s\): "
                             rb"([\w., *+-]{1,180}) Please install and start these modules first\.")


def prepare(directory, mode, digest):
    if mode not in ("local", "keycloak") or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ValueError("invalid synthetic runtime configuration")
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.umask(0o077)
    password = lambda: secrets.token_hex(24) + "Aa1!"
    initial, replacement = password(), password()
    project = "runtime-smoke-" + uuid4().hex[:16]
    environment = {
        "COMPOSE_PROJECT_NAME": project,
        "MYSQL_ROOT_PASSWORD": password(), "MYSQL_OPENMRS_PASSWORD": password(),
        "OMRS_DB_REPL_PASSWORD": password(), "OMRS_DB_BACKUP_PASSWORD": password(),
        "OPENMRS_DB_USER": "openmrs", "OMRS_OCL_TOKEN": "",
        "SMOKE_INITIAL_PASSWORD": initial, "SMOKE_REPLACEMENT_PASSWORD": replacement,
        "KEYCLOAK_ADMIN_PASSWORD": initial,
        "KC_DB_PASSWORD": password(), "OAUTH2_CLIENT_SECRET": password(),
        "IMAGING_OIDC_CLIENT_SECRET": password(),
        "KEYCLOAK_PUBLIC_URL": "http://127.0.0.1/keycloak", "KC_HOSTNAME": "http://127.0.0.1/keycloak",
        "OPENMRS_REDIRECT_URI": "http://127.0.0.1/openmrs/*",
        "IMAGING_OAUTH_REDIRECT_URI": "http://127.0.0.1/imaging/oauth2/callback",
        "KEYCLOAK_MODE": "development", "SIHSALUS_NODE_ID": str(uuid4()),
        "BACKEND_DIGEST": digest, "BACKEND_TAG": "latest@" + digest,
        "FRONTEND_RUNTIME_IMAGE": project + "-frontend",
        "FRONTEND_RUNTIME_TAG": "test", "SIHSALUS_FORCED_PASSWORD_CHANGE_ENABLED": "true",
    }
    metadata = {"project": project, "mode": mode, "baseURL": "http://127.0.0.1", "backendDigest": digest}
    with (directory / "fixture.json").open("x") as output:
        output.write(json.dumps(metadata) + "\n")
    return {**metadata, "initialPassword": initial, "replacementPassword": replacement, "environment": environment}


def validate_model(model, fixture, repository):
    project = fixture["project"]
    expected = CORE | ({"keycloak", "keycloak-db"} if fixture["mode"] == "keycloak" else set())
    if model.get("name") != project or set(model.get("services", {})) != expected:
        raise ValueError("unexpected Compose project or active services")
    for resources in (model.get("volumes", {}), model.get("networks", {})):
        for resource in resources.values():
            if resource.get("external") or not resource.get("name", "").startswith(project + "_"):
                raise ValueError("runtime test cannot reuse an external or unscoped resource")
    for name, service in model["services"].items():
        if not service.get("container_name", "").startswith(project + "-"):
            raise ValueError("runtime test container is not isolated")
        for port in service.get("ports", []):
            if name != "gateway" or port.get("host_ip") != "127.0.0.1" or str(port.get("published")) != "80":
                raise ValueError("runtime test may expose only the loopback gateway")
        for mount in service.get("volumes", []):
            if mount["type"] == "bind":
                source = Path(mount["source"]).resolve()
                if not source.is_relative_to(repository.resolve()) or not mount.get("read_only"):
                    raise ValueError("runtime binds must be read-only repository files")
    if model["services"]["backend"]["image"] != "ghcr.io/sihsalus/sihsalus-backend:latest@" + fixture["backendDigest"]:
        raise ValueError("backend must use the resolved immutable digest")


def sanitize(text, fixture):
    values = [fixture["initialPassword"], fixture["replacementPassword"]]
    values += [value for key, value in fixture["environment"].items()
               if value and re.search(r"PASSWORD|SECRET|TOKEN", key)]
    for value in sorted(set(values), key=len, reverse=True):
        for encoded in (value, quote(value, safe=""), base64.b64encode(("admin:" + value).encode()).decode()):
            text = text.replace(encoded, "[REDACTED]")
    text = re.sub(r"(?i)(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]+", r"\1[REDACTED]", text)
    text = re.sub(r"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", "[REDACTED-JWT]", text)
    # Keycloak also uses session_code, execution, tab_id and client_data. Keep
    # the URL path for diagnosis, but retain no query or fragment values.
    text = re.sub(r"((?:https?://[^\s?#\"<>]+|/[^\s?#\"<>]*)[?#])[^\s\"<>]*", r"\1[REDACTED-QUERY]", text)
    text = re.sub(r"(?i)((?:[?&;]|\b)(?:code|state|session_state|sessionId|jsessionid|access_token|refresh_token|id_token)=)[^\s&;\"<>]+", r"\1[REDACTED]", text)
    text = re.sub(r"(?im)^.*(?:set-cookie|cookie|authorization)\s*[:=].*$", "[REDACTED HEADER]", text)
    text = re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", text)
    return text


def capture_initializer_error(source, destination, completed=False):
    """Select native startup evidence from the stream without copying the backend log."""
    seen_row = collecting = partial = False
    first_error = None
    causes = deque(maxlen=6)
    callbacks = deque(maxlen=128)
    completed_callbacks = {}
    first_failures = {}
    trace = None
    for chunk in iter(lambda: source.readline(8192), b""):
        continuation = partial
        partial = not chunk.endswith(b"\n")
        if continuation:
            continue
        if completed or not seen_row:
            line = chunk.rstrip(b"\r\n")
            callback = None if partial else MODULE_CALLBACK.fullmatch(line)
            if completed:
                if (callback and callback[1] == b"Done running module started"
                        and callback[2] in (b"emrapi", b"initializer")):
                    completed_callbacks[callback[2]] = line
                continue
            if callback:
                callbacks.append(line)
            if "privileges" not in first_failures and CORE_PRIVILEGE_FAILURE.fullmatch(line):
                trace = first_failures["privileges"] = [line]
            elif "module" not in first_failures and (failure := MODULE_FAILURE.match(line)):
                # Preserve module identities from Core's startup diagnostics.
                # Other messages and exception values can contain arbitrary data.
                message = line[failure.end():]
                record = failure[0]
                if record.startswith(b"ERROR - ModuleFactory.startModules("):
                    if missing := MISSING_MODULES.fullmatch(message):
                        record += b" moduleName=" + missing[1] + b" requires=" + missing[2]
                    elif name := FAILED_MODULE_NAME.fullmatch(message):
                        record += b" moduleName=" + name[1]
                elif record.startswith(b"WARN - ModuleFactory.startModuleInternal("):
                    if module_id := FAILED_MODULE_ID.fullmatch(message):
                        record += b" moduleId=" + module_id[1]
                trace = first_failures["module"] = [record]
            elif trace is not None:
                if exception := JAVA_EXCEPTION.match(line):
                    trace.append(exception[0])
                    if len(trace) == 7:
                        trace = None
                elif not line.startswith((b"\tat ", b"\t... ")):
                    trace = None
        if CSV_ROW_ERROR in chunk:
            collecting = not seen_row
            seen_row = True
        elif b"BEGINNING OF CSV FILE ERROR SUMMARY" in chunk:
            collecting = False
        elif collecting:
            line = chunk.strip()
            if JAVA_EXCEPTION.match(line):
                # ListParser appends the entire input list to a complete, short
                # reason. Its delimiter establishes the end of the identifier
                # even if the list spans many chunks. Never retain a cut value.
                reason, detail, _ = line.partition(LIST_PARSER_DETAIL)
                if detail and reason.endswith(b"' could not be found in database."):
                    line = reason
                elif partial:
                    continue
                if first_error is None:
                    first_error = line
                elif line.startswith(b"Caused by: "):
                    causes.append(line)

    module_log = destination.with_name("module-startup.log")
    if completed:
        records = list(completed_callbacks.values()) or [b"No completed EMRAPI or Initializer callback was captured."]
        module_log.write_bytes(b"\n".join(records) + b"\n")
        return
    records = list(callbacks)
    for failure in first_failures.values():
        records.extend(failure)
    module_log.write_bytes(b"\n".join(records or [b"No native module startup event was captured."]) + b"\n")
    if first_error is not None:
        destination.write_bytes(b"\n".join([first_error, *causes]) + b"\n")
    elif seen_row:
        destination.write_text("Initializer reported a failed CSV row; no complete exception line was captured.\n")
    else:
        destination.write_text("No Initializer CSV row error was found in the captured backend log.\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("run", "validate", "sanitize", "initializer-error"))
    parser.add_argument("directory", type=Path)
    parser.add_argument("arguments", nargs="*")
    args = parser.parse_args()
    if args.operation == "initializer-error":
        capture_initializer_error(sys.stdin.buffer, args.directory / "initializer-error.log", completed=args.arguments == ["complete"])
        return
    if args.operation == "run":
        fixture = prepare(args.directory, *args.arguments)
        os.execvpe("bash", ["bash", str(Path(__file__).with_name("run.sh")), fixture["mode"]],
                   {**os.environ, **fixture["environment"], "SMOKE_STATE": str(args.directory.resolve())})
    fixture = json.loads((args.directory / "fixture.json").read_text())
    if args.operation == "validate":
        validate_model(json.load(sys.stdin), fixture, Path(args.arguments[0]))
        print("PASS: isolated core Compose with immutable backend and loopback gateway")
        return
    destination = Path(args.arguments[0])
    destination.mkdir(parents=True, exist_ok=True)
    fixture.update(initialPassword=os.environ["SMOKE_INITIAL_PASSWORD"],
                   replacementPassword=os.environ["SMOKE_REPLACEMENT_PASSWORD"], environment=os.environ)
    for log in args.directory.glob("*.log"):
        # Bound retained evidence; raw files and browser artifacts stay private.
        with log.open("rb") as source:
            source.seek(max(0, log.stat().st_size - 2 * 1024 * 1024))
            output = sanitize(source.read().decode(errors="replace"), fixture)
        (destination / log.name).write_text(output)


if __name__ == "__main__":
    main()
