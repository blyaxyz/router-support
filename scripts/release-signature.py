"""Offline release signing and verification for agent and server artifacts."""

import argparse
import base64
import os
import re
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

parser = argparse.ArgumentParser()
parser.add_argument("operation", choices=["init", "sign", "verify"])
parser.add_argument("--key", type=Path, help="Local private PEM for init or sign")
parser.add_argument("--tag")
parser.add_argument("--file", type=Path)
parser.add_argument("--public", help="Base64-encoded public key")
args = parser.parse_args()
os.umask(0o077)

if args.operation == "init":
    if not args.key:
        parser.error("--key required")
    key = Ed25519PrivateKey.generate()
    with args.key.open("xb") as out:
        out.write(
            key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            )
        )
    print(base64.b64encode(key.public_key().public_bytes_raw()).decode())
else:
    if not args.file or not re.fullmatch(
        r"(v|server-|openwrt-agent-)\d{4}\.\d{1,2}\.\d{1,2}\.\d{1,6}", args.tag or ""
    ):
        parser.error("Provide --file and a valid --tag")
    data = args.tag.encode() + b"\n" + args.file.read_bytes()
    sig = Path(str(args.file) + ".sig")
    if args.operation == "sign":
        if not args.key:
            parser.error("--key required")
        key = serialization.load_pem_private_key(args.key.read_bytes(), password=None)
        if not isinstance(key, Ed25519PrivateKey):
            parser.error("Expected an Ed25519 key")
        with sig.open("xb") as out:
            out.write(key.sign(data))
    else:
        if not args.public:
            parser.error("--public required")
        public = Ed25519PublicKey.from_public_bytes(base64.b64decode(args.public, validate=True))
        public.verify(sig.read_bytes(), data)
        print("Signature verified")
