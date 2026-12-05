import sys
from PIL import Image
import numpy as np

src, out = sys.argv[1], sys.argv[2]
im = Image.open(src).convert("RGBA")
w, h = im.size

SPLIT = 724      # 右耳机从左耳机的空隙后开始
EXTRA = 30       # 左右各外移 30px（合计拉开 60px）

canvas = Image.new("RGBA", (w + EXTRA * 2, h), (0, 0, 0, 0))
canvas.paste(im.crop((0, 0, SPLIT, h)), (0, 0))
canvas.paste(im.crop((SPLIT, 0, w, h)), (SPLIT + EXTRA * 2, 0))

# 裁到内容边界
a = np.array(canvas)
ys, xs = np.where(a[:, :, 3] > 12)
pad = 12
box = (max(0, xs.min() - pad), max(0, ys.min() - pad),
       min(canvas.size[0], xs.max() + pad), min(canvas.size[1], ys.max() + pad))
trimmed = canvas.crop(box)
print("after spread+trim:", trimmed.size)

# 缩放到 2.4 倍显示尺寸（显示宽 160 → 384）
target_w = 384
ratio = target_w / trimmed.size[0]
target_h = round(trimmed.size[1] * ratio)
final = trimmed.resize((target_w, target_h), Image.LANCZOS)
final.save(out, "PNG", optimize=True)
print("final:", final.size, "->", out)
