"""Switch an assessment build and its protected settings under the installer lock."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import uuid

BASE = Path("/opt/orderflow-assessment")
WORKER_READY = Path("/run/orderflow-worker/ready.json")
SERVICES = ["orderflow-web", "orderflow-worker"]


def link(path, target):
    if path.exists() and not path.is_symlink():
        raise ValueError("Refusing to replace a regular path")
    temporary = path.with_name(path.name + ".next")
    temporary.unlink(missing_ok=True)
    temporary.symlink_to(target)
    os.replace(temporary, path)


def check_build(base, release):
    if (release.resolve(strict=True) != release or release.parent != base / "releases"
            or not re.fullmatch("[a-f0-9]{64}", release.name) or not (release / ".built").is_file()):
        raise ValueError("Invalid release directory")


def activation_line(folder):
    return f'\nORDERFLOW_ACTIVATION_ID="{folder.name}"\n'.encode()


def record(base, release, settings, legacy=False):
    check_build(base, release)
    folder = base / "activations" / uuid.uuid4().hex
    folder.mkdir(mode=0o700)
    try:
        (folder / "app").symlink_to(release)
        with (folder / "runtime.env").open("xb") as dest:
            os.fchmod(dest.fileno(), 0o600)
            with settings.open("rb") as source:
                shutil.copyfileobj(source, dest)
            if legacy:
                (folder / "legacy").touch()
            else:
                dest.write(activation_line(folder))
        folder.chmod(0o711)
        return folder
    except Exception:
        shutil.rmtree(folder)
        raise


def read_record(base, name):
    folder = (base / name).resolve(strict=True)
    if folder.parent != base / "activations" or not re.fullmatch("[a-f0-9]{32}", folder.name):
        raise ValueError("Invalid activation directory")
    check_build(base, (folder / "app").resolve(strict=True))
    settings = folder / "runtime.env"
    if settings.is_symlink() or not settings.is_file() or settings.stat().st_mode & 0o077:
        raise ValueError("Missing or exposed runtime settings")
    return folder


def current(base):
    records = base / "activations"
    records.mkdir(exist_ok=True)
    records.chmod(0o711)
    active = base / "active"
    app, settings = base / "current", base / "runtime.env"
    if not active.is_symlink() and (app.exists() or settings.exists()):
        # Convert the original digest.env layout without changing either live value.
        legacy = app.resolve(strict=True)
        if settings.resolve(strict=True) != base / (legacy.name + ".env"):
            raise ValueError("Inconsistent legacy configuration")
        link(active, record(base, legacy, settings, legacy=True))
    old = read_record(base, "active") if active.is_symlink() else None
    link(app, active / "app")
    link(settings, active / "runtime.env")
    return old


def ready(folder):
    try:
        # No redirects. A login page or a stale process is not a healthy release.
        reply = subprocess.check_output(["curl", "-s", "--max-time", "5", "-w", "\\n%{http_code}",
                                         "http://127.0.0.1:3230/api/health"], text=True)
        body, status = reply.rsplit("\n", 1)
        if status != "200":
            return False
        data = json.loads(body)
        if not isinstance(data, dict) or data.get("ready") is not True:
            return False
        subprocess.run(["systemctl", "is-active", "--quiet", "orderflow-worker"], check=True)
        if (folder / "legacy").exists():
            return "activation" not in data
        pid = int(subprocess.check_output(["systemctl", "show", "--property=MainPID", "--value", "orderflow-worker"]))
        return (pid > 0 and data.get("activation") == folder.name and
                json.loads(WORKER_READY.read_text()) == {"activation": folder.name, "pid": pid})
    except (OSError, ValueError, subprocess.CalledProcessError):
        return False


def start(folder):
    subprocess.run(["systemctl", "restart", *SERVICES], check=True)
    for _ in range(45):
        if ready(folder):
            return
        time.sleep(2)
    raise RuntimeError("Readiness failed")


def activate(base, release=None, settings=None):
    old = current(base)
    rollback = release is None
    if rollback and old is None:
        raise ValueError("No active release")
    # An identical repeat should not displace a useful prior version. A change
    # to the settings alone still needs the old settings as a rollback target.
    repeat = (not rollback and old and (base / "previous").is_symlink()
              and (old / "app").resolve() == release
              and (old / "runtime.env").read_bytes() == settings.read_bytes() + activation_line(old))
    candidate = read_record(base, "previous") if rollback else record(base, release, settings)
    if old == candidate:
        raise ValueError("No distinct prior release")
    active = base / "active"
    link(active, candidate)
    try:
        start(candidate)
        if old and not repeat:
            link(base / "previous", old)
    except Exception:
        if old:
            link(active, old)
        else:
            active.unlink()
        if not rollback:
            shutil.rmtree(candidate)
        if old:
            print("Activation failed. Checking restored release.", flush=True)
            try:
                start(old)
            except Exception as error:
                subprocess.run(["systemctl", "stop", *SERVICES], check=True)
                raise RuntimeError("Recovery also failed. Services stopped.") from error
            print("Prior release healthy.", flush=True)
        else:
            subprocess.run(["systemctl", "stop", *SERVICES], check=True)
        raise
    print("Healthy release", (candidate / "app").resolve().name, flush=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["--rollback"]:
        activate(BASE)
    else:
        activate(BASE, Path(sys.argv[1]), Path(sys.argv[2]))
