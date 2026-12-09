#!/usr/bin/env bash
# Sends the committed app to the server and restarts it.
#   bash deploy/push.sh <server-ip> [domain]     (domain only needed the first time)
set -euo pipefail
IP="${1:?usage: push.sh <server-ip> [domain]}"
DOMAIN="${2:-}"
KEY="$HOME/.ssh/watchroom_oracle"
cd "$(dirname "$0")/.."
git archive --format=tar HEAD | ssh -i "$KEY" -o StrictHostKeyChecking=accept-new "ubuntu@$IP" \
  "sudo mkdir -p /opt/watchroom && sudo tar -x -C /opt/watchroom && sudo bash /opt/watchroom/deploy/setup.sh $DOMAIN"
