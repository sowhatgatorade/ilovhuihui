"""把站点打成 EdgeOne Pages「直接上传」用的静态包。

    python scripts/pack-deploy.py --dry-run        # 只看会动哪些文件，不落盘、不打 zip
    python scripts/pack-deploy.py                  # 同步到 _deploy/huihui + 生成 _deploy/huihui-edgeone.zip
    python scripts/pack-deploy.py --prune          # 顺带删掉目标目录里源站已经没有的文件
    python scripts/pack-deploy.py --dest E:\\web\\_deploy\\_dryrun\\huihui   # 只写到演练目录（zip 也落在 _dryrun）
    python scripts/pack-deploy.py --include assets/desktop-pet/3d-dev/      # 临时放行某个被排除的目录

默认行为（安全的那一面）：
  * **只增改，不删除**。目标目录里多出来的文件要显式 `--prune` 才删。
  * `--dest` 给了自定义目录时，zip 默认落在**它旁边**（`<dest>-edgeone.zip`），
    不会去覆盖 `_deploy/huihui-edgeone.zip` 那份线上基线。

zip 约定（EdgeOne 直接上传的硬要求）：
  * `index.html` 必须在压缩包的**最外层**，不能多套一层 `huihui/`；
  * 只写文件条目，不写目录条目（上一版包里那几个空的 `assets/assets/` 就是这么来的）。
  * 文本类用 deflate，图片/视频/字体本来压过，直接 stored —— 少一份 CPU，包还小一点。

排除清单见 DEFAULT_EXCLUDES。`--include` 的优先级高于 `--exclude`。
"""

import argparse
import fnmatch
import os
import re
import shutil
import sys
import time
import zipfile
from fnmatch import fnmatchcase

# ---------------------------------------------------------------- 常量

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))   # E:\web\huihui
PARENT = os.path.dirname(ROOT)                                       # E:\web

DEFAULT_DEST = os.path.join(PARENT, '_deploy', 'huihui')
DEFAULT_ZIP = os.path.join(PARENT, '_deploy', 'huihui-edgeone.zip')

# EdgeOne Pages「直接上传」的限制（2026-12 官方文档）：单次 20000 个文件、单文件 25MB、项目存 5GiB。
# 超了不会静默成功，控制台会飘红 —— 所以本地先算一遍，别等上传到一半才发现。
MAX_FILES = 20000
MAX_FILE_BYTES = 25 * 1024 * 1024
MAX_TOTAL_BYTES = 5 * 1024 * 1024 * 1024

# 默认排除：写成相对 huihui/ 的 POSIX 路径。结尾带 "/" 表示「整个目录」。
# 判断方式是「逐文件」过滤，不是剪枝，所以 --include 能把被排除目录里的某个文件放回来。
DEFAULT_EXCLUDES = [
    # —— 纯本地素材/工具，全站零引用，体积最大（gemini-3d-kit 217MB、docs 46MB）——
    'gemini-3d-kit/',
    '_refs-for-gemini/',
    '_gemini-in/',
    '_refs/',
    'docs/',
    '_work/',
    '.tmp-v5/',
    # —— 代码/工具/测试/服务端，静态托管时不该公开 ——
    'scripts/',
    'deploy/',          # ⚠ 里面是 deploy/tencent.json（腾讯云 secretId/secretKey），传上去等于把密钥公开
    'api/',
    'tests/',
    'server.js',        # Node 后端源码，EdgeOne 不会执行它，只会被当静态文件下载
    '*.py',
    '*.pyc',
    '__pycache__/',
    '*.zip',
    '*.md',
    'README.md',
    '*.bak',
    'data/',            # 留言数据（访客隐私 + 静态站写不进去）；data/*.json.bak 也在这里面
    'data/*.json.bak',
    '.git/',
    '.gitignore',
    '_mirror*.ps1',
    '_download-log.txt',
    '_contact_curated.jpg',
    '_tmp_contact.py',
    'CNAME',            # EdgeOne 不需要，带上反而像 GitHub Pages 的产物
    # —— 桌宠开发用的原始 PNG（S1 的中间产物，7.3MB）；线上只认 assets/desktop-pet/<skin>/ ——
    'assets/desktop-pet/3d-dev/',
]

# 已经压过的格式，进 zip 时直接 stored（deflate 它们纯属白烧 CPU）
STORE_EXT = {
    '.webp', '.avif', '.jpg', '.jpeg', '.png', '.gif', '.ico',
    '.mp4', '.m4v', '.webm', '.mov',
    '.woff', '.woff2', '.ttf', '.otf',
    '.zip', '.gz', '.br',
}
DEFLATE_EXT = {'.html', '.htm', '.css', '.js', '.mjs', '.json', '.svg', '.txt', '.xml', '.webmanifest', '.map'}

