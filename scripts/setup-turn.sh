#!/usr/bin/env bash
# Run on the API server as root:
#   bash scripts/setup-turn.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="$ROOT/.env"
PUBLIC_IP="${TURN_EXTERNAL_IP:-$(curl -4 -sS --max-time 8 https://api.ipify.org || true)}"
if [[ -z "$PUBLIC_IP" ]]; then
  PUBLIC_IP="$(hostname -I | awk '{print $1}')"
fi

echo "Installing coturn for SARA voice calls…"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y coturn

SECRET="$(openssl rand -hex 16)"
USERNAME="sara"

cat >/etc/turnserver.conf <<EOF
listening-port=3478
fingerprint
lt-cred-mech
user=${USERNAME}:${SECRET}
realm=sara567
server-name=sara567-turn
listening-ip=0.0.0.0
relay-ip=${PUBLIC_IP}
external-ip=${PUBLIC_IP}
min-port=49152
max-port=65535
no-multicast-peers
no-cli
no-tls
no-dtls
EOF

sed -i 's/#TURNSERVER_ENABLED=1/TURNSERVER_ENABLED=1/' /etc/default/coturn || true
systemctl enable coturn
systemctl restart coturn

if command -v ufw >/dev/null 2>&1; then
  ufw allow 3478/udp || true
  ufw allow 3478/tcp || true
  ufw allow 49152:65535/udp || true
fi

touch "$ENV_FILE"
grep -q '^TURN_HOST=' "$ENV_FILE" && sed -i "s/^TURN_HOST=.*/TURN_HOST=${PUBLIC_IP}/" "$ENV_FILE" || echo "TURN_HOST=${PUBLIC_IP}" >>"$ENV_FILE"
grep -q '^TURN_PORT=' "$ENV_FILE" && sed -i "s/^TURN_PORT=.*/TURN_PORT=3478/" "$ENV_FILE" || echo "TURN_PORT=3478" >>"$ENV_FILE"
grep -q '^TURN_USERNAME=' "$ENV_FILE" && sed -i "s/^TURN_USERNAME=.*/TURN_USERNAME=${USERNAME}/" "$ENV_FILE" || echo "TURN_USERNAME=${USERNAME}" >>"$ENV_FILE"
grep -q '^TURN_CREDENTIAL=' "$ENV_FILE" && sed -i "s/^TURN_CREDENTIAL=.*/TURN_CREDENTIAL=${SECRET}/" "$ENV_FILE" || echo "TURN_CREDENTIAL=${SECRET}" >>"$ENV_FILE"
grep -q '^TURN_EXTERNAL_IP=' "$ENV_FILE" && sed -i "s/^TURN_EXTERNAL_IP=.*/TURN_EXTERNAL_IP=${PUBLIC_IP}/" "$ENV_FILE" || echo "TURN_EXTERNAL_IP=${PUBLIC_IP}" >>"$ENV_FILE"
grep -q '^TURN_DISABLED=' "$ENV_FILE" && sed -i "s/^TURN_DISABLED=.*/TURN_DISABLED=true/" "$ENV_FILE" || echo "TURN_DISABLED=true" >>"$ENV_FILE"

echo "coturn is running on ${PUBLIC_IP}:3478"
echo "Restart API: pm2 restart sara-api"
