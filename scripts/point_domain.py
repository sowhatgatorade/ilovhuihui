"""把 ilovhuihui.ccwu.cc 的解析从 EdgeOne Pages 改成指向这台云服务器。

用法（密钥只用 DNSPod 权限就够）：
    python scripts/point_domain.py --secret-id AKIDxxx --secret-key xxx
    python scripts/point_domain.py --secret-id AKIDxxx --secret-key xxx --dry-run

也可以把密钥写进 deploy/tencent.json：
    {"secretId": "AKID...", "secretKey": "..."}
脚本只做三件事：查现在的记录、改成 A 101.35.232.11、回读确认。
证书不在这里签 —— 服务器上 acme.sh 用同一把密钥走 DNS-01 自动签，见 docs/deploy.md。
"""

import argparse
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.request
from datetime import datetime, timezone

HOST = 'dnspod.tencentcloudapi.com'
SERVICE = 'dnspod'
VERSION = '2021-03-23'
REGION = ''  # dnspod 是全局服务，不带地域
DOMAIN = 'ccwu.cc'
SUB_DOMAIN = 'ilovhuihui'
TARGET_IP = '101.35.232.11'
TTL = 600
LINE = '默认'


def tc3_request(secret_id: str, secret_key: str, action: str, payload: dict) -> dict:
    body = json.dumps(payload, ensure_ascii=False, separators=(',', ':'))
    timestamp = int(time.time())
    date = datetime.fromtimestamp(timestamp, timezone.utc).strftime('%Y-%m-%d')
    content_type = 'application/json; charset=utf-8'

    canonical_headers = f'content-type:{content_type}\nhost:{HOST}\n'
    signed_headers = 'content-type;host'
    hashed_payload = hashlib.sha256(body.encode()).hexdigest()
    canonical_request = '\n'.join(['POST', '/', '', canonical_headers, signed_headers, hashed_payload])

    credential_scope = f'{date}/{SERVICE}/tc3_request'
    string_to_sign = '\n'.join([
        'TC3-HMAC-SHA256',
        str(timestamp),
        credential_scope,
        hashlib.sha256(canonical_request.encode()).hexdigest(),
    ])

    def sign(key: bytes, msg: str) -> bytes:
        return hmac.new(key, msg.encode(), hashlib.sha256).digest()

    secret_date = sign(('TC3' + secret_key).encode(), date)
    secret_service = sign(secret_date, SERVICE)
    secret_signing = sign(secret_service, 'tc3_request')
    signature = hmac.new(secret_signing, string_to_sign.encode(), hashlib.sha256).hexdigest()

    authorization = (f'TC3-HMAC-SHA256 Credential={secret_id}/{credential_scope}, '
                     f'SignedHeaders={signed_headers}, Signature={signature}')
    request = urllib.request.Request(
        f'https://{HOST}',
        data=body.encode(),
        method='POST',
        headers={
            'Authorization': authorization,
            'Content-Type': content_type,
            'Host': HOST,
            'X-TC-Action': action,
            'X-TC-Version': VERSION,
            'X-TC-Timestamp': str(timestamp),
            'X-TC-Region': REGION,
        },
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        data = json.loads(response.read().decode())
    result = data.get('Response', {})
    if 'Error' in result:
        raise RuntimeError(f"{action} 失败：{result['Error'].get('Code')} {result['Error'].get('Message')}")
    return result


def find_records(secret_id: str, secret_key: str) -> list:
    result = tc3_request(secret_id, secret_key, 'DescribeRecordList', {
        'Domain': DOMAIN,
        'Subdomain': SUB_DOMAIN,
    })
    records = result.get('RecordList') or []
    return [r for r in records if r.get('Name') == SUB_DOMAIN]


def upsert(secret_id: str, secret_key: str, dry_run: bool) -> None:
    records = find_records(secret_id, secret_key)
    if not records:
        print(f'没有找到 {SUB_DOMAIN}.{DOMAIN} 的解析记录，将新建 A {TARGET_IP}')
        if dry_run:
            return
        tc3_request(secret_id, secret_key, 'CreateRecord', {
            'Domain': DOMAIN,
            'SubDomain': SUB_DOMAIN,
            'RecordType': 'A',
            'RecordLine': LINE,
            'Value': TARGET_IP,
            'TTL': TTL,
        })
        print('已新建记录')
    else:
        for record in records:
            print(f"现有记录：{record['RecordType']} {record['Value']} TTL={record['TTL']} 线路={record['Line']} id={record['RecordId']}")
        for record in records:
            if record['RecordType'] == 'A' and record['Value'] == TARGET_IP:
                print('已经指向这台服务器了，不用改')
                continue
            print(f"改成 A {TARGET_IP}（覆盖原来的 {record['RecordType']} {record['Value']}）")
            if dry_run:
                continue
            tc3_request(secret_id, secret_key, 'ModifyRecord', {
                'Domain': DOMAIN,
                'RecordId': record['RecordId'],
                'SubDomain': SUB_DOMAIN,
                'RecordType': 'A',
                'RecordLine': LINE,
                'Value': TARGET_IP,
                'TTL': TTL,
            })
            print(f"记录 {record['RecordId']} 已更新")

    if dry_run:
        return

    print('等解析生效（最多 60 秒）…')
    for _ in range(12):
        time.sleep(5)
        current = find_records(secret_id, secret_key)
        if any(r['RecordType'] == 'A' and r['Value'] == TARGET_IP for r in current):
            print('DNSPod 侧已生效：', [(r['RecordType'], r['Value'], r['TTL']) for r in current])
            return
    print('DNSPod 侧还没读到新值，稍等再查')


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--secret-id', default=os.environ.get('TENCENT_SECRET_ID'))
    parser.add_argument('--secret-key', default=os.environ.get('TENCENT_SECRET_KEY'))
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()

    secret_id, secret_key = args.secret_id, args.secret_key
    if not secret_id or not secret_key:
        path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'deploy', 'tencent.json')
        if os.path.exists(path):
            data = json.load(open(path, encoding='utf-8'))
            secret_id = secret_id or data.get('secretId')
            secret_key = secret_key or data.get('secretKey')
    if not secret_id or not secret_key:
        print('缺少密钥：加 --secret-id/--secret-key，或写 deploy/tencent.json，或设环境变量')
        return 2

    upsert(secret_id, secret_key, args.dry_run)
    return 0


if __name__ == '__main__':
    sys.exit(main())