REF_RE = re.compile(r'''(?:src|href)\s*=\s*["']([^"']+)["']''', re.I)


# ---------------------------------------------------------------- 工具

def posix(path):
    return path.replace(os.sep, '/').replace('\\', '/')


def match(rel, pattern):
    """把一条排除/包含规则和相对路径比一下。rel 用 POSIX 风格。"""
    rel = posix(rel)
    pat = posix(pattern).strip()
    if not pat:
        return False
    if pat.endswith('/'):                       # 目录：命中自己或自己下面的一切
        head = pat.rstrip('/')
        return rel == head or rel.startswith(head + '/')
    if fnmatchcase(rel, pat):
        return True
    if '/' not in pat:                          # 裸文件名/后缀：层级不限
        return fnmatchcase(rel.rsplit('/', 1)[-1], pat)
    return False


def is_excluded(rel, excludes, includes):
    if any(match(rel, p) for p in includes):
        return False
    return any(match(rel, p) for p in excludes)


def walk_source(excludes, includes):
    """返回 {相对路径: 绝对路径}，按 posix 路径排序。"""
    found = {}
    for dirpath, dirnames, filenames in os.walk(ROOT):
        rel_dir = os.path.relpath(dirpath, ROOT)
        rel_dir = '' if rel_dir == '.' else posix(rel_dir)
        # .git 永远不看，别浪费时间遍历对象库
        dirnames[:] = [d for d in dirnames if d != '.git']
        for name in filenames:
            rel = f'{rel_dir}/{name}' if rel_dir else name
            if is_excluded(rel, excludes, includes):
                continue
            full = os.path.join(dirpath, name)
            if os.path.islink(full) or not os.path.isfile(full):
                continue
            found[rel] = full
    return dict(sorted(found.items()))


def walk_dest(dest):
    out = {}
    if not os.path.isdir(dest):
        return out
    for dirpath, dirnames, filenames in os.walk(dest):
        dirnames[:] = [d for d in dirnames if d != '.git']
        rel_dir = os.path.relpath(dirpath, dest)
        rel_dir = '' if rel_dir == '.' else posix(rel_dir)
        for name in filenames:
            rel = f'{rel_dir}/{name}' if rel_dir else name
            out[posix(rel)] = os.path.join(dirpath, name)
    return out


def human(n):
    for unit in ('B', 'KB', 'MB', 'GB'):
        if n < 1024 or unit == 'GB':
            return f'{n:.0f} {unit}' if unit == 'B' else f'{n:.1f} {unit}'
        n /= 1024.0
    return f'{n:.1f} GB'


def same_file(src, dst):
    """大小 + 修改时间都一致才算没变（mtime 留 1ms 容差，Windows 文件系统精度够用）。"""
    try:
        s, d = os.stat(src), os.stat(dst)
    except OSError:
        return False
    if s.st_size != d.st_size:
        return False
    return d.st_mtime + 1e-3 >= s.st_mtime


def zip_dt(mtime):
    t = time.localtime(mtime)
    if t.tm_year < 1980:
        return (1980, 1, 1, 0, 0, 0)
    return (t.tm_year, t.tm_mon, t.tm_mday, t.tm_hour, t.tm_min, t.tm_sec)


def check_refs(index_html, staged):
    """index.html 里的本地 src/href 是否都躺在包里。"""
    with open(index_html, 'r', encoding='utf-8', errors='replace') as fh:
        html = fh.read()
    local, missing = 0, []
    for raw in REF_RE.findall(html):
        ref = raw.strip()
        if not ref or ref.startswith(('#', '//', 'mailto:', 'tel:', 'data:', 'javascript:')):
            continue
        if re.match(r'^[a-z]+:', ref, re.I):
            continue
        ref = ref.split('?', 1)[0].split('#', 1)[0]
        if not ref:
            continue
        ref = posix(ref).lstrip('/')
        local += 1
        if ref not in staged:
            missing.append(ref)
    return local, sorted(set(missing))


# ---------------------------------------------------------------- 主流程

