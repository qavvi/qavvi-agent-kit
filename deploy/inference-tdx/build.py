"""Build a separate release with measured CPU inference. Leave the original pins untouched."""

import argparse
import importlib.util
from pathlib import Path
import sys

sys.dont_write_bytecode = True
here = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("capsule_guest", here.parent / "capsule-tdx/build.py")
guest = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guest)
guest.HERE = here
guest.DEPENDENCIES.remove("bs58")
guest.SOURCES = [
    "LICENSE",
    "shared/sealed.js",
    "src/capsules/dstack.js",
    "src/capsules/tdx.js",
    "src/capsules/tdx-boot.js",
    "src/capsules/tdx-verify.js",
    "cli/inference-dstack.mjs",
    "src/inference/artifacts.js",
    "src/inference/server.js",
    "src/inference/worker.js",
]

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="Build directory outside the repository")
    guest.build(parser.parse_args().output)
