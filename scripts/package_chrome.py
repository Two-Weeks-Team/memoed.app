"""Build and package Chrome with stable ZIP order, timestamps and modes."""

from argparse import ArgumentParser
from base64 import b64decode
from hashlib import sha256
from json import loads
from os import link
from pathlib import Path
from subprocess import run
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


def verify(package, origin, version, extension_id):
    origin_parts = urlsplit(origin)
    if origin_parts.scheme != "https" or not origin_parts.hostname or origin_parts.path:
        raise ValueError("judge extension must have a canonical HTTPS origin")
    with ZipFile(package) as archive:
        manifest = loads(archive.read("manifest.json"))
        chrome_id = sha256(b64decode(manifest["key"], validate=True)).hexdigest()[:32].translate(
            str.maketrans("0123456789abcdef", "abcdefghijklmnop")
        )
        matches = [f"https://{origin_parts.hostname}/workspace/*"]
        if manifest.get("manifest_version") != 3 or manifest.get("minimum_chrome_version") != "157":
            raise ValueError("unexpected judge extension manifest or minimum Chrome version")
        if manifest.get("version") != version or chrome_id != extension_id:
            raise ValueError("unexpected judge extension version or ID")
        if manifest.get("externally_connectable") != {"matches": matches}:
            raise ValueError("unexpected judge extension browser message scope")
        panel = archive.read("sidepanel.js")
        for route in ("local", "cloud"):
            if (f"{origin}/workspace/companion/{route}/").encode() not in panel:
                raise ValueError(f"judge extension is missing the {route} Companion URL")


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="path for the new extension ZIP")
    parser.add_argument("--verify", nargs=3, metavar=("ORIGIN", "VERSION", "EXTENSION_ID"),
                        help="check an existing judge ZIP for this origin and extension identity")
    args = parser.parse_args()
    if args.verify:
        try:
            verify(args.output, *args.verify)
        except (KeyError, OSError, ValueError) as error:
            parser.error(str(error))
        return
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
