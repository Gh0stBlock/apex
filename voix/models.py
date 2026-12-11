#!/usr/bin/env python3
"""Speech models bundled with the Voix installer, pinned and hash-checked.

parakeet-ultra: FluidInference/parakeet-ultra-coreml, Core ML build of
moondream/parakeet-ultra (post-trained NVIDIA Parakeet TDT 0.6B v3), CC BY 4.0.
silero-vad: FluidInference/silero-vad-coreml, Core ML build of Silero VAD, MIT.

The folders must contain exactly these files: FluidAudio loads optional files
(for example a CTC head) when present, so an extra file changes behaviour.

Usage:
  models.py verify   --dir <FluidAudio Models dir>
  models.py copy     --dir <FluidAudio Models dir> --dest <dir>
  models.py download --dest <dir>
"""
import argparse
import hashlib
import os
import shutil
import sys
import urllib.request

MODELS = {
    "parakeet-ultra": {
        "repo": "FluidInference/parakeet-ultra-coreml",
        "revision": "95eaa59a39d4394f047a4dc5cce480388a60d1b6",
        "files": {
            "Decoder.mlmodelc/analytics/coremldata.bin": "fe92b6cfaa012abd5248c0bc877832f19807015abffc60d87b8ccc8ccb48b3b5",
            "Decoder.mlmodelc/coremldata.bin": "3b06e66768f0df7e21795f50e2b29300e33eeb1a2579dc42c695279c2d308497",
            "Decoder.mlmodelc/model.mil": "956f600207f88396017ca5c96cfa3acd5bfee60835a5b44b762e033a8fb28955",
            "Decoder.mlmodelc/weights/weight.bin": "02a0d219f281b9665bc10c8768649403b2eebbbf4b44c627041d948e0de11bb4",
            "Encoder.mlmodelc/analytics/coremldata.bin": "d87101d824d6723cf95304da33755c3c60e762663b9ef2b0c4bd0aa166a09a0d",
            "Encoder.mlmodelc/coremldata.bin": "397a84a4062f563cbc5f56077c674f09a61d85be5090f61d2f1932afb92ac0fe",
            "Encoder.mlmodelc/model.mil": "f5d601568a4171d99a314c0fe3f6bc67715da2623732a3fb566e050ea83e5848",
            "Encoder.mlmodelc/weights/weight.bin": "315ba01f33cadbf601d43ac7f5c86208b7aa75fdaa34705c9869d5abe3521c9b",
            "JointDecisionv3.mlmodelc/analytics/coremldata.bin": "68d38ca646aebafa7a9329e2efda50f5767c49e89fdb5f77f212072bb66f97c4",
            "JointDecisionv3.mlmodelc/coremldata.bin": "5e3af5a4ce686f6c237cadbd9284e10d333bc0e1546633cd0e430e6194044bc4",
            "JointDecisionv3.mlmodelc/model.mil": "791b3c3cf3eb2079c84623fc880f6bba008d1366e5f8b03e9a8ed8bd4d7194a0",
            "JointDecisionv3.mlmodelc/weights/weight.bin": "3f310b85b82341c53ec383025ab094a4e462ee1c592e1ad7c6bfe39cff66ca25",
            "Preprocessor.mlmodelc/analytics/coremldata.bin": "c9beeb989c8d66f8be11df59bc6df277ec76cee404f6865b46243835ef562f6d",
            "Preprocessor.mlmodelc/coremldata.bin": "dbde3f2300842c1fd51ef3ff948a0bcffe65ffd2dca10707f2509f32c1d65b1d",
            "Preprocessor.mlmodelc/metadata.json": "2a98699e22d279dd37fa1d238aeb1c6db1df0d6fad687775324157689d8f3acf",
            "Preprocessor.mlmodelc/model.mil": "4b8518a956450fec57f06c2a21bdffc26973f7f1fa6842fb38fe917f896b6b93",
            "Preprocessor.mlmodelc/weights/weight.bin": "129b76e3aeafa8afa3ea76d995b964b145fe83700d579f6ff42c4c38fa0968ea",
            "parakeet_vocab.json": "7ec60e05f1b24480736ec0eed40900f4626bce1fa9a60fd700ec7e2a59198735",
        },
    },
    "silero-vad": {
        "repo": "FluidInference/silero-vad-coreml",
        "revision": "b419383c55c110e2c9271fa6ee0ea83d03c70d96",
        "files": {
            "config.json": "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
            "silero-vad-unified-256ms-v6.2.1.mlmodelc/analytics/coremldata.bin": "8067594eb3126ab8318af507f0c00cabfed40d5fedb8a0ee5075dd02e903d909",
            "silero-vad-unified-256ms-v6.2.1.mlmodelc/coremldata.bin": "7db35a4fd995222a7fb0129713473b15d1462572ab4a2e5e4d56bcaad9e40f41",
            "silero-vad-unified-256ms-v6.2.1.mlmodelc/metadata.json": "2740be542c611e1ba358e1849b4e265c65cdf0b17192767e1e5de86a31ac94d6",
            "silero-vad-unified-256ms-v6.2.1.mlmodelc/model.mil": "c6a9d1bf22d413265da0a07a1d14151c3ea2fad296b3aa5859275b33ef1c3270",
            "silero-vad-unified-256ms-v6.2.1.mlmodelc/weights/weight.bin": "53ecc8b5081146140ab654c89109cf001f2183abddd7a2411c5081feeffff063",
        },
    },
}


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def verify(root):
    problems = []
    for folder, spec in MODELS.items():
        base = os.path.join(root, folder)
        for rel, digest in spec["files"].items():
            path = os.path.join(base, rel)
            if not os.path.isfile(path):
                problems.append(f"missing {folder}/{rel}")
            elif sha256(path) != digest:
                problems.append(f"hash mismatch {folder}/{rel}")
    if problems:
        sys.exit("model check failed:\n  " + "\n  ".join(problems))
    print("models ok: " + ", ".join(f"{k} ({len(v['files'])} files)" for k, v in MODELS.items()))


def copy(root, dest):
    verify(root)
    for folder, spec in MODELS.items():
        for rel in spec["files"]:
            target = os.path.join(dest, folder, rel)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            shutil.copyfile(os.path.join(root, folder, rel), target)
    verify(dest)


def download(dest):
    for folder, spec in MODELS.items():
        for rel in spec["files"]:
            url = f"https://huggingface.co/{spec['repo']}/resolve/{spec['revision']}/{rel}"
            target = os.path.join(dest, folder, rel)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            print(f"  {folder}/{rel}")
            with urllib.request.urlopen(url) as r, open(target, "wb") as f:
                shutil.copyfileobj(r, f)
    verify(dest)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("command", choices=["verify", "copy", "download"])
    ap.add_argument("--dir")
    ap.add_argument("--dest")
    a = ap.parse_args()
    if a.command == "verify":
        verify(a.dir)
    elif a.command == "copy":
        copy(a.dir, a.dest)
    else:
        download(a.dest)


if __name__ == "__main__":
    main()
