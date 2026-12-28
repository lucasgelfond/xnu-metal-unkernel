# Used with tests/browser/chrome-desk.ts (its --out directory): python3 desk-window.py OUT te1
# window.py DIR PREFIX: the first screenshot PREFIX-NNN.png (NNN = s) where the guest display shows a TextEdit-sized white window:
# share of near-white pixels (all channels > 240) inside the display over 12 % (a window's body is ~25 %; wallpaper, Dock and menu
# bar stay under 3 %). Prints the series sparsely and the first time; check that frame by eye.
import sys, os, glob, warnings; warnings.filterwarnings('ignore')
from PIL import Image
d, pre = sys.argv[1], sys.argv[2]
first = None; rows = []
for f in sorted(glob.glob(os.path.join(d, pre + '-*.png'))):
    im = Image.open(f).convert('RGB'); w, h = im.size
    im = im.crop((int(w * 0.06), int(h * 0.19), int(w * 0.94), int(h * 0.90))).reduce(4)
    px = list(im.getdata()); frac = sum(1 for r, g, b in px if r > 240 and g > 240 and b > 240) / len(px)
    t = int(f.rsplit('-', 1)[1][:-4]); rows.append((t, frac))
    if first is None and frac > 0.12: first = t
print(' '.join(f'{t}:{100*x:.0f}' for t, x in rows[::6]))
print('window:', first)
