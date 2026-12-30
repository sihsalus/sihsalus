#!/usr/bin/env python3
"""Prepare or apply one approved, preloaded FUA generator image on QLTY."""

import argparse
import importlib.util
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys

import deploy


release = deploy.releases
spec = importlib.util.spec_from_file_location("reconcile", deploy.DIRECTORY / "reconcile-qlty.py")
inventory = importlib.util.module_from_spec(spec)
spec.loader.exec_module(inventory)
qlty = inventory.qlty
SERVICE = release.FUA_GENERATOR
SOURCE = "https://github.com/sihsalus/Generador-de-FUA"


def tables(root, database):
    # Only catalog identities. A successful application restart must preserve each table.
    query = ("SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace "
             "WHERE n.nspname='public' AND c.relkind='r' ORDER BY c.oid")
    result = release.run(["docker", "exec", database, "sh", "-ec",
                          'export PGPASSWORD="$POSTGRES_PASSWORD" PGOPTIONS="-c default_transaction_read_only=on"; '
                          'exec psql -X -w -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -v ON_ERROR_STOP=1 -c "$1"',
                          "catalog", query], root=root)
    ids = result.splitlines()
    release.require(ids and all(item.isdigit() for item in ids), "Cannot verify existing FUA tables")
    return ids


def verify_fua(root, selected, before, table_ids):
    after = inventory.runtime_snapshot(root, selected)
    release.require(all(item == before[name] for name, item in after.items() if name != SERVICE),
                    "Another container or volume changed during the FUA update")
    release.require(after[SERVICE]["health"] == "healthy" and
                    tables(root, before[inventory.PG]["id"]) == table_ids, "FUA health or table identities changed")
    # The gateway sends every subpath to /. Check database readiness directly.
    release.run(["docker", "exec", after[SERVICE]["id"], "node", "-e",
                 """fetch('http://127.0.0.1:3000/health', {signal: AbortSignal.timeout(5000)})
                    .then(async r => { if (r.status !== 200 || (await r.json()).status !== 'ok') process.exit(1); })
                    .catch(() => process.exit(1))"""], root=root, timeout=12)
    status = release.run(["curl", "--silent", "--output", "/dev/null", "--write-out", "%{http_code}",
                          "--max-time", "10", qlty.QLTY_URL + "/services/fua-generator/"], root=root)
    release.require(status == "200", "FUA is unavailable through the QLTY gateway")


def validate_image(root, revision, image_id, platform):
    image = release.inspect_image(image_id, root)
    release.require(image["id"] == image_id and image["revision"] == revision and image["source"] == SOURCE and
                    f"{image['os']}/{image['arch']}" == platform, "FUA image, repository, revision or platform differs")


def update(root, revision, image_id, previous_id, apply=False):
    release.require(release.matches(revision, release.SHA) and release.matches(image_id, release.DIGEST) and
                    release.matches(previous_id, release.DIGEST), "Full commit and both runtime image IDs are required")
    root = deploy.checked_root(root)
    with release.release_lock(root) as state:
        release.require(deploy.env_value(root, "SIHSALUS_RELEASE_MANIFEST"), "A retained QLTY release is required")
        current = deploy.current_release(root)
        release.require(current["target"] == {"environment": "qlty", "nodeId": qlty.QLTY_NODE} and
                        "fua" in current["compose"]["profiles"] and {SERVICE, inventory.PG} <= set(current["services"]),
                        "Expected the QLTY installation with FUA enabled")
        release.verify_checkout(current, root)
        qlty.check_history(root, current)
        release.require(any(re.fullmatch(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", path.parent.name)
                            for path in deploy.history(root)), "A verified deployment journal is required")
        installed = current["services"][SERVICE]["imageId"]
        release.require(installed in (previous_id, image_id), "Installed generator differs from the reviewed version")
        validate_image(root, revision, image_id, current["compose"]["platform"])
        release.verify_runtime(current, root)
        release.verify_images(current, root)
        before = inventory.runtime_snapshot(root, current)
        db = before[inventory.PG]
        table_ids = tables(root, db["id"])

        def verify(selected):
            verify_fua(root, selected, before, table_ids)

        verify(current)
        deploy.verify_external(current, root, qlty.QLTY_URL)
        if installed == image_id:
            return "unchanged"
        release.require(shutil.disk_usage(root).free >= 2 * 1024 ** 3, "Keep at least 2 GiB free after importing FUA")
        candidate = deploy.candidate_release(current, root)
        candidate["services"][SERVICE] = {"image": image_id, "imageId": image_id}
        release.validate_manifest(candidate)
        release.verify_compose(candidate, root, root / ".env")
        release.verify_images(candidate, root)
        if not apply:
            return "prepared"
        subprocess.run(["bash", str(deploy.DIRECTORY / "qlty-pre-fua-backup.sh"), db["id"], db["image"]],
                       cwd=root, check=True, timeout=600)
        release.require(inventory.runtime_snapshot(root, current) == before, "Runtime changed during the FUA backup")
        verify(current)
        deploy.apply(candidate, current, root, state, [SERVICE], qlty.QLTY_URL, verify_component=verify)
        return "updated"


if __name__ == "__main__":
    def interrupted(_number, _frame):
        raise KeyboardInterrupt

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--image-id", required=True)
    parser.add_argument("--previous-image-id", required=True)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    signal.signal(signal.SIGTERM, interrupted)
    try:
        print("FUA:", update(Path.cwd(), args.commit, args.image_id, args.previous_image_id, args.apply))
    except (release.ManifestError, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        message = str(error) if isinstance(error, release.ManifestError) else "Cannot complete the QLTY FUA operation"
        sys.exit(f"[deploy-qlty-fua] {message}")
