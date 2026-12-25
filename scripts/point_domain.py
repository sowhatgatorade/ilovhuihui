"""把 ilovhuihui.ccwu.cc 的解析从 EdgeOne Pages 改成指向这台云服务器。

    python scripts/tc_status.py                       # 先自检：密钥/域名/现有解析
    python scripts/point_domain.py --dry-run          # 只看会改成什么
    python scripts/point_domain.py                    # 真改

密钥读 deploy/tencent.json 或环境变量 TENCENT_SECRET_ID / TENCENT_SECRET_KEY，
权限只给 QcloudDNSPodFullAccess 就够。证书不在这里签 —— 服务器上 acme.sh 用同一把密钥
走 DNS-01 自动签，见 docs/deploy.md 第 6.8 节。
"""

import argparse
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from tencent_api import TencentError, call, load_credentials  # noqa: E402

DOMAIN = 'ccwu.cc'
SUB_DOMAIN = 'ilovhuihui'
TARGET_IP = '101.35.232.11'
TTL = 600
LINE = '默认'


def records(secret_id, secret_key):
    result = call('dnspod', 'DescribeRecordList', '2021-03-23',
                  {'Domain': DOMAIN, 'Subdomain': SUB_DOMAIN},
                  secret_id=secret_id, secret_key=secret_key)
    return [r for r in result.get('RecordList', []) if r.get('Name') == SUB_DOMAIN]


def upsert(secret_id, secret_key, dry_run):
    rows = records(secret_id, secret_key)
    if not rows:
        print(f'没有 {SUB_DOMAIN}.{DOMAIN} 的记录，将新建 A {TARGET_IP}')
        if dry_run:
            return
        call('dnspod', 'CreateRecord', '2021-03-23', {
            'Domain': DOMAIN, 'SubDomain': SUB_DOMAIN, 'RecordType': 'A',
            'RecordLine': LINE, 'Value': TARGET_IP, 'TTL': TTL,
        }, secret_id=secret_id, secret_key=secret_key)
        print('已新建')
    else:
        for row in rows:
            print(f"现有：{row['RecordType']} {row['Value']} TTL={row['TTL']} 线路={row.get('Line')} id={row['RecordId']}")
            if row['RecordType'] == 'A' and row['Value'] == TARGET_IP:
                print('  已经指向这台服务器，跳过')
                continue
            print(f"  改成 A {TARGET_IP}（覆盖原 {row['RecordType']} {row['Value']}）")
            if dry_run:
                continue
            call('dnspod', 'ModifyRecord', '2021-03-23', {
                'Domain': DOMAIN, 'RecordId': row['RecordId'], 'SubDomain': SUB_DOMAIN,
                'RecordType': 'A', 'RecordLine': LINE, 'Value': TARGET_IP, 'TTL': TTL,
            }, secret_id=secret_id, secret_key=secret_key)
            print(f"  记录 {row['RecordId']} 已更新")

    if dry_run:
        print('（dry-run，没有真的改）')
        return

    print('等解析生效（最多 60 秒）…')
    for _ in range(12):
        time.sleep(5)
        rows = records(secret_id, secret_key)
        if any(r['RecordType'] == 'A' and r['Value'] == TARGET_IP for r in rows):
            print('DNSPod 侧已生效：', [(r['RecordType'], r['Value'], r['TTL']) for r in rows])
            return
    print('DNSPod 侧还没读到新值，稍后手动再查一次')


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--secret-id')
    parser.add_argument('--secret-key')
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    secret_id, secret_key = load_credentials(args.secret_id, args.secret_key)
    try:
        upsert(secret_id, secret_key, args.dry_run)
    except TencentError as error:
        print(error)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
