#!/usr/bin/env bash
# Daily database backup (run by aiaccounting-backup.timer). Keeps 14 days in /var/backups/aiaccounting.
# Restore one:  mongorestore --uri "$MONGODB_URI" --gzip --archive=/var/backups/aiaccounting/<file> --drop
set -euo pipefail
DIR=/var/backups/aiaccounting
KEEP_DAYS=14
URI=$(grep -E '^MONGODB_URI=' /etc/aiaccounting/aiaccounting.env | cut -d= -f2-)
DB=$(grep -E '^MONGODB_DB=' /etc/aiaccounting/aiaccounting.env | cut -d= -f2- || true)
umask 077
mkdir -p "$DIR"
FILE="$DIR/aiaccounting-$(date +%F-%H%M).archive.gz"
mongodump --uri "$URI" --db "${DB:-aiaccounting}" --gzip --archive="$FILE" --quiet
find "$DIR" -name 'aiaccounting-*.archive.gz' -mtime +"$KEEP_DAYS" -delete
# Ad videos: one mirror copy (videos are large and never change once uploaded)
UPLOADS=$(grep -E '^UPLOAD_DIR=' /etc/aiaccounting/aiaccounting.env | cut -d= -f2- || true)
if [ -n "${UPLOADS:-}" ] && [ -d "$UPLOADS" ]; then
  mkdir -p "$DIR/uploads"
  cp -an "$UPLOADS"/*.mp4 "$UPLOADS"/*.webm "$DIR/uploads/" 2>/dev/null || true
fi
echo "Backup written: $FILE ($(du -h "$FILE" | cut -f1))"
