"""把 Gemini 画好的时间轴插画接进站里。

    python scripts/import_illustrations.py --dry-run     # 只看会做什么
    python scripts/import_illustrations.py               # 转图，不动代码
    python scripts/import_illustrations.py --apply-code  # 转图 + 改 js/main.js 的 TIMELINE

输入目录 `_gemini-in/`，文件名要能对上场景：
    birth / knead / coffee / blankets / bury / play / birthday  （扩展名随意）

输出：`assets/illustrations/<name>.webp`，1200×900（4:3），质量 82。
"""

import argparse
import os
import re
import sys

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IN_DIR = os.path.join(ROOT, '_gemini-in')
OUT_DIR = os.path.join(ROOT, 'assets', 'illustrations')
MAIN_JS = os.path.join(ROOT, 'js', 'main.js')

SCENES = ['birth', 'knead', 'coffee', 'blankets', 'bury', 'play', 'birthday']
TARGET_W, TARGET_H = 1200, 900
QUALITY = 82


def find_source(scene: str):
    if not os.path.isdir(IN_DIR):
        return None
    for name in os.listdir(IN_DIR):
        stem, ext = os.path.splitext(name)
        if stem.lower() == scene and ext.lower() in ('.png', '.jpg', '.jpeg', '.webp', '.avif'):
            return os.path.join(IN_DIR, name)
    return None


def cover_crop(image: Image.Image, target_ratio: float) -> Image.Image:
    """居中裁到目标比例（先裁后缩，避免留黑边）。"""
    width, height = image.size
    ratio = width / height
    if ratio > target_ratio:
        new_width = int(height * target_ratio)
        left = (width - new_width) // 2
        return image.crop((left, 0, left + new_width, height))
    new_height = int(width / target_ratio)
    top = (height - new_height) // 2
    return image.crop((0, top, width, top + new_height))


def convert(scene: str, source: str, dry_run: bool) -> dict:
    image = Image.open(source)
    if image.mode in ('RGBA', 'LA', 'P'):
        background = Image.new('RGB', image.size, (250, 247, 240))
        converted = image.convert('RGBA')
        background.paste(converted, mask=converted.split()[-1])
        image = background
    else:
        image = image.convert('RGB')

    source_size = image.size
    image = cover_crop(image, TARGET_W / TARGET_H)
    image = image.resize((TARGET_W, TARGET_H), Image.LANCZOS)

    target = os.path.join(OUT_DIR, f'{scene}.webp')
    if dry_run:
        return {'scene': scene, 'from': source_size, 'to': target, 'bytes': 0}

    image.save(target, 'WEBP', quality=QUALITY, method=6)
    old = os.path.join(OUT_DIR, f'{scene}.svg')
    return {'scene': scene, 'from': source_size, 'to': target,
            'bytes': os.path.getsize(target), 'replaced_svg': os.path.exists(old)}


def patch_main_js(scenes: list, dry_run: bool) -> int:
    # newline='' 是关键：不然 Python 会把 CRLF 改写成 LF，整个文件都算改动
    with open(MAIN_JS, encoding='utf-8', newline='') as handle:
        text = handle.read()
    changed = 0
    for scene in scenes:
        pattern = re.compile(r"(assets/illustrations/)" + re.escape(scene) + r"\.svg")
        text, count = pattern.subn(r"\1" + scene + ".webp", text)
        changed += count
    if changed and not dry_run:
        with open(MAIN_JS, 'w', encoding='utf-8', newline='') as handle:
            handle.write(text)
    return changed


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--apply-code', action='store_true', help='同时改 js/main.js 里的图片路径')
    args = parser.parse_args()

    if not os.path.isdir(IN_DIR):
        print(f'还没有 {IN_DIR} 目录，先把图放进该目录再跑这个脚本')
        return 1

    found = []
    for scene in SCENES:
        source = find_source(scene)
        if not source:
            print(f'  缺少 {scene}.*')
            continue
        result = convert(scene, source, args.dry_run)
        found.append(scene)
        if args.dry_run:
            print(f"  {scene:<9} {result['from'][0]}x{result['from'][1]} -> 1200x900（dry-run，未写文件）")
        else:
            print(f"  {scene:<9} {result['from'][0]}x{result['from'][1]} -> {os.path.basename(result['to'])}  "
                  f"{result['bytes'] // 1024} KB" + ('  （覆盖了旧的 svg 引用）' if result.get('replaced_svg') else ''))

    if not found:
        print('一张都没找到，检查文件名是不是 birth/knead/coffee/blankets/bury/play/birthday')
        return 1

    if args.apply_code:
        changed = patch_main_js(found, args.dry_run)
        print(f'js/main.js 里改了 {changed} 处图片路径' + ('（dry-run 未写入）' if args.dry_run else ''))
        if changed == 0:
            print('  提示：可能已经改过了，或者 TIMELINE 里的路径写法变了，手动看一眼')
    else:
        print('只转了图，没改代码（要改加 --apply-code）')

    print(f'\n完成 {len(found)}/{len(SCENES)} 张')
    return 0


if __name__ == '__main__':
    sys.exit(main())
