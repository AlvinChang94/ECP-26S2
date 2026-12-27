"""Package the application and its reviewed private evidence for the EC2 installer."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile


def main() -> None:
    root = Path(__file__).resolve().parents[2]
    output = Path(sys.argv[1]).resolve()
    raw = subprocess.check_output(["git", "ls-files", "-z"], cwd=root)
    allowed_folders = {"src", "scripts", "prisma", "public", "tests"}
    build_files = {
        "AGENTS.md", "next.config.ts", "package-lock.json", "package.json",
        "prisma.config.ts", "prisma.mysql.config.ts", "tsconfig.json",
    }
    files = {
        path for path in (Path(os.fsdecode(value)) for value in raw.split(b"\0") if value)
        if path.parts[0] in allowed_folders or str(path) in build_files
    }
    files.update(map(Path, (
        "infra/ec2/setup-presentation.sh",
        "infra/ec2/prune.py",
        "scripts/spectra/import-originals.ts",
        "scripts/spectra/presentation-aws-env.cjs",
        "scripts/spectra/presentation-env.cjs",
    )))

    workspace = Path("data/spectra-originals")
    manifest_path = workspace / "originals.json"
    files.add(manifest_path)
    files.update(path.relative_to(root) for path in (root / workspace / "navision").glob("*.json"))
    manifest = json.loads((root / manifest_path).read_text())
    for entry in manifest["documents"]:
        name = Path(entry["file"])
        if name.name != str(name) or name.suffix.lower() != ".pdf":
            raise ValueError("The original document name must be a PDF basename.")
        relative = workspace / "inbox" / name
        with (root / relative).open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest() != entry["sha256"]:
                raise ValueError(f"PDF hash differs from the reviewed manifest: {name}")
        files.add(relative)

    for relative in files:
        source = root / relative
        if not source.is_file() or source.is_symlink() or not source.resolve().is_relative_to(root):
            raise ValueError(f"Invalid release file: {relative}")
    with open(output, "xb", opener=lambda name, flags: os.open(name, flags, 0o600)) as archive:
        with tarfile.open(fileobj=archive, mode="w:gz", compresslevel=4) as bundle:
            for relative in sorted(files):
                bundle.add(root / relative, arcname=str(relative), recursive=False)
    with output.open("rb") as archive:
        print(hashlib.file_digest(archive, "sha256").hexdigest())


if __name__ == "__main__":
    main()
