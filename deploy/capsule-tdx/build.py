"""Build the measured guest without Docker, ambient node_modules or lifecycle scripts."""

import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
# The inference builder changes HERE for its Compose template, but shares this lock.
GUEST = HERE / "guest"
SOURCES = [
    "LICENSE",
    "cli/capsule-dstack.mjs",
    "shared/sealed.js",
    "src/capsules/dstack.js",
    "src/capsules/http.js",
    "src/capsules/solana.js",
    "src/capsules/swap.js",
    "src/capsules/tdx.js",
    "src/capsules/tdx-boot.js",
    "src/capsules/tdx-verify.js",
    "src/capsules/token.js",
    "src/capsules/transfer.js",
    "src/capsules/wire.js",
    "src/capsules/worker-server.js",
]
DEPENDENCIES = [
    "@noble/curves", "@noble/hashes", "@noble/post-quantum",
    "@phala/dcap-qvl", "bs58", "buffer",
]


def closure(packages):
    """Keep npm's original hoisting and nested dependency resolution."""
    selected = set()
    todo = ["node_modules/" + name for name in DEPENDENCIES]
    while todo:
        key = todo.pop()
        if key in selected:
            continue
        info = packages[key]
        if (not info.get("integrity", "").startswith("sha512-")
                or not info["resolved"].startswith("https://registry.npmjs.org/")
                or info.get("optionalDependencies") or info.get("peerDependencies")):
            raise ValueError(f"Review new guest dependency before releasing {key}")
        selected.add(key)
        for name in info.get("dependencies", {}):
            for parent in (Path(key), *Path(key).parents):
                dep = (parent / "node_modules" / name).as_posix()
                if dep in packages:
                    todo.append(dep)
                    break
            else:
                raise ValueError(f"Missing locked guest dependency {name}")
    return sorted(selected)


def files(edgenet_native=False):
    data = {name: (ROOT / name).read_bytes() for name in SOURCES}
    if edgenet_native:
        for name in ("edgenet.js", "edgenet-native.js", "typed-signers.js"):
            source = "src/capsules/" + name
            data[source] = (ROOT / source).read_bytes()
        # Keep the production guest byte-for-byte reproducible. The candidate
        # uses identical boot and enrollment gates with a native-only factory.
        entry = "cli/capsule-dstack.mjs"
        old = b'import { createSolanaWorker } from "../src/capsules/solana.js";'
        new = (b'import { createNativeEdgenetWorker as createSolanaWorker } '
               b'from "../src/capsules/edgenet-native.js";')
        if data[entry].count(old) != 1:
            raise ValueError("Review the native guest entrypoint")
        data[entry] = data[entry].replace(old, new)
    data["package.json"] = b'{"private":true,"type":"module"}\n'
    # A clean install validates the tarball integrity in the release lockfile.
    # Only runtime JS, metadata and attribution for the selected tree ship.
    with tempfile.TemporaryDirectory(prefix="qavvi-build-") as tmp:
        root = Path(tmp)
        for name in ("package.json", "package-lock.json"):
            shutil.copyfile(GUEST / name, root / name)
        packages = json.loads((root / "package-lock.json").read_text())["packages"]
        selected = closure(packages)
        subprocess.run(["npm", "ci", "--ignore-scripts", "--omit=dev", "--no-audit",
                        "--no-fund", "--prefer-offline"], cwd=root, check=True)
        for name in selected:
            base = root / name
            if json.loads((base / "package.json").read_text())["version"] != packages[name]["version"]:
                raise ValueError(f"Incorrect version for {name}")
            for item in base.rglob("*"):
                if "node_modules" in item.relative_to(base).parts:
                    continue
                if item.is_symlink():
                    raise ValueError(f"Unexpected symlink in {name}")
                if item.is_file() and (item.suffix in (".js", ".cjs", ".mjs", ".json")
                                       or item.name.lower().startswith(("license", "licence", "notice", "copyright"))):
                    data[item.relative_to(root).as_posix()] = item.read_bytes()
    return data


def build(destination, edgenet_native=False):
    if ROOT in (destination.resolve(), *destination.resolve().parents):
        raise ValueError("Keep the private deployment directory outside the checkout.")
    payload = io.BytesIO()
    with tarfile.open(fileobj=payload, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for name, content in sorted(files(edgenet_native).items()):
            entry = tarfile.TarInfo(name)
            entry.mode = 0o444
            entry.size = len(content)
            archive.addfile(entry, io.BytesIO(content))
    compressed = io.BytesIO()
    with gzip.GzipFile(fileobj=compressed, mode="wb", mtime=0, compresslevel=9) as gz:
        gz.write(payload.getvalue())
    data = compressed.getvalue()
    if len(data) > 4194304 or payload.tell() > 16777216:
        raise ValueError("The guest would refuse this archive size.")
    sha = hashlib.sha256(data).hexdigest()
    compose = (HERE / "compose.yml.in").read_text().replace("@SHA256@", sha)
    destination.mkdir(exist_ok=True, parents=True, mode=0o700)
    bundle = destination / f"qavvi-tdx-worker-{sha}.tgz"
    bundle.write_bytes(data)
    (destination / "compose.yml").write_text(compose)
    print(f"Worker SHA-256 {sha}")
    print(f"Uncompressed tar SHA-256 {hashlib.sha256(payload.getvalue()).hexdigest()}")
    print(f"Compose file SHA-256 {hashlib.sha256(compose.encode()).hexdigest()}")
    print(bundle)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="Build directory outside the repository")
    parser.add_argument("--edgenet-native", action="store_true",
                        help="Build the separate Edgenet v2 candidate")
    args = parser.parse_args()
    build(args.output, args.edgenet_native)
