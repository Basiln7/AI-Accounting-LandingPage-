#!/usr/bin/env bash
# Update the live site to the latest code on GitHub (main). Run on the server:
#   sudo /srv/aiaccounting/deploy/deploy.sh
set -euo pipefail
APP=/srv/aiaccounting
cd "$APP"
echo "→ Fetching latest code"
sudo -u aiaccounting git fetch --quiet origin main
sudo -u aiaccounting git reset --quiet --hard origin/main
echo "→ Installing dependencies"
sudo -u aiaccounting npm ci --omit=dev --no-audit --no-fund --silent
echo "→ Restarting"
systemctl restart aiaccounting
for i in $(seq 1 20); do
  if curl -fsS http://127.0.0.1:3000/healthz >/dev/null 2>&1; then
    echo "✓ Live: $(sudo -u aiaccounting git log --oneline -1)"
    exit 0
  fi
  sleep 1
done
echo "✗ The app did not come back. Last log lines:"; journalctl -u aiaccounting -n 30 --no-pager; exit 1
