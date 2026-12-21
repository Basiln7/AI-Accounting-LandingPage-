#!/usr/bin/env bash
# Resets the MongoDB admin password of a Docker MongoDB to the one in its MONGO_INITDB_ROOT_PASSWORD setting.
# It also creates the website's own database user (aiaccounting_app, which can only use the "aiaccounting"
# database) and writes its MONGODB_URI into the website's .env.
#
# Why: MongoDB's Docker image applies MONGO_INITDB_ROOT_USERNAME/PASSWORD only the first time the data folder
# is created. Changing them later doesn't change the real password, so logins fail with "Authentication failed".
#
# What it does: back up the data folder, stop MongoDB (about one minute), start a temporary copy with login
# checks off and no network port, reset the password, create the app user, then start the original again.
# All data is kept. Anything else that uses this MongoDB is offline for that minute.
#
# Usage (as root, in the website folder):   bash deploy/reset-mongo-docker-password.sh
set -euo pipefail

ENV_FILE="${ENV_FILE:-$PWD/.env}"
APP_USER="aiaccounting_app"
APP_DB="aiaccounting"
TMP_NAME="mongo-password-reset"

C=$(docker ps -q --filter publish=27017 | head -1)
[ -n "$C" ] || { echo "No running container publishes port 27017."; exit 1; }
NAME=$(docker inspect "$C" --format '{{.Name}}' | sed 's#^/##')
IMG=$(docker inspect "$C" --format '{{.Config.Image}}')
ENVS=$(docker inspect "$C" --format '{{range .Config.Env}}{{println .}}{{end}}')
ROOT_USER=$(printf '%s\n' "$ENVS" | sed -n 's/^MONGO_INITDB_ROOT_USERNAME=//p')
ROOT_PW=$(printf '%s\n' "$ENVS" | sed -n 's/^MONGO_INITDB_ROOT_PASSWORD=//p')
DATA=$(docker inspect "$C" --format '{{range .Mounts}}{{if eq .Destination "/data/db"}}{{if .Name}}{{.Name}}{{else}}{{.Source}}{{end}}{{end}}{{end}}')

echo "Container : $NAME ($IMG)"
echo "Admin user: ${ROOT_USER:-<none>}"
echo "Data      : ${DATA:-<inside the container>}"
[ -n "$ROOT_USER" ] && [ -n "$ROOT_PW" ] || { echo "The container has no MONGO_INITDB_ROOT_USERNAME/PASSWORD. Stopping; nothing changed."; exit 1; }
[ -n "$DATA" ] || { echo "The data is stored inside the container, not in a volume: a reset this way is not safe. Stopping; nothing changed."; exit 1; }
[ -f "$ENV_FILE" ] || { echo "No $ENV_FILE. Run this from the website folder. Stopping; nothing changed."; exit 1; }
if docker ps -a --format '{{.Names}}' | grep -qx "$TMP_NAME"; then docker rm -f "$TMP_NAME" >/dev/null; fi

read -r -p "MongoDB will be offline for about a minute. Continue? [y/N] " ok
[ "$ok" = "y" ] || [ "$ok" = "Y" ] || { echo "Cancelled; nothing changed."; exit 0; }

# Whatever happens below, the original MongoDB is started again
cleanup() {
  docker rm -f "$TMP_NAME" >/dev/null 2>&1 || true
  docker start "$NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "1/6 Stopping $NAME…"
docker stop "$NAME" >/dev/null

BACKUP="/root/mongo-data-backup-$(date +%Y%m%d-%H%M%S).tgz"
echo "2/6 Backing up the data folder to $BACKUP…"
docker run --rm -v "$DATA":/source:ro -v /root:/backup "$IMG" tar czf "/backup/$(basename "$BACKUP")" -C /source .

echo "3/6 Starting a temporary MongoDB with login checks off (no network port)…"
docker run -d --name "$TMP_NAME" -v "$DATA":/data/db "$IMG" mongod --noauth --bind_ip 127.0.0.1 >/dev/null
for i in $(seq 1 30); do
  docker exec "$TMP_NAME" mongosh --quiet --eval 'db.runCommand({ping:1}).ok' >/dev/null 2>&1 && break
  sleep 1
  [ "$i" = 30 ] && { echo "The temporary MongoDB did not start. Logs:"; docker logs --tail 30 "$TMP_NAME"; exit 1; }
done

APP_PW=$(openssl rand -hex 24)
echo "4/6 Resetting the password of $ROOT_USER and creating $APP_USER…"
docker exec -e ROOT_USER="$ROOT_USER" -e ROOT_PW="$ROOT_PW" -e APP_USER="$APP_USER" -e APP_PW="$APP_PW" -e APP_DB="$APP_DB" "$TMP_NAME" mongosh --quiet --eval '
  const admin = db.getSiblingDB("admin");
  const users = admin.getUsers().users.map(u => u.user);
  print("   admin users found: " + users.join(", "));
  if (users.includes(process.env.ROOT_USER)) admin.changeUserPassword(process.env.ROOT_USER, process.env.ROOT_PW);
  else admin.createUser({ user: process.env.ROOT_USER, pwd: process.env.ROOT_PW, roles: [ { role: "root", db: "admin" } ] });
  const app = db.getSiblingDB(process.env.APP_DB);
  if (app.getUser(process.env.APP_USER)) app.changeUserPassword(process.env.APP_USER, process.env.APP_PW);
  else app.createUser({ user: process.env.APP_USER, pwd: process.env.APP_PW, roles: [ { role: "readWrite", db: process.env.APP_DB } ] });
  print("   done");
'

echo "5/6 Starting $NAME again…"
docker rm -f "$TMP_NAME" >/dev/null
docker start "$NAME" >/dev/null
trap - EXIT
for i in $(seq 1 30); do
  docker exec "$NAME" mongosh --quiet -u "$ROOT_USER" -p "$ROOT_PW" --authenticationDatabase admin --eval 'db.runCommand({ping:1}).ok' >/dev/null 2>&1 && break
  sleep 1
  [ "$i" = 30 ] && { echo "MongoDB is back, but the admin login still fails. Check: docker logs $NAME"; exit 1; }
done
echo "   admin login works again"

echo "6/6 Writing MONGODB_URI for $APP_USER into $ENV_FILE…"
cp "$ENV_FILE" "$ENV_FILE.bak"
grep -v '^MONGODB_URI=' "$ENV_FILE.bak" > "$ENV_FILE" || true
echo "MONGODB_URI=mongodb://$APP_USER:$APP_PW@127.0.0.1:27017/$APP_DB?authSource=$APP_DB" >> "$ENV_FILE"
chmod 600 "$ENV_FILE" "$ENV_FILE.bak"

echo
echo "Done. The website now uses its own database user ($APP_USER)."
echo "Backup of the data: $BACKUP   (delete it once everything works)"
echo "Previous .env saved as $ENV_FILE.bak"
echo "Next: npm start"
