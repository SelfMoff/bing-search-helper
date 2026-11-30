"""生成扩展图标（16/32/48/128）。运行：
    python icons/make_icons.py
需要 Pillow。图标为蓝底圆角 + 白色放大镜。
"""
from pathlib import Path

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent

TOP = (72, 140, 255)
BOTTOM = (28, 92, 214)


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def draw_icon(size: int) -> Image.Image:
    scale = 8
    s = size * scale
    icon = Image.new("RGBA", (s, s), (0, 0, 0, 0))

    # 竖向渐变
    grad = Image.new("RGBA", (s, s))
    gd = ImageDraw.Draw(grad)
    for y in range(s):
        gd.line([(0, y), (s, y)], fill=lerp(TOP, BOTTOM, y / max(1, s - 1)) + (255,))

    # 圆角遮罩
    mask = Image.new("L", (s, s), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [0, 0, s - 1, s - 1], radius=int(s * 0.24), fill=255
    )
    icon.paste(grad, (0, 0), mask)

    d = ImageDraw.Draw(icon)
    cx, cy = s * 0.435, s * 0.425
    r = s * 0.180
    width = max(1, int(s * 0.072))

    d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=(255, 255, 255, 255), width=width)

    k1, k2 = 0.74, 1.78
    x1, y1 = cx + r * k1, cy + r * k1
    x2, y2 = cx + r * k2, cy + r * k2
    d.line([x1, y1, x2, y2], fill=(255, 255, 255, 255), width=width)
    half = width / 2
    d.ellipse([x2 - half, y2 - half, x2 + half, y2 + half], fill=(255, 255, 255, 255))
    d.ellipse([x1 - half, y1 - half, x1 + half, y1 + half], fill=(255, 255, 255, 255))

    return icon.resize((size, size), Image.LANCZOS)


def main() -> None:
    for size in (16, 32, 48, 128):
        draw_icon(size).save(HERE / f"icon{size}.png")
        print(f"icon{size}.png")


if __name__ == "__main__":
    main()
