#!/bin/bash
# 备案通过后，一条命令把 https 切上去（带回滚）
#
#   bash /root/enable-https.sh          # 切
#   bash /root/enable-https.sh --revert # 退回纯 http
#
# 它会：备份 unit → 写入 TLS_CERT/TLS_KEY → 重启 → 自检 80 跳 https、443 能出页面
# 自检不过就自动回滚，不会把站点切成一个打不开的状态。

set -u
UNIT=/etc/systemd/system/huihui.service
BACKUP=/etc/systemd/system/huihui.service.bak-https
CERT=/etc/huihui/tls.cer
KEY=/etc/huihui/tls.key
DOMAIN=ilovhuihui.cn

revert() {
  if [ -f "$BACKUP" ]; then
    cp -f "$BACKUP" "$UNIT"
    systemctl daemon-reload
    systemctl restart huihui
    echo "已回滚到纯 HTTP"
  else
    sed -i '/^Environment=TLS_/d' "$UNIT"
    systemctl daemon-reload
    systemctl restart huihui
    echo "已删掉 TLS 环境变量并重启"
  fi
}

if [ "${1:-}" = "--revert" ]; then
  revert
  exit 0
fi

[ -r "$CERT" ] || { echo "证书不存在：$CERT（先跑 acme.sh --install-cert）"; exit 1; }
[ -r "$KEY" ] || { echo "私钥不存在：$KEY"; exit 1; }
[ -f "$BACKUP" ] || cp -f "$UNIT" "$BACKUP"

# 幂等：先删旧的 TLS 行再加
sed -i '/^Environment=TLS_/d' "$UNIT"
grep -q '^\[Service\]' "$UNIT" || { echo "unit 里没有 [Service]，不敢改"; exit 1; }
sed -i "/^\[Service\]/a Environment=TLS_CERT=$CERT\nEnvironment=TLS_KEY=$KEY" "$UNIT"

systemctl daemon-reload
systemctl restart huihui
sleep 2

if ! systemctl is-active --quiet huihui; then
  echo "服务没起来，回滚"
  journalctl -u huihui -n 15 --no-pager
  revert
  exit 1
fi

echo "=== 本地自检：80 应该 301 到 https ==="
CODE80=$(curl -s -o /dev/null -w '%{http_code}' --resolve "$DOMAIN:80:127.0.0.1" "http://$DOMAIN/")
LOC80=$(curl -s -D - -o /dev/null --resolve "$DOMAIN:80:127.0.0.1" "http://$DOMAIN/" | grep -i '^location:' | tr -d '\r')
echo "80  -> $CODE80   $LOC80"

echo "=== 本地自检：443 应该 200 且带 gzip ==="
CODE443=$(curl -sk -o /dev/null -w '%{http_code}' --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/")
SIZE443=$(curl -sk -o /dev/null -w '%{size_download}' -H 'Accept-Encoding: gzip' --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/")
echo "443 -> $CODE443   gzip 后 ${SIZE443}B"

echo "=== 证书是不是 Let's Encrypt 签的 ==="
echo | openssl s_client -connect "127.0.0.1:443" -servername "$DOMAIN" 2>/dev/null \
  | openssl x509 -noout -subject -issuer -dates | sed 's/^/  /'

if [ "$CODE80" != "301" ] || [ "$CODE443" != "200" ]; then
  echo "自检没过（80=$CODE80 443=$CODE443），回滚"
  revert
  exit 1
fi

echo
echo "切好了：https://$DOMAIN/  （HTTP 自动跳 HTTPS）"
echo "外网如果还打不开，那是备案/解析还没生效，不是服务的问题；用 IP 访问仍然可用：http://101.35.232.11"
