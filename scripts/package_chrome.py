"""Package the built Chrome extension with stable order, timestamps and modes."""

from argparse import ArgumentParser
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="path for the new extension ZIP")
    args = parser.parse_args()
    dist = Path(__file__).resolve().parents[1] / "apps" / "chrome" / "dist"
    if not (dist / "manifest.json").is_file():
        parser.error("build the Chrome extension before packaging")
    output = args.output.resolve()
    if output.is_relative_to(dist):
        parser.error("put the ZIP outside apps/chrome/dist")
    entries = sorted(dist.rglob("*"))
    if any(entry.is_symlink() for entry in entries):
        parser.error("extension output contains a symbolic link")

    output.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(output, "x") as archive:
        for entry in entries:
            if not entry.is_file():
                continue
            info = ZipInfo(entry.relative_to(dist).as_posix(), (1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, entry.read_bytes(), ZIP_DEFLATED)


if __name__ == "__main__":
    main()
