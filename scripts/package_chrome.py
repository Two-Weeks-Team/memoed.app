"""Build and package Chrome with stable ZIP order, timestamps and modes."""

from argparse import ArgumentParser
from os import link
from pathlib import Path
from subprocess import run
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="path for the new extension ZIP")
    args = parser.parse_args()
    chrome = Path(__file__).resolve().parents[1] / "apps" / "chrome"
    output = args.output.resolve()
    if output.is_relative_to(chrome / "dist"):
        parser.error("put the ZIP outside apps/chrome/dist")
    if output.exists():
        parser.error("ZIP output already exists")

    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as temp:
        staging = Path(temp)
        dist = staging / "dist"
        run(["npm", "run", "build", "--", "--outdir", str(dist)], cwd=chrome, check=True)
        entries = sorted(dist.rglob("*"))
        if not (dist / "manifest.json").is_file():
            parser.error("extension build did not produce a manifest")
        if any(entry.is_symlink() for entry in entries):
            parser.error("extension output contains a symbolic link")

        staged_zip = staging / "extension.zip"
        with ZipFile(staged_zip, "x") as archive:
            for entry in entries:
                if not entry.is_file():
                    continue
                info = ZipInfo(entry.relative_to(dist).as_posix(), (1980, 1, 1, 0, 0, 0))
                info.create_system = 3
                info.external_attr = 0o100644 << 16
                archive.writestr(info, entry.read_bytes(), ZIP_DEFLATED)
        link(staged_zip, output)


if __name__ == "__main__":
    main()
