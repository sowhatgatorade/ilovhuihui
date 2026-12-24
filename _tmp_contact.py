from PIL import Image, ImageDraw
import os
base = r"E:\web\huihui\assets\photos"
ids = [f"g{i:02d}" for i in range(1, 29)]
cols, tw, th = 7, 200, 260
rows = (len(ids) + cols - 1) // cols
sheet = Image.new("RGB", (cols * tw, rows * (th + 24)), "white")
d = ImageDraw.Draw(sheet)
for idx, pid in enumerate(ids):
    p = os.path.join(base, pid + "-thumb.jpg")
    im = Image.open(p).convert("RGB")
    im.thumbnail((tw - 8, th - 8))
    x = (idx % cols) * tw + (tw - im.width) // 2
    y = (idx // cols) * (th + 24) + (th - im.height) // 2
    sheet.paste(im, (x, y))
    d.text(((idx % cols) * tw + 6, (idx // cols) * (th + 24) + th + 2), pid, fill="black")
sheet.save(r"E:\web\huihui\_contact_curated.jpg", quality=90)
print("saved", sheet.size)
