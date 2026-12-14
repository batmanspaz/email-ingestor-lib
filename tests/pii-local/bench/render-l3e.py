"""#2945 L3e bench: render the HARDER synthetic set (JSON from synthetic-docs-l3e.mjs --out) to page images.

SYNTHETIC ONLY. Refuses any input document without the generator header + integer seed, and any input/output path
under a real-document location. Writes, per document, ONE image in the variant the generator assigned, plus a sidecar
<id>.render.json {synthetic, generator, seed, id, variant, renderer, sha256, params} that the bench checks before OCR.

Variants (plan §6 L3 additions):
  thermal      Arial Narrow 9 pt at 203 dpi, Floyd-Steinberg dithered (thermal-printer dots), faded to grey
  jpeg150      Courier New 10.5 pt, 150 dpi, JPEG quality 25-40
  skew         Courier 10.5 pt, 200 dpi, rotated 2.0-4.5 degrees (either way), JPEG q70
  perspective  Andale Mono 10 pt, 200 dpi, keystone warp (corners pulled in up to 7%), blur, uneven light, JPEG q60
  fade         Helvetica 10.5 pt, 200 dpi, light-grey ink (55-68%), uneven background, sensor noise, PNG
Usage: python3 -I render-l3e.py <json_dir> <out_dir>
"""
import hashlib
import io
import json
import os
import random
import sys

import fitz  # PyMuPDF
import numpy as np
from PIL import Image, ImageFilter

RENDERER = "render-l3e.py@1"
MARK = "SYNTHETIC-2945"
GENERATOR = "synthetic-docs-l3e@1"
FONTS = "/System/Library/Fonts/Supplemental/"
HOME = os.path.expanduser("~")
FORBIDDEN = [os.path.join(HOME, p) for p in (
    "claude/shared/intake", "claude/intake", "Library/Mobile Documents", "Library/CloudStorage", "Downloads", "Documents", "Desktop")]


def refuse_real(p):
    real = os.path.realpath(p)
    for root in FORBIDDEN + [os.path.realpath(r) for r in FORBIDDEN]:
        if real == root or real.startswith(root + "/") or os.path.abspath(p).startswith(root + "/"):
            sys.exit("E_REAL_DOCUMENT_PATH: refusing a real-document location")


def page_image(text, dpi, fontsize, font, color, char_w):
    lines = text.split("\n")
    margin = 36
    width = max(240, int(max(len(l) for l in lines) * fontsize * char_w) + 2 * margin)
    height = int(len(lines) * fontsize * 1.45) + 2 * margin
    pdf = fitz.open()
    page = pdf.new_page(width=width, height=height)
    kw = {"fontname": font} if not font.endswith(".ttf") else {"fontname": "F0", "fontfile": FONTS + font}
    page.insert_text((margin, margin + fontsize), text, fontsize=fontsize, color=(color, color, color), **kw)
    pix = page.get_pixmap(dpi=dpi, colorspace=fitz.csGRAY)
    return Image.frombytes("L", (pix.width, pix.height), pix.samples)


def gradient(img, lo, rnd):
    w, h = img.size
    ax, ay = rnd.uniform(-1, 1), rnd.uniform(-1, 1)
    xs, ys = np.meshgrid(np.linspace(0, 1, w), np.linspace(0, 1, h))
    g = 1.0 - (1.0 - lo) * np.clip((ax * xs + ay * ys - min(0, ax) - min(0, ay)) / (abs(ax) + abs(ay) + 1e-9), 0, 1)
    return Image.fromarray(np.clip(np.asarray(img, dtype=np.float32) * g, 0, 255).astype(np.uint8))


