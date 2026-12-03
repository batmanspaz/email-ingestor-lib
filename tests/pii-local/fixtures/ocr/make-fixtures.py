"""Synthetic OCR fixtures for the #2945 L3d Swift CLI integration tests. No real document, no real person.
Regenerate: python3 tests/pii-local/fixtures/ocr/make-fixtures.py  (needs reportlab, Pillow, pypdf)"""
import io, os
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas
from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfReader, PdfWriter

HERE = os.path.dirname(os.path.abspath(__file__))
W, H = letter

def pdf(draw):
    b = io.BytesIO(); c = canvas.Canvas(b, pagesize=letter); draw(c); c.showPage(); c.save(); return b.getvalue()

def letter_body(c):
    c.setFont('Helvetica', 14)
    for i, t in enumerate(['EXAMPLE HARDWARE 0412', 'Account number: 4455667788', 'Pat Example',
                           '12 Synthetic Lane', 'Springfield ZZ 00000', 'Total 42.00']):
        c.drawString(72, H - 90 - i * 30, t)

def heading(c):
    # a tall INVOICE heading beside the customer block at the very top of the page (Fable's reproduction)
    c.setFont('Helvetica', 14)
    for i, t in enumerate(['Pat Example', '12 Synthetic Lane', 'Springfield ZZ 00000']):
        c.drawString(72, H - 60 - i * 20, t)
    c.setFont('Helvetica-Bold', 72); c.drawString(330, H - 108, 'INVOICE')
    c.setFont('Helvetica', 12); c.drawString(72, H - 200, 'EXAMPLE HARDWARE 0412')
    c.drawString(72, H - 216, 'Tel 555-0100')
    c.setFont('Helvetica', 14); c.drawString(72, H - 300, 'Total 42.00')

def write(name, data):
    with open(os.path.join(HERE, name), 'wb') as f: f.write(data)

write('heading.pdf', pdf(heading))
plain = pdf(letter_body)
write('plain.pdf', plain)
# What a scanner emits for a landscape feed: content stored sideways on a landscape page, /Rotate makes it upright.
def sideways(deg):
    def draw(c):
        if deg == 90: c.translate(H, 0); c.rotate(90)
        else: c.translate(0, W); c.rotate(-90)
        letter_body(c)
    bb = io.BytesIO(); c = canvas.Canvas(bb, pagesize=(H, W)); draw(c); c.showPage(); c.save()
    r = PdfReader(io.BytesIO(bb.getvalue())); w = PdfWriter(); pg = r.pages[0]; pg.rotate(deg); w.add_page(pg)
    out = io.BytesIO(); w.write(out); return out.getvalue()
for deg in (90, 270):
    write(f'rotate{deg}.pdf', sideways(deg))
r = PdfReader(io.BytesIO(plain)); w = PdfWriter(); w.add_page(r.pages[0]); w.encrypt('synthetic-user-pw', algorithm='AES-256')
b = io.BytesIO(); w.write(b); write('encrypted.pdf', b.getvalue())
write('blank.pdf', pdf(lambda c: None))

# Receipt photo, stored sideways with EXIF Orientation 6 (what a portrait iPhone photo looks like on disk).
img = Image.new('RGB', (1275, 1650), 'white'); d = ImageDraw.Draw(img)
font = ImageFont.truetype('/System/Library/Fonts/Supplemental/Arial.ttf', 40)
for i, t in enumerate(['EXAMPLE HARDWARE 0412', 'Account number: 4455667788', 'Pat Example',
                       '12 Synthetic Lane', 'Springfield ZZ 00000', 'Total 42.00']):
    d.text((120, 150 + i * 90), t, fill='black', font=font)
img.save(os.path.join(HERE, 'upright.jpg'), quality=90)
stored = img.transpose(Image.Transpose.ROTATE_90)  # orientation 6 = displayed after rotating 90 cw
exif = Image.Exif(); exif[0x0112] = 6
stored.save(os.path.join(HERE, 'exif6.jpg'), quality=90, exif=exif.tobytes())
print('ok')

# r2 (lib#115 round 3): small labels beside larger bold values on one baseline (statement style).
def label_value(c):
    c.setFont('Helvetica-Bold', 14); c.drawString(72, H - 60, 'EXAMPLE CREDIT UNION')
    rows = [('Account number', '4455667788', 9, 16), ('Date of birth', '01/02/1970', 8, 18), ('Routing number', '021000021', 8, 22), ('Member no', '77665544', 7, 20)]
    for i, (lab, val, ls, vs) in enumerate(rows):
        y = H - 130 - i * 40
        c.setFont('Helvetica', ls); c.drawString(72, y, lab)
        c.setFont('Helvetica-Bold', vs); c.drawString(300, y, val)
write('label-value.pdf', pdf(label_value))

# a two-page duplex scan whose back page is blank
bb = io.BytesIO(); c = canvas.Canvas(bb, pagesize=letter); letter_body(c); c.showPage(); c.showPage(); c.save()
write('duplex-blank-back.pdf', bb.getvalue())

# a sideways scan with NO /Rotate and NO EXIF (fed sideways, or EXIF stripped)
Image.open(os.path.join(HERE, 'upright.jpg')).transpose(Image.Transpose.ROTATE_90).save(os.path.join(HERE, 'sideways-noexif.jpg'), quality=90)

# #3552 (lib#115 r3): pixel-rotated photos with NO EXIF, every turn, and a label/value photo (small label, big value).
up = Image.open(os.path.join(HERE, 'upright.jpg'))
up.transpose(Image.Transpose.ROTATE_270).save(os.path.join(HERE, 'sideways270-noexif.jpg'), quality=90)
up.transpose(Image.Transpose.ROTATE_180).save(os.path.join(HERE, 'upside-down.jpg'), quality=90)
lv = Image.new('RGB', (1275, 1650), 'white'); d = ImageDraw.Draw(lv)
small = ImageFont.truetype('/System/Library/Fonts/Supplemental/Arial.ttf', 30)
big = ImageFont.truetype('/System/Library/Fonts/Supplemental/Arial Bold.ttf', 64)
d.text((120, 120), 'EXAMPLE CREDIT UNION', fill='black', font=big)
for i, (lab, val) in enumerate([('Account number', '4455667788'), ('Date of birth', '01/02/1970'), ('Routing number', '021000021')]):
    y = 300 + i * 160
    d.text((120, y + 30), lab, fill='black', font=small)  # same baseline as the value
    d.text((620, y), val, fill='black', font=big)
lv.save(os.path.join(HERE, 'label-value.jpg'), quality=90)
for name, t in [('label-value-90.jpg', Image.Transpose.ROTATE_90), ('label-value-270.jpg', Image.Transpose.ROTATE_270), ('label-value-180.jpg', Image.Transpose.ROTATE_180)]:
    lv.transpose(t).save(os.path.join(HERE, name), quality=90)

# a two-page scan whose second page carries content in very faint grey (Vision may read nothing): never a silent drop
bb = io.BytesIO(); c = canvas.Canvas(bb, pagesize=letter); letter_body(c); c.showPage()
c.setFillGray(0.975); c.setFont('Helvetica', 12); c.drawString(72, H - 100, 'SSN 987-65-4321  Pat Example'); c.showPage(); c.save()
write('faint-second-page.pdf', bb.getvalue())
