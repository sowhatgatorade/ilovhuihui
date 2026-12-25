"""腾讯云 API 的最小客户端：TC3-HMAC-SHA256 签名 + 一次请求。

只用标准库，服务器上不用装任何东西。密钥来源优先级：
    1. 函数入参
    2. 环境变量 TENCENT_SECRET_ID / TENCENT_SECRET_KEY
    3. 仓库根目录 deploy/tencent.json（已 gitignore）里的 {"secretId": ..., "secretKey": ...}

用法：
    from tencent_api import call
    call('dnspod', 'DescribeDomainList', '2021-03-23', {})
"""

import hashlib
import hmac
import json
import os
import sys
from datetime import datetime, timezone
from time import time

import urllib.request


class TencentError(RuntimeError):
    def __init__(self, action, code, message, request_id=''):
        super().__init__(f'{action} 失败：{code} {message}' + (f'（RequestId {request_id}）' if request_id else ''))
        self.code = code
        self.message = message


def load_credentials(secret_id=None, secret_key=None):
    secret_id = secret_id or os.environ.get('TENCENT_SECRET_ID')
    secret_key = secret_key or os.environ.get('TENCENT_SECRET_KEY')
    if secret_id and secret_key:
        return secret_id, secret_key
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    path = os.path.join(root, 'deploy', 'tencent.json')
    if os.path.exists(path):
        # Windows 记事本/PowerShell 存出来的 JSON 常带 BOM，用 utf-8-sig 读
        with open(path, encoding='utf-8-sig') as handle:
            data = json.load(handle)
        secret_id = secret_id or data.get('secretId')
        secret_key = secret_key or data.get('secretKey')
    if not secret_id or not secret_key:
        raise SystemExit('缺少腾讯云密钥：放 deploy/tencent.json（{"secretId": "...", "secretKey": "..."}）'
                         '或设环境变量 TENCENT_SECRET_ID / TENCENT_SECRET_KEY')
    return secret_id, secret_key


def _sign(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode(), hashlib.sha256).digest()


def call(service: str, action: str, version: str, payload: dict, *, region: str = '',
         secret_id: str = None, secret_key: str = None, timeout: int = 20) -> dict:
    secret_id, secret_key = load_credentials(secret_id, secret_key)
    host = f'{service}.tencentcloudapi.com'
    body = json.dumps(payload, ensure_ascii=False, separators=(',', ':'))
    timestamp = int(time())
    date = datetime.fromtimestamp(timestamp, timezone.utc).strftime('%Y-%m-%d')
    content_type = 'application/json; charset=utf-8'

    canonical_request = '\n'.join([
        'POST',
        '/',
        '',
        f'content-type:{content_type}\nhost:{host}\n',
        'content-type;host',
        hashlib.sha256(body.encode()).hexdigest(),
    ])
    scope = f'{date}/{service}/tc3_request'
    string_to_sign = '\n'.join([
        'TC3-HMAC-SHA256',
        str(timestamp),
        scope,
        hashlib.sha256(canonical_request.encode()).hexdigest(),
    ])
    signing = _sign(_sign(_sign(('TC3' + secret_key).encode(), date), service), 'tc3_request')
    signature = hmac.new(signing, string_to_sign.encode(), hashlib.sha256).hexdigest()

    request = urllib.request.Request(
        f'https://{host}',
        data=body.encode(),
        method='POST',
        headers={
            'Authorization': (f'TC3-HMAC-SHA256 Credential={secret_id}/{scope}, '
                              f'SignedHeaders=content-type;host, Signature={signature}'),
            'Content-Type': content_type,
            'Host': host,
            'X-TC-Action': action,
            'X-TC-Version': version,
            'X-TC-Timestamp': str(timestamp),
            'X-TC-Region': region,
        },
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        data = json.loads(response.read().decode())
    result = data.get('Response', {})
    if 'Error' in result:
        error = result['Error']
        raise TencentError(action, error.get('Code'), error.get('Message'), result.get('RequestId', ''))
    return result


if __name__ == '__main__':
    # 直接运行＝做一次连通性自检
    try:
        identity = call('sts', 'GetCallerIdentity', '2018-08-13', {})
        print('密钥可用：账号', identity.get('AccountId'), '身份类型', identity.get('Type'))
    except TencentError as error:
        print(error)
        sys.exit(1)