def perspective_coeffs(src, dst):
    # coefficients mapping OUTPUT (dst) points back to INPUT (src) points, as PIL expects
    a = []
    b = []
    for (x, y), (u, v) in zip(dst, src):
        a.append([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.append(u)
        a.append([0, 0, 0, x, y, 1, -v * x, -v * y]); b.append(v)
    return np.linalg.solve(np.array(a, dtype=np.float64), np.array(b, dtype=np.float64)).tolist()


def render(doc, rnd):
    v = doc["variant"]
    t = doc["text"]
    if v == "thermal":
        img = page_image(t, 203, 9, "Arial Narrow.ttf", 0.2, 0.47)
        img = img.filter(ImageFilter.GaussianBlur(0.5)).convert("1").convert("L")
        lo, hi = rnd.randint(55, 85), rnd.randint(232, 248)
        img = img.point(lambda p: int(lo + (hi - lo) * p / 255))
        return img, "png", {"dpi": 203, "font": "Arial Narrow", "pt": 9, "ink": lo, "paper": hi}
    if v == "jpeg150":
        q = rnd.randint(25, 40)
        return page_image(t, 150, 10.5, "Courier New.ttf", 0.12, 0.62), ("jpg", q), {"dpi": 150, "font": "Courier New", "pt": 10.5, "jpeg_q": q}
    if v == "skew":
        ang = rnd.uniform(2.0, 4.5) * rnd.choice([-1, 1])
        img = page_image(t, 200, 10.5, "cour", 0.12, 0.62).rotate(ang, resample=Image.BICUBIC, expand=True, fillcolor=255)
        return img, ("jpg", 70), {"dpi": 200, "font": "Courier", "pt": 10.5, "deg": round(ang, 2)}
    if v == "perspective":
        img = page_image(t, 200, 10, "Andale Mono.ttf", 0.12, 0.62)
        w, h = img.size
        d = [(rnd.uniform(0, 0.07) * w, rnd.uniform(0, 0.07) * h) for _ in range(4)]
        dst = [(d[0][0], d[0][1]), (w - d[1][0], d[1][1]), (w - d[2][0], h - d[2][1]), (d[3][0], h - d[3][1])]
        src = [(0, 0), (w, 0), (w, h), (0, h)]
        img = img.transform((w, h), Image.PERSPECTIVE, perspective_coeffs(src, dst), Image.BICUBIC, fillcolor=rnd.randint(150, 200))
        img = gradient(img.filter(ImageFilter.GaussianBlur(0.7)), rnd.uniform(0.75, 0.9), rnd)
        return img, ("jpg", 60), {"dpi": 200, "font": "Andale Mono", "pt": 10, "corner_pull_max": 0.07, "pulls": [[round(a / w, 3), round(b / h, 3)] for a, b in d]}
    if v == "fade":
        ink = rnd.uniform(0.55, 0.68)
        img = gradient(page_image(t, 200, 10.5, "helv", ink, 0.56), rnd.uniform(0.84, 0.92), rnd)
        nrng = np.random.default_rng(rnd.randint(0, 2**31))
        arr = np.asarray(img, dtype=np.float32) + nrng.normal(0, 6, (img.size[1], img.size[0]))
        return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8)), "png", {"dpi": 200, "font": "Helvetica", "pt": 10.5, "ink_grey": round(ink, 3)}
    sys.exit("unknown variant")


def main():
    src, out = sys.argv[1], sys.argv[2]
    refuse_real(src)
    refuse_real(out)
    os.makedirs(out, exist_ok=True)
    n = 0
    for name in sorted(os.listdir(src)):
        if not name.endswith(".json"):
            continue
        doc = json.load(open(os.path.join(src, name)))
        if doc.get("synthetic") != MARK or doc.get("generator") != GENERATOR or not isinstance(doc.get("seed"), int) or isinstance(doc.get("seed"), bool):
            sys.exit("E_NOT_SYNTHETIC: a document without the generator header and seed")
        rnd = random.Random(doc["seed"] * 31 + 7)
        img, fmt, params = render(doc, rnd)
        buf = io.BytesIO()
        if isinstance(fmt, tuple):
            img.save(buf, format="JPEG", quality=fmt[1])
            ext = "jpg"
        else:
            img.save(buf, format="PNG")
            ext = "png"
        data = buf.getvalue()
        fname = "%s.%s" % (doc["id"], ext)
        with open(os.path.join(out, fname), "wb") as f:
            f.write(data)
        side = {"synthetic": MARK, "generator": GENERATOR, "seed": doc["seed"], "id": doc["id"], "variant": doc["variant"],
                "renderer": RENDERER, "file": fname, "sha256": hashlib.sha256(data).hexdigest(), "params": params}
        with open(os.path.join(out, doc["id"] + ".render.json"), "w") as f:
            json.dump(side, f)
        n += 1
    print("rendered", n, "synthetic pages")


main()
