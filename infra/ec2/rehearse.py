"""On-host recovery checks. Run under the same exclusive lock as the installer."""
import base64
import json
import math
from pathlib import Path
import re
import runpy
import subprocess
import sys
import time
from types import SimpleNamespace


class CheckFailed(RuntimeError):
    """A fixed operator message with no data from the runtime environment."""


def evidence(base, source, measure=False):
    # Don't pass the database URL or credentials in a command line, SSM or stdout.
    result = subprocess.run([
        "systemd-run", "--quiet", "--pipe", "--wait", "--collect", "--uid=ofapp",
        "--property=WorkingDirectory=" + str(base / "current"),
        "--property=EnvironmentFile=" + str(base / "runtime.env"),
        "--property=RuntimeMaxSec=90", "--setenv=NODE_EXTRA_CA_CERTS=" + str(base / "rds-ca.pem"),
        "/opt/node/bin/node", "node_modules/.bin/tsx", "-e",
        source + ("\nmain(true)" if measure else "\nmain()") + ".catch(() => { process.exitCode = 1; });",
    ], capture_output=True, text=True, timeout=100)
    if result.returncode:
        raise CheckFailed("Evidence verification failed")
    data = json.loads(result.stdout)
    fields = ["documents", "exports", "orders", "bytes", "bindings", "sessions", "pending"]
    if (not re.fullmatch("[0-9a-f]{64}", data["fingerprint"])
            or any(type(data[name]) is not int or data[name] < 0 for name in fields)):
        raise CheckFailed("Invalid evidence")
    if measure:
        for label in ("dashboard", "shipments", "payments"):
            row = data["timings"][label]
            if (type(row["rows"]) is not int or row["rows"] < 0 or row["samples"] != 20
                    or any(type(row[key]) not in (float, int) or not math.isfinite(row[key]) for key in ("p50", "p95"))
                    or not 0 <= row["p50"] <= row["p95"]):
                raise CheckFailed("Invalid timing summary")
            print(f'{label} rows={row["rows"]} samples=20 p50={row["p50"]:.2f}ms p95={row["p95"]:.2f}ms', flush=True)
    print("Verified", " ".join(f"{name}={data[name]}" for name in fields), flush=True)
    return data


def compatibility(folder, activation):
    env = (folder / "runtime.env").read_bytes()
    suffix = activation.activation_line(folder)
    mysql = folder / "app" / "prisma" / "mysql"
    migrations = {p.relative_to(mysql): p.read_bytes() for p in mysql.glob("migrations/*/migration.sql")}
    if (not migrations or not env.endswith(suffix) or (folder / "legacy").exists()
            or b'ORDERFLOW_ENV="aws"' not in env.splitlines() or b'DATA_PACK="synthetic"' not in env.splitlines()):
        raise CheckFailed("Missing assessment settings or migrations")
    # A prior release needed both of these fixed switches to keep paid OCR disabled.
    # Ignore only the exact retired defaults when comparing. Never edit a release's settings.
    settings = env[:-len(suffix)]
    retired = (b'EXTRACTOR="default"\n', b'SCAN_READER="none"\n')
    lines = settings.splitlines(keepends=True)
    if all(lines.count(line) == 1 for line in retired):
        settings = b"".join(line for line in lines if line not in retired)
    return settings, (mysql / "schema.prisma").read_bytes(), migrations


def inspect(base, activation, check, expected=(), stop_at=0):
    def pair():
        return tuple(activation.read_record(base, name) for name in ("active", "previous"))

    current, prior = pair()
    builds = tuple((folder / "app").resolve().name for folder in (current, prior))
    print("Current", builds[0], "\nPrevious", builds[1], flush=True)
    if not activation.ready(current):
        raise CheckFailed("Current build is not ready")
    before = check()
    if not expected:
        print("Read-only check passed. No build changed.", flush=True)
        return
    if builds != tuple(expected) or builds[0] == builds[1]:
        raise CheckFailed("Release pair changed")
    if compatibility(current, activation) != compatibility(prior, activation):
        raise CheckFailed("Settings, schema or migrations differ")
    if before["sessions"] or before["pending"] or not before["bindings"]:
        raise CheckFailed("The assessment is busy or has no staff")
    if stop_at - time.time() < 720:
        raise CheckFailed("Insufficient shutdown window")

    start = time.monotonic()
    print("Checking previous build", flush=True)
    activation.activate(base)
    try:
        print("Rollback ready in %.1f seconds" % (time.monotonic() - start), flush=True)
        if pair() != (prior, current) or not activation.ready(prior) or check() != before:
            raise CheckFailed("Previous build or evidence mismatch")
    finally:
        # Restore even when reading the older build's data fails. Never toggle blindly.
        if pair() != (prior, current):
            raise CheckFailed("Unexpected release pointers. Inspect the host.")
        print("Returning to original build", flush=True)
        restore = time.monotonic()
        activation.activate(base)
        if pair() != (current, prior) or not activation.ready(current):
            raise CheckFailed("Original release not restored")
        print("Original ready in %.1f seconds" % (time.monotonic() - restore), flush=True)
    if check() != before:
        raise CheckFailed("Evidence changed")
    print("Rehearsal passed in %.1f seconds. Original build and evidence verified." % (time.monotonic() - start))


if __name__ == "__main__":
    root = Path("/opt/orderflow-assessment")
    try:
        installed = SimpleNamespace(**runpy.run_path(str(root / "activate.py")))
        probe = base64.b64decode(sys.argv[1]).decode()
        measure = sys.argv[3:] == ["--measure"]
        expected = [] if measure else sys.argv[3:]
        inspect(root, installed, lambda: evidence(root, probe, measure), expected, int(sys.argv[2]))
    except CheckFailed as error:
        print(str(error), flush=True)
        sys.exit(1)
    except Exception:
        # The underlying exception can contain a protected path or query output.
        sys.exit("Recovery check failed. Check the last completed step and active release before retrying.")
