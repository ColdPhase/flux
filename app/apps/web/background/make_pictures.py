"""Draws Flux's two calm call backgrounds (Sand, Slate) and the four small pictures of the Camera choice's tiles (#1708).

Synthetic, made for Flux: soft walls with a window's light, a shelf and a plant, drawn with Pillow (no photographs, no stock). Run by hand,
the results are committed:  python3 make_pictures.py   (needs Pillow). Sizes: the backgrounds are 1280x720 (a camera is at most 1080p
and a call sends 720p or less), the tiles 168x126 (84x63 at 2x).
"""
from PIL import Image, ImageDraw, ImageFilter

W, H = 1280, 720

SAND = dict(top=(214, 200, 181), bottom=(176, 160, 140), light=(238, 229, 214), shelf=(150, 128, 104), book_a=(160, 122, 96), book_b=(120, 132, 140), plant=(142, 150, 118))
SLATE = dict(top=(150, 164, 182), bottom=(104, 118, 136), light=(188, 199, 212), shelf=(78, 90, 106), book_a=(122, 98, 84), book_b=(206, 190, 168), plant=(112, 138, 128))
ROOM = dict(top=(196, 186, 174), bottom=(140, 128, 114), light=(228, 222, 210), shelf=(112, 96, 80), book_a=(128, 98, 78), book_b=(90, 104, 116), plant=(104, 122, 92))


def vertical(size, top, bottom):
    width, height = size
    image = Image.new('RGB', size, top)
    pixels = image.load()
    for y in range(height):
        t = y / (height - 1)
        row = tuple(round(top[i] + (bottom[i] - top[i]) * t) for i in range(3))
        for x in range(width):
            pixels[x, y] = row
    return image


def room(size, palette, soft):
    """A wall, a window's light on the right, a shelf with two books on the left and a plant: the same drawing at any size."""
    width, height = size
    image = vertical(size, palette['top'], palette['bottom'])
    draw = ImageDraw.Draw(image)
    s = width / W

    def box(x0, y0, x1, y1):
        return [round(x0 * s), round(y0 * s), round(x1 * s), round(y1 * s)]

    draw.rounded_rectangle(box(820, 90, 1130, 400), radius=round(14 * s), fill=palette['light'])
    draw.rectangle(box(90, 250, 430, 262), fill=palette['shelf'])
    draw.rectangle(box(130, 150, 176, 250), fill=palette['book_a'])
    draw.rectangle(box(184, 170, 222, 250), fill=palette['book_b'])
    draw.ellipse(box(980, 470, 1180, 700), fill=palette['plant'])
    draw.rectangle(box(1060, 640, 1100, 720), fill=palette['shelf'])
    return image.filter(ImageFilter.GaussianBlur((9 if soft else 0) * s)) if soft else image


def with_person(image):
    """A plain head-and-shoulders silhouette, so a tile shows what the choice does behind someone."""
    width, height = image.size
    draw = ImageDraw.Draw(image)
    ink = (44, 43, 42)
    r = height * 0.17
    cx = width * 0.5
    draw.ellipse([cx - r, height * 0.2, cx + r, height * 0.2 + 2 * r], fill=ink)
    draw.rounded_rectangle([cx - r * 0.38, height * 0.2 + 1.7 * r, cx + r * 0.38, height * 0.2 + 2.6 * r], radius=4, fill=ink)
    draw.ellipse([cx - r * 2.3, height * 0.2 + 2.2 * r, cx + r * 2.3, height * 0.2 + 7 * r], fill=ink)
    return image


def save(image, name, quality):
    image.save(name, 'WEBP', quality=quality, method=6)


save(room((W, H), SAND, True), 'background-sand.webp', 82)
save(room((W, H), SLATE, True), 'background-slate.webp', 82)
tile = (168, 126)
big = (tile[0] * 3, tile[1] * 3)  # drawn at 3x and scaled down, so the silhouette's edge is smooth


def small(image):
    return image.resize(tile, Image.LANCZOS)


save(small(with_person(room(big, ROOM, False))), 'background-tile-none.webp', 84)
save(small(with_person(room(big, ROOM, True).filter(ImageFilter.GaussianBlur(4.5)))), 'background-tile-blur.webp', 84)
save(small(with_person(room(big, SAND, True))), 'background-tile-sand.webp', 84)
save(small(with_person(room(big, SLATE, True))), 'background-tile-slate.webp', 84)