def main(argv=None):
    ap = argparse.ArgumentParser(
        description='同步 huihui/ 到部署暂存目录并打 EdgeOne 静态包（index.html 在 zip 根）。',
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog='排除清单默认写在脚本里；--include 优先于 --exclude，用来临时放行某个被排除的路径。')
    ap.add_argument('--dest', default=None, help=f'暂存目录，默认 {DEFAULT_DEST}')
    ap.add_argument('--zip', default=None,
                    help='zip 路径；默认 _deploy/huihui-edgeone.zip（给了 --dest 时默认落在它旁边）')
    ap.add_argument('--prune', action='store_true', help='删除目标目录里源站已不存在的文件（默认不删）')
    ap.add_argument('--dry-run', action='store_true', help='只打印计划，不写文件、不打 zip')
    ap.add_argument('--include', action='append', default=[], metavar='PATTERN',
                    help='放行被默认排除的路径（可重复），例如 --include assets/desktop-pet/3d-dev/')
    ap.add_argument('--exclude', action='append', default=[], metavar='PATTERN',
                    help='额外排除的路径（可重复）')
    ap.add_argument('--no-ref-check', action='store_true', help='跳过 index.html 本地引用自检')
    ap.add_argument('--quiet', action='store_true', help='只打印汇总，不逐条列文件')
    args = ap.parse_args(argv)

    dest = os.path.abspath(args.dest) if args.dest else DEFAULT_DEST
    if args.zip:
        zip_path = os.path.abspath(args.zip)
    elif args.dest:
        zip_path = os.path.join(os.path.dirname(dest), os.path.basename(dest) + '-edgeone.zip')
    else:
        zip_path = DEFAULT_ZIP

    # ---- 安全闸：不许打自己、不许把源目录当目标、不许往源目录里写 ----
    src_real, dest_real = os.path.realpath(ROOT), os.path.realpath(dest)
    if src_real == dest_real:
        sys.exit('[!] --dest 不能等于源目录')
    if dest_real.startswith(src_real + os.sep):
        sys.exit('[!] --dest 不能放在 huihui/ 里面')
    if os.path.realpath(zip_path).startswith(src_real + os.sep):
        sys.exit('[!] --zip 不能写到 huihui/ 里面')
    if os.path.isdir(zip_path):
        sys.exit(f'[!] --zip 指向的是一个目录：{zip_path}')

    excludes = DEFAULT_EXCLUDES + list(args.exclude)
    includes = list(args.include)

    print(f'源目录   {ROOT}')
    print(f'暂存目录 {dest}')
    print(f'zip      {zip_path}')
    if args.dry_run:
        print('模式     --dry-run（不写任何文件，不生成 zip）')
    print(f'排除     {len(excludes)} 条默认规则' + (f' + {len(args.exclude)} 条 --exclude' if args.exclude else ''))
    if includes:
        print(f'放行     {len(includes)} 条：' + ', '.join(includes))
    print()

    src = walk_source(excludes, includes)
    if 'index.html' not in src:
        sys.exit('[!] 源目录里没有 index.html，打包没有意义')

    dst = walk_dest(dest)
    added = [r for r in src if r not in dst]
    updated = [r for r in src if r in dst and not same_file(src[r], dst[r])]
    unchanged = [r for r in src if r in dst and r not in updated]
    prunable = sorted(r for r in dst if r not in src)

    total_bytes = sum(os.path.getsize(p) for p in src.values())

    # ---- 明细 ----
    def dump(title, rows, extra=''):
        if args.quiet and rows:
            print(f'{title}：{len(rows)} 个{extra}')
            return
        if not rows:
            print(f'{title}：无')
            return
        print(f'{title}：{len(rows)} 个{extra}')
        for r in rows:
            if r in src and os.path.exists(src[r]):
                print(f'   {r}  ({human(os.path.getsize(src[r]))})')
            else:
                print(f'   {r}')

    dump('新增', added)
    dump('更新', updated)
    dump('删除' + ('（--prune）' if args.prune else '（目标目录多余，未加 --prune 所以保留）'), prunable)
    if not args.quiet and unchanged:
        print(f'未变：{len(unchanged)} 个')
    print()

    # ---- 落盘 ----
    if args.dry_run:
        print(f'[dry-run] 会把 {len(added) + len(updated)} 个文件写进 {dest}'
              + (f'，删掉 {len(prunable)} 个' if args.prune else ''))
        print(f'[dry-run] 包内文件数 {len(src)}，总字节 {total_bytes}（{human(total_bytes)}）')
        report_sizes(src, len(src), total_bytes)
        if not args.no_ref_check:
            local, missing = check_refs(src['index.html'], src)
            print(f'[dry-run] index.html 本地引用 {local} 个，缺失 {len(missing)} 个'
                  + ('' if not missing else '：' + ', '.join(missing[:10])))
        print('\n[dry-run] 没有写入任何文件。')
        return 0

    # 1) 目录 + 复制
    os.makedirs(dest, exist_ok=True)
    for rel in added + updated:
        target = os.path.join(dest, *rel.split('/'))
        os.makedirs(os.path.dirname(target), exist_ok=True)
        shutil.copy2(src[rel], target)

    # 2) 删除（只在 --prune 时）
    removed = 0
    if args.prune:
        for rel in prunable:
            try:
                os.remove(os.path.join(dest, *rel.split('/')))
                removed += 1
            except OSError as exc:
                print(f'[!] 删不掉 {rel}：{exc}')
        # 顺手清空目录（从深到浅）
        for dirpath, dirnames, filenames in os.walk(dest, topdown=False):
            if not dirnames and not filenames and os.path.realpath(dirpath) != os.path.realpath(dest):
                try:
                    os.rmdir(dirpath)
                except OSError:
                    pass

    # 3) 打 zip：以「目标目录的最终状态」为准，这样 --prune 之后不会把幽灵文件打进包
    staged = walk_dest(dest)
    bad = [r for r in staged if is_excluded(r, excludes, includes) and not any(match(r, p) for p in includes)]
    if bad:
        print(f'[!] 目标目录里还有 {len(bad)} 个本该排除的文件（归档时跳过）：')
        for r in bad[:10]:
            print(f'    {r}')

    os.makedirs(os.path.dirname(zip_path) or '.', exist_ok=True)
    tmp_zip = zip_path + '.tmp'
    entries = 0
    written = 0
    if os.path.exists(tmp_zip):
        os.remove(tmp_zip)
    with zipfile.ZipFile(tmp_zip, 'w', allowZip64=True) as zf:
        for rel in sorted(staged):
            if bad and rel in bad:
                continue
            full = staged[rel]
            ext = os.path.splitext(rel)[1].lower()
            compress = zipfile.ZIP_STORED if ext in STORE_EXT else zipfile.ZIP_DEFLATED
            info = zipfile.ZipInfo(rel, date_time=zip_dt(os.path.getmtime(full)))
            info.compress_type = compress
            info.external_attr = 0o644 << 16
            try:
                with open(full, 'rb') as fh:
                    payload = fh.read()
            except OSError as exc:      # 别的 agent 正在改站点时，文件可能瞬间消失
                print(f'[!] 归档时读不到 {rel}，跳过：{exc}')
                continue
            try:
                zf.writestr(info, payload, compress_type=compress, compresslevel=6 if compress else None)
            except TypeError:      # 老 Python 不认 compresslevel 关键字
                zf.writestr(info, payload, compress_type=compress)
            entries += 1
            written += len(payload)
    os.replace(tmp_zip, zip_path)
    zip_bytes = os.path.getsize(zip_path)

    # ---- 汇总 + 自检 ----
    print()
    print('=' * 62)
    print(f'新增 {len(added)} · 更新 {len(updated)} · 未变 {len(unchanged)} · 删除 {removed}'
          f'（可删 {len(prunable)}）')
    print(f'包内文件数 {entries}')
    print(f'总字节     {written}（{human(written)}）')
    print(f'zip 字节   {zip_bytes}（{human(zip_bytes)}）')
    print(f'zip 路径   {zip_path}')

    with zipfile.ZipFile(zip_path) as zf:
        names = zf.namelist()
        root_ok = 'index.html' in names
        nested = [n for n in names if n.count('/') == 0 and n.endswith('/')]
        depth_bad = [n for n in names[:5] if n.count('/') > 0 and n.split('/')[0] == 'huihui']
        print(f'index.html 在根目录：{"是" if root_ok else "否 ⚠"}')
        print(f'包内文件条目 {len(names)} 个（含目录条目 {len(nested)} 个）')
        if depth_bad:
            print(f'[!] 看起来多套了一层目录：{depth_bad[:3]}')
        if not root_ok:
            print('[!] EdgeOne 直接上传要求 index.html 在压缩包最外层，否则首页 404')

    report_sizes(staged, entries, written)

    if not args.no_ref_check:
        local, missing = check_refs(os.path.join(dest, 'index.html'), staged)
        print(f'index.html 本地引用 {local} 个，缺失 {len(missing)} 个'
              + ('' if not missing else '：' + ', '.join(missing[:10])))

    print('=' * 62)
    print('上传：EdgeOne 控制台 → 项目 → 新建部署 → 拖这个 zip（或整个暂存目录）。')
    return 0


def report_sizes(files, count, total):
    """按 EdgeOne 的三条限制打分。"""
    biggest = max(files.items(), key=lambda kv: os.path.getsize(kv[1]))
    big_size = os.path.getsize(biggest[1])
    print(f'最大单文件 {biggest[0]}（{human(big_size)}，上限 {human(MAX_FILE_BYTES)}）'
          f' —— {"超了 ⚠" if big_size > MAX_FILE_BYTES else "OK"}')
    print(f'文件数 {count}（上限 {MAX_FILES}）—— {"超了 ⚠" if count > MAX_FILES else "OK"}')
    print(f'总量 {human(total)}（项目存储上限 {human(MAX_TOTAL_BYTES)}）'
          f' —— {"超了 ⚠" if total > MAX_TOTAL_BYTES else "OK"}')


if __name__ == '__main__':
    try:                                  # Windows 控制台默认 GBK，别让中文路径炸掉
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass
    sys.exit(main())
