import base64, re, sys
from pathlib import Path

png = Path(r"D:\软件安装\DeepSeek Harness 桌面端-工作区集\日常闲聊\_probe\earbuds_final.png")
html = Path(r"D:\dev\local-player\index.html")

b64 = base64.b64encode(png.read_bytes()).decode("ascii")
src = f'data:image/png;base64,{b64}'

text = html.read_text(encoding="utf-8")
pat = re.compile(r'(<img class="hp-img" src=")data:image/png;base64,[^"]*(")')
m = pat.search(text)
if not m:
    print("PATTERN NOT FOUND"); sys.exit(1)

old_len = len(m.group(0))
text2 = pat.sub(lambda mm: mm.group(1) + src + mm.group(2), text, count=1)
html.write_text(text2, encoding="utf-8")
print(f"replaced img src: {old_len} -> {len(src)} chars")
print(f"html size: {len(text)} -> {len(text2)} chars")
