#!/usr/bin/env python3
"""Writes the fixtures of file_view (E58.18, #1247):  python3 -I make-view-fixtures.py

It needs fpdf2, pypdf and Pillow, and the DejaVu Sans font. The fixtures are committed; no test runs this script.
  view-bill.pdf          a 3-page phone bill as a real bill is made: an embedded TrueType font written as a CID font (Type0, Identity-H, a
                ToUnicode map), a table of charges, encrypted with an EMPTY user password (AES-128) and an owner password: it opens
                without asking, as the owner's AT&T bill did.
  view-scanned-bill.pdf  a 2-page bill that is only pictures of its pages (a scan): no text layer at all. The values are only in the pictures.
  receipt.png            a small receipt photo stand-in (PNG, with transparency).
  receipt.jpg            the same as a JPEG.
"""
import io
import os

from fpdf import FPDF
from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfReader, PdfWriter

HERE = os.path.dirname(os.path.abspath(__file__))
FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"


def out(name):
    return os.path.join(HERE, name)


def bill_plain():
    pdf = FPDF(format="letter")
    pdf.set_compression(True)
    pdf.set_creation_date(__import__("datetime").datetime(2026, 11, 30, 12, 0, 0))
    pdf.add_font("DejaVu", fname=FONT)
    pdf.add_font("DejaVu", style="B", fname=FONT.replace("DejaVuSans.ttf", "DejaVuSans-Bold.ttf"))
    for p in range(1, 4):
        pdf.add_page()
        pdf.set_font("DejaVu", size=16)
        pdf.cell(0, 10, "Example Wireless - Monthly bill", new_x="LMARGIN", new_y="NEXT")
        pdf.set_font("DejaVu", size=10)
        pdf.cell(0, 6, f"Account 8452 - Page {p} of 3 - Issued Nov 30, 2026", new_x="LMARGIN", new_y="NEXT")
        pdf.ln(4)
        if p == 1:
            pdf.set_font("DejaVu", size=14)
            pdf.cell(0, 9, "Total amount due: $142.37", new_x="LMARGIN", new_y="NEXT")
            pdf.cell(0, 9, "Due date: Dec 21, 2026", new_x="LMARGIN", new_y="NEXT")
            pdf.ln(4)
        pdf.set_font("DejaVu", size=10)
        with pdf.table(col_widths=(60, 40, 30)) as table:
            table.row(["Line", "Service", "Amount"])
            for i in range(12):
                n = (p - 1) * 12 + i + 1
                table.row([f"Line {n}", "Wireless service", f"{(n * 7.31) % 90 + 5:.2f} USD"])
    return bytes(pdf.output())


def encrypt_empty_user(plain):
    w = PdfWriter()
    for page in PdfReader(io.BytesIO(plain)).pages:
        w.add_page(page)
    w.add_metadata({"/Producer": "file_view fixture"})
    w.encrypt(user_password="", owner_password="owner-only", algorithm="AES-128")
    buf = io.BytesIO()
    w.write(buf)
    return buf.getvalue()


def page_picture(lines):
    img = Image.new("RGB", (1275, 1650), "white")
    d = ImageDraw.Draw(img)
    big = ImageFont.truetype(FONT, 44)
    small = ImageFont.truetype(FONT, 30)
    y = 120
    for i, line in enumerate(lines):
        d.text((120, y), line, fill="black", font=big if i < 3 else small)
        y += 70 if i < 3 else 52
    return img


def scanned_pdf():
    pages = [
        page_picture(["Example Water - Bill", "Amount due: $58.20", "Due date: Jan 9, 2027", "Meter 4471 - 12 m3", "Service period Oct 31 - Nov 29"]),
        page_picture(["Example Water - Page 2", "Payments", "Thank you", "Last payment $61.05 on Nov 2"]),
    ]
    buf = io.BytesIO()
    # Pillow writes each picture as a page with no text at all, as a scanner does.
    pages[0].save(buf, format="PDF", save_all=True, append_images=pages[1:], resolution=150.0)
    return buf.getvalue()


def receipt():
    img = Image.new("RGBA", (600, 400), (255, 255, 255, 0))
    d = ImageDraw.Draw(img)
    d.rectangle((20, 20, 580, 380), fill=(255, 255, 255, 255), outline=(0, 0, 0, 255), width=3)
    f = ImageFont.truetype(FONT, 36)
    d.text((50, 60), "Corner Cafe", fill="black", font=f)
    d.text((50, 140), "Total: 12.40 EUR", fill="black", font=f)
    return img


if __name__ == "__main__":
    with open(out("view-bill.pdf"), "wb") as fh:
        fh.write(encrypt_empty_user(bill_plain()))
    with open(out("view-scanned-bill.pdf"), "wb") as fh:
        fh.write(scanned_pdf())
    r = receipt()
    r.save(out("receipt.png"), optimize=True)
    r.convert("RGB").save(out("receipt.jpg"), quality=85)
