#!/usr/bin/env bash
# Sets up WatchRoom on an Ubuntu server (made for Oracle Cloud's free Arm server).
# The app files must already be in /opt/watchroom (deploy/push.sh puts them there).
#   First time:  sudo bash /opt/watchroom/deploy/setup.sh <domain>
#   Updates:     sudo bash /opt/watchroom/deploy/setup.sh   (reuses the saved domain)
set -euo pipefail

APP=/opt/watchroom
USR=watchroom
CONF=/etc/watchroom.env
export DEBIAN_FRONTEND=noninteractive

DOMAIN="${1:-}"
[ -z "$DOMAIN" ] && [ -f "$CONF" ] && DOMAIN="$(sed -n 's/^DOMAIN=//p' "$CONF")"
[ -z "$DOMAIN" ] && { echo "usage: setup.sh <domain>"; exit 1; }

if [ ! -f /var/lib/watchroom/.installed ]; then
  echo "== system packages"
  apt-get update -y
  apt-get install -y curl ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https netfilter-persistent iptables-persistent

  echo "== Node 22"
  if ! node -v 2>/dev/null | grep -q '^v22'; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    apt-get install -y nodejs
  fi

  echo "== Caddy (HTTPS)"
  if ! command -v caddy >/dev/null; then
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -y
    apt-get install -y caddy
  fi

  echo "== app user"
  id "$USR" >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/watchroom --shell /usr/sbin/nologin "$USR"

  echo "== Chromium for Web mode"
  (cd /var/lib/watchroom && sudo -u "$USR" -H npx -y playwright@latest install --no-shell chromium) \
    || (cd /var/lib/watchroom && sudo -u "$USR" -H npx -y playwright@latest install chromium)
  (cd /var/lib/watchroom && npx -y playwright@latest install-deps chromium)
  apt-get install -y fonts-noto-color-emoji fonts-noto-cjk || true

  echo "== open ports 80 and 443 (Oracle's Ubuntu image blocks them)"
  for p in 80 443; do
    iptables -C INPUT -p tcp --dport "$p" -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp --dport "$p" -j ACCEPT
  done
  netfilter-persistent save

  mkdir -p /var/lib/watchroom && touch /var/lib/watchroom/.installed
fi

CHROME="$(find /var/lib/watchroom/.cache/ms-playwright -type f -name chrome -path '*chrome-linux*' 2>/dev/null | sort | tail -1)"
[ -z "$CHROME" ] && { echo "Chromium not found"; exit 1; }

# Ubuntu 24.04 blocks the user namespaces Chrome's sandbox needs; allow them for this one binary only.
if [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = 1 ]; then
  cat > /etc/apparmor.d/watchroom-chrome <<EOF
abi <abi/4.0>,
include <tunables/global>
profile watchroom-chrome $CHROME flags=(unconfined) {
  userns,
}
EOF
  apparmor_parser -r /etc/apparmor.d/watchroom-chrome
fi

echo "== app"
cd "$APP"
npm ci --omit=dev --no-audit --no-fund
chown -R "$USR:$USR" "$APP"

cat > "$CONF" <<EOF
DOMAIN=$DOMAIN
PORT=3000
NODE_ENV=production
CHROME_PATH=$CHROME
EOF

cat > /etc/systemd/system/watchroom.service <<EOF
[Unit]
Description=WatchRoom
After=network-online.target
Wants=network-online.target

[Service]
User=$USR
WorkingDirectory=$APP
EnvironmentFile=$CONF
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
	reverse_proxy 127.0.0.1:3000
}
EOF

systemctl daemon-reload
systemctl enable --now watchroom
systemctl restart watchroom
systemctl reload caddy || systemctl restart caddy

sleep 2
curl -fsS http://127.0.0.1:3000/api/health && echo
echo "== live at https://$DOMAIN"
