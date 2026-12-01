#!/usr/bin/env python3
"""Perceptual hash (dHash) comparison for RiseScope profile-photo research.

Usage:
    phash.py <image-url-1> <image-url-2>
    phash.py --hash <image-url>

Compares two publicly reachable images (e.g. a YouTube channel avatar vs a
candidate Facebook/Instagram profile picture) by 64-bit difference hash and
prints JSON: {"hash1": ..., "hash2": ..., "distance": N, "match": bool}.
With --hash, prints {"hash": ...} for one image.

A match is distance <= 10 (same photo, possibly resized/recompressed).
No secrets are involved: both inputs are public image URLs.
"""
import io
import json
import sys
import urllib.parse
import urllib.request

from PIL import Image

MAX_BYTES = 5 * 1024 * 1024
MATCH_DISTANCE = 10


def fetch_image(url: str) -> Image.Image:
    host = urllib.parse.urlparse(url).hostname or ""
    headers = {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
        "Accept": "image/avif,image/webp,image/*,*/*;q=0.8",
    }
    # CDNs (notably Instagram's) often 403 without a same-site referer.
    if "cdninstagram.com" in host or "instagram.com" in host:
        headers["Referer"] = "https://www.instagram.com/"
    elif "facebook.com" in host or "fbcdn.net" in host:
        headers["Referer"] = "https://www.facebook.com/"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=20) as resp:
        data = resp.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("image too large")
    img = Image.open(io.BytesIO(data))
    return img.convert("L")


def dhash(img: Image.Image) -> str:
    small = img.resize((9, 8), Image.LANCZOS)
    px = list(small.getdata())
    bits = []
    for y in range(8):
        for x in range(8):
            bits.append("1" if px[y * 9 + x] > px[y * 9 + x + 1] else "0")
    return "%016x" % int("".join(bits), 2)


def hamming(h1: str, h2: str) -> int:
    return bin(int(h1, 16) ^ int(h2, 16)).count("1")


def main() -> int:
    args = sys.argv[1:]
    try:
        if len(args) == 2 and args[0] == "--hash":
            print(json.dumps({"hash": dhash(fetch_image(args[1]))}))
            return 0
        if len(args) == 2:
            h1 = dhash(fetch_image(args[0]))
            h2 = dhash(fetch_image(args[1]))
            dist = hamming(h1, h2)
            print(json.dumps({"hash1": h1, "hash2": h2, "distance": dist,
                              "match": dist <= MATCH_DISTANCE}))
            return 0
        print("usage: phash.py <url1> <url2> | phash.py --hash <url>", file=sys.stderr)
        return 2
    except Exception as exc:
        print(f"phash.py error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
