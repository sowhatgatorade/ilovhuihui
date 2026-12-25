"""腾讯云接入自检：密钥能不能用、域名在不在、解析现在指哪儿、证书权限有没有。

    python scripts/tc_status.py            # 读 deploy/tencent.json 或环境变量
    python scripts/tc_status.py --secret-id AKID... --secret-key ...

不给任何参数时先跑这个，确认拿到的东西够用，再去 point_domain.py 改解析。
"""

import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from tencent_api import TencentError, call, load_credentials  # noqa: E402

DOMAIN = 'ccwu.cc'
SUB_DOMAIN = 'ilovhuihui'


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--secret-id')
    parser.add_argument('--secret-key')
    args = parser.parse_args()
    secret_id, secret_key = load_credentials(args.secret_id, args.secret_key)

    ok = True

    def line(passed, text):
        nonlocal ok
        ok = ok and passed
        print(('PASS  ' if passed else 'FAIL  ') + text)

    try:
        identity = call('sts', 'GetCallerIdentity', '2018-08-13', {}, region='ap-guangzhou',
                        secret_id=secret_id, secret_key=secret_key)
        line(True, f"密钥可用，主账号 {identity.get('AccountId')}，身份 {identity.get('Type')}")
    except TencentError as error:
        line(False, str(error))
        return 1

    # 域名解析
    try:
        domains = call('dnspod', 'DescribeDomainList', '2021-03-23', {'Limit': 100},
                       secret_id=secret_id, secret_key=secret_key)
        names = [d.get('Name') for d in domains.get('DomainList', [])]
        line(DOMAIN in names, f'DNSPod 里有 {DOMAIN}（账号下共 {len(names)} 个域名：{", ".join(names[:6])}）')
    except TencentError as error:
        line(False, f'DNSPod 权限不足：{error}')

    # 现在这条记录指哪儿
    try:
        records = call('dnspod', 'DescribeRecordList', '2021-03-23',
                       {'Domain': DOMAIN, 'Subdomain': SUB_DOMAIN},
                       secret_id=secret_id, secret_key=secret_key)
        rows = [r for r in records.get('RecordList', []) if r.get('Name') == SUB_DOMAIN]
        if not rows:
            line(False, f'没有 {SUB_DOMAIN}.{DOMAIN} 的记录')
        else:
            for row in rows:
                print(f"      当前解析：{row['RecordType']} {row['Value']} TTL={row['TTL']} 线路={row.get('Line')} id={row['RecordId']}")
            line(any(r['RecordType'] == 'A' and r['Value'] == '101.35.232.11' for r in rows),
                 '这条记录已经指向 101.35.232.11')
    except TencentError as error:
        line(False, f'查解析失败：{error}')

    # 证书权限（可选，签证书走 acme.sh 其实不需要它）
    try:
        certs = call('ssl', 'DescribeCertificates', '2019-01-22', {'Limit': 10},
                     secret_id=secret_id, secret_key=secret_key)
        line(True, f'SSL 权限也通，账号下 {certs.get("TotalCount", 0)} 张证书')
    except TencentError as error:
        print(f"      证书权限没给（可选）：{error.code}")

    print('\n结论：' + ('可以开始改解析、签证书了' if ok else '还缺上面的东西，先补齐'))
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
