"""#2945 L2 bench: render SYNTHETIC documents (JSON from synthetic-docs.mjs --out) to page images for the OCR comparison.

Two variants per document:
  clean    300 dpi grayscale PNG (a flat scan)
  degraded 150 dpi grayscale JPEG at quality 35, rotated 1.5 degrees (a poor phone photo / thermal-ish fade)
Usage: python3 -I render-synthetic.py <json_dir> <out_dir>
"""
import json
import os
import sys

import fitz  # PyMuPDF

src, out = sys.argv[1], sys.argv[2]
os.makedirs(out, exist_ok=True)
for name in sorted(os.listdir(src)):
    if not name.endswith(".json"):
        continue
    doc = json.load(open(os.path.join(src, name)))
    pdf = fitz.open()
    page = pdf.new_page(width=612, height=792)
    page.insert_text((48, 64), doc["text"], fontname="cour", fontsize=10.5, color=(0.15, 0.15, 0.15))
    base = os.path.join(out, doc["id"])
    page.get_pixmap(dpi=300, colorspace=fitz.csGRAY).save(base + ".clean.png")
    # degraded: render, rotate via a second PDF page, low dpi, heavy JPEG
    tmp = fitz.open()
    p2 = tmp.new_page(width=612, height=792)
    p2.show_pdf_page(p2.rect, pdf, 0, rotate=1.5)
    p2.get_pixmap(dpi=150, colorspace=fitz.csGRAY).save(base + ".degraded.jpg", jpg_quality=35)
print("rendered", len([n for n in os.listdir(out) if n.endswith(".png")]), "documents")
