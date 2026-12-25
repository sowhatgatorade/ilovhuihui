"""看一眼备案好了没：域名现在是被拦（webblock）还是真的能打开。

    python scripts/check_domain.py
    python scripts/check_domain.py --domain ilovhuihui.cn

判断依据：
  · HTTP 80 返回 302 到 dnspod.qcloud.com/static/webblock.html → 还在拦（未备案/未接入）
  · HTTPS 443 握手就被 reset → 同上
  · 200 且带本站 <title> → 通了，可以跑 deploy/enable-https.sh
"""

import argparse
import socket
import ssl
import sys
import urllib.error
import urllib.request


def http_state(domain: str) -> tuple:
    url = f'http://{domain}/'
    request = urllib.request.Request(url, headers={'User-Agent': 'huihui-check/1.0'})

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            raise urllib.error.HTTPError(req.full_url, code, msg, headers, fp)

    opener = urllib.request.build_opener(NoRedirect)
    try:
        with opener.open(request, timeout=8) as response:
            body = response.read(400).decode('utf-8', 'ignore')
            return response.status, response.headers.get('Location', ''), body
    except urllib.error.HTTPError as error:
        location = error.headers.get('Location', '') if error.headers else ''
        try:
            body = error.read(400).decode('utf-8', 'ignore')
        except Exception:
            body = ''
        return error.code, location, body
    except Exception as error:  # noqa: BLE001
        return 0, '', f'{type(error).__name__}: {error}'


def https_state(domain: str) -> str:
    """能握上手就说明 SNI 没被拦；证书是否正确另说（这里故意不校验）。"""
    context = ssl._create_unverified_context()  # noqa: SLF001
    try:
        with socket.create_connection((domain, 443), timeout=8) as raw:
            with context.wrap_socket(raw, server_hostname=domain) as tls:
                cipher = tls.cipher()[0] if tls.cipher() else '?'
                return f'握手成功（{tls.version()} / {cipher}）'
    except Exception as error:  # noqa: BLE001
        return f'握手失败：{type(error).__name__}: {error}'


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--domain', default='ilovhuihui.cn')
    args = parser.parse_args()
    domain = args.domain

    try:
        ip = socket.gethostbyname(domain)
    except OSError as error:
        print(f'解析失败：{error}')
        return 2
    print(f'{domain} -> {ip}')

    code, location, body = http_state(domain)
    blocked = 'webblock' in location or 'dnspod.qcloud.com' in location
    print(f'HTTP 80 : {code}  {location or "(无跳转)"}')
    if blocked:
        print('          → 还在腾讯云拦截页，说明备案/接入没完成')
    elif code == 200 and '<title>' in body:
        title = body.split('<title>')[1].split('</title>')[0] if '<title>' in body else ''
        print(f'          → 通了，页面标题：{title}')
    elif code == 0:
        print(f'          → 连不上：{body}')

    print(f'HTTPS 443: {https_state(domain)}')

    print()
    if blocked:
        print('结论：还没通，继续等备案。站点用 http://101.35.232.11 仍可访问。')
        return 1
    print('结论：看起来通了，可以跑 deploy/enable-https.sh 切 HTTPS。')
    return 0


if __name__ == '__main__':
    sys.exit(main())
