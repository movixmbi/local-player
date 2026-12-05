import sys
from PIL import Image, ImageDraw
import numpy as np

src, out = sys.argv[1], sys.argv[2]
im = Image.open(src).convert("RGB")

# 裁掉右下角水印：主体 x 480-1635 / y 184-1055，留 20px padding
crop = im.crop((460, 164, 1655, 1075))
w, h = crop.size
print("cropped:", crop.size)

# 从四角 floodfill 一个哨兵色，标记「与边缘连通的背景」
probe = crop.copy()
SENT = (255, 0, 255)
for pt in [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)]:
    ImageDraw.floodfill(probe, pt, SENT, thresh=26)

arr = np.array(probe)
is_bg = (arr[:, :, 0] == 255) & (arr[:, :, 1] == 0) & (arr[:, :, 2] == 255)

rgba = np.array(crop.convert("RGBA"))
rgba[is_bg] = [0, 0, 0, 0]

# 边缘软化：紧贴背景、且本身很白的像素，按距离给半透明
from numpy import roll
near_bg = np.zeros_like(is_bg)
for dy in (-1, 0, 1):
    for dx in (-1, 0, 1):
        near_bg |= roll(roll(is_bg, dy, axis=0), dx, axis=1)
edge = near_bg & ~is_bg
whiteish = (rgba[:, :, :3] >= 240).all(axis=2) & edge
rgba[whiteish, 3] = 80

out_img = Image.fromarray(rgba, "RGBA")
out_img.save(out)
print("saved:", out, out_img.size, "bg px:", int(is_bg.sum()), "edge px:", int(whiteish.sum()))
