# The PDF corpus of E58.12 (#1234): python3 -I make-corpus.py <this directory> (reportlab, pikepdf, Pillow). cid-cjk.pdf is generated too and
# deleted: a non-embedded CJK font needs a predefined CMap, which the reader never fetches (NO_TEXT).
import os, sys, random
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.lib.utils import ImageReader
import pikepdf, io, zlib
out = sys.argv[1]
pdfmetrics.registerFont(TTFont('DejaVu', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'))
pdfmetrics.registerFont(UnicodeCIDFont('HeiseiMin-W3'))
random.seed(7)
def bill(path, pages, font='Helvetica', noise_kb=0):
    c = canvas.Canvas(path, pagesize=letter)
    c.setTitle('Monthly statement')
    for p in range(1, pages+1):
        c.setFont(font, 11)
        y = 740
        c.drawString(72, y, f'Account 8452 - Monthly statement - page {p} of {pages}'); y -= 18
        c.drawString(72, y, 'Total amount due: $142.37 - Due date: Dec 21, 2026'); y -= 18
        for i in range(30):
            c.drawString(72, y, f'Line {i+1}: Wireless service charge {random.randint(1,99)}.{random.randint(10,99)} USD'); y -= 14
        if noise_kb:
            # an incompressible picture, like a bill's logo and scans, to reach a realistic size
            from PIL import Image
            side = int((noise_kb * 1024 / pages / 3) ** 0.5)
            img = Image.frombytes('RGB', (side, side), os.urandom(side*side*3))
            c.drawImage(ImageReader(img), 400, 600, 100, 100)
        c.showPage()
    c.save()
bill(f'{out}/plain-reportlab.pdf', 3)
bill(f'{out}/cid-truetype.pdf', 2, font='DejaVu')
bill(f'{out}/cid-cjk.pdf', 1, font='HeiseiMin-W3')
bill(f'{out}/bill-700k.pdf', 6, noise_kb=540)
bill(f'{out}/base.pdf', 4, noise_kb=24)
src = pikepdf.open(f'{out}/base.pdf')
src.save(f'{out}/objstm-xrefstm.pdf', object_stream_mode=pikepdf.ObjectStreamMode.generate)
src.save(f'{out}/enc-aes256-empty-user.pdf', encryption=pikepdf.Encryption(owner='owner-secret', user='', R=6), object_stream_mode=pikepdf.ObjectStreamMode.generate)
src.save(f'{out}/enc-aes128-empty-user.pdf', encryption=pikepdf.Encryption(owner='owner-secret', user='', R=4, aes=True))
src.save(f'{out}/enc-rc4-empty-user.pdf', encryption=pikepdf.Encryption(owner='owner-secret', user='', R=3, aes=False, metadata=False))
src.save(f'{out}/linearized.pdf', linearize=True)
c = pikepdf.open(f'{out}/cid-truetype.pdf')
c.save(f'{out}/cid-objstm-enc.pdf', encryption=pikepdf.Encryption(owner='o', user='', R=6, allow=pikepdf.Permissions(extract=False)), object_stream_mode=pikepdf.ObjectStreamMode.generate)
os.remove(f'{out}/base.pdf')
for f in sorted(os.listdir(out)): print(f, os.path.getsize(f'{out}/{f}'))
