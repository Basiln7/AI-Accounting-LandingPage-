#!/usr/bin/env bash
# Manage admins on the LIVE database (same commands as npm run admin). Run on the server, e.g.:
#   sudo /srv/aiaccounting/deploy/admin.sh add you@example.com
#   sudo /srv/aiaccounting/deploy/admin.sh 2fa you@example.com
#   sudo /srv/aiaccounting/deploy/admin.sh list | unlock | signout-all
set -euo pipefail
cd /srv/aiaccounting
exec sudo -u aiaccounting node --env-file=/etc/aiaccounting/aiaccounting.env scripts/admin.mjs "$@"
