# The fpdf2 producer of the E58.12 corpus (#1234): python3 -I make-corpus-fpdf2.py <this directory>.
import sys
from fpdf import FPDF
out = sys.argv[1]
pdf = FPDF(); pdf.set_compression(True)
pdf.add_font('DejaVu', fname='/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf')
for p in range(1, 4):
    pdf.add_page(); pdf.set_font('DejaVu', size=11)
    pdf.cell(0, 8, f'Account 8452 - Monthly statement - page {p} of 3', new_x='LMARGIN', new_y='NEXT')
    pdf.cell(0, 8, 'Total amount due: $142.37 - Due date: Dec 21, 2026 - Façade €', new_x='LMARGIN', new_y='NEXT')
    for i in range(25): pdf.cell(0, 6, f'Line {i+1}: Wireless service charge {i*3+1}.99 USD', new_x='LMARGIN', new_y='NEXT')
pdf.output(f'{out}/fpdf2-truetype.pdf')
