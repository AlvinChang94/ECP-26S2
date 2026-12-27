"""Retire EC2 builds under the same exclusive lock as installation and rollback."""
import argparse
import os
from pathlib import Path
import re
import shutil

ASSESSMENT = Path("/opt/orderflow-assessment")
PRESENTATION = Path("/opt/orderflow/presentation")
DIGEST = re.compile("[0-9a-f]{64}")
ACTIVATION = re.compile("[0-9a-f]{32}")


def linked_directory(pointer, parent, pattern):
    # An indirect symlink could depend on a directory about to be removed.
    target = pointer.parent / os.readlink(pointer)
    if (target.parent != parent or not pattern.fullmatch(target.name)
            or target.resolve(strict=True) != target or not target.is_dir()):
        raise ValueError("Invalid deployment pointer: " + str(pointer))
    return target


def regular(path):
    return not path.is_symlink() and path.is_file()


def assessment_roots(base):
    records, builds = set(), set()
    for name in ("active", "previous"):
        if name == "previous" and not os.path.lexists(base / name):
            continue
        record = linked_directory(base / name, base / "activations", ACTIVATION)
        if record in records:
            raise ValueError("Rollback must reference a distinct activation")
        build = linked_directory(record / "app", base / "releases", DIGEST)
        env = record / "runtime.env"
        if not regular(build / ".built") or not regular(env) or env.stat().st_mode & 0o077:
            raise ValueError("Invalid retained build or settings: " + name)
        if name == "active":
            for alias, field in (("current", "app"), ("runtime.env", "runtime.env")):
                if base / os.readlink(base / alias) != base / "active" / field:
                    raise ValueError("Unexpected live link: " + alias)
        records.add(record)
        builds.add(build)
    return records, builds


def presentation_roots(base):
    builds = set()
    for name in ("current", "previous"):
        if name == "previous" and not os.path.lexists(base / name):
            continue
        build = linked_directory(base / name, base / "releases", DIGEST)
        if build in builds:
            raise ValueError("Rollback must reference a distinct presentation build")
        if not regular(build / ".ready"):
            raise ValueError("Incomplete retained presentation: " + name)
        builds.add(build)
    return builds


def in_use(releases):
    # A power loss between pointer switch and service restart can leave the
    # running process in an older build. Never remove that build or its settings.
    used = set()
    for cwd in Path("/proc").glob("[0-9]*/cwd"):
        try:
            path = Path(os.readlink(cwd)).relative_to(releases)
        except (FileNotFoundError, ProcessLookupError, ValueError):
            continue
        except PermissionError:
            if os.geteuid() == 0:
                raise
            continue
        if path.parts:
            used.add(releases / path.parts[0])
    return used


def candidates(base, presentation=False, pending=None):
    releases = base / "releases"
    if releases.resolve(strict=True) != releases or not releases.is_dir():
        raise ValueError("Unexpected releases directory")
    if pending:
        if not DIGEST.fullmatch(pending) or (releases / pending).is_symlink():
            raise ValueError("Invalid incoming build path")
    primary = base / ("current" if presentation else "active")
    if not os.path.lexists(primary):
        if os.path.lexists(base / "previous"):
            raise ValueError("Missing live deployment pointer")
        # Fresh install or legacy layout. Let the installer establish the links first.
        return []

    retired = []
    if presentation:
        builds = presentation_roots(base)
    else:
        records, builds = assessment_roots(base)
        for folder in sorted((base / "activations").iterdir()):
            if (ACTIVATION.fullmatch(folder.name) and folder not in records and not folder.is_symlink()
                    and folder.is_dir() and not folder.is_mount() and (folder / "app").is_symlink() and regular(folder / "runtime.env")
                    and {p.name for p in folder.iterdir()} <= {"app", "runtime.env", "legacy"}):
                retired.append(folder)

    # Do not infer a rollback version from file dates. A host with only one
    # pointer may be between installation and its first successful upgrade.
    if not os.path.lexists(base / "previous"):
        return []
    if in_use(releases) - builds:
        raise ValueError("An unretained build is in use. Check deployment state before cleanup.")
    marker = ".ready" if presentation else ".built"
    installer = "setup-presentation.sh" if presentation else "install-assessment.sh"
    for folder in sorted(releases.iterdir()):
        if (not DIGEST.fullmatch(folder.name) or folder in builds or folder.is_symlink()
                or not folder.is_dir() or folder.is_mount()):
            continue
        complete = regular(folder / marker)
        if complete and folder.name == pending:
            continue
        # A killed build may not have reached its completion marker.
        if not complete and not (regular(folder / "package.json") and regular(folder / "infra/ec2" / installer)):
            continue
        retired.append(folder)
        legacy = base / (folder.name + ".env")
        if not presentation and regular(legacy):
            retired.append(legacy)
    return retired


def prune(base, presentation=False, pending=None, dry_run=False):
    paths = candidates(base, presentation, pending)
    before = shutil.disk_usage(base).free
    for path in paths:
        print("Would remove" if dry_run else "Removing", path.relative_to(base), flush=True)
        if not dry_run:
            if path.is_dir():
                shutil.rmtree(path)
            else:
                path.unlink()
    free = shutil.disk_usage(base).free
    print(f"{base.name}: {len(paths)} retired entries, {(free - before) / 2**30:.2f} GiB reclaimed, "
          f"{free / 2**30:.2f} GiB available", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("workspace", choices=("assessment", "presentation", "all"))
    parser.add_argument("--pending")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    for base in (ASSESSMENT, PRESENTATION):
        name = "presentation" if base == PRESENTATION else "assessment"
        if args.workspace == "all" and not base.exists():
            continue
        if args.workspace in ("all", name):
            prune(base, base == PRESENTATION, args.pending, args.dry_run)
