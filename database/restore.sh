#!/usr/bin/env bash
set -euo pipefail

if [[ "${SYNTHIA_DB_RESTORE_CONFIRM:-}" != "YES" ]]; then
  echo "Set SYNTHIA_DB_RESTORE_CONFIRM=YES to restore the encrypted Synthia database dump." >&2
  exit 2
fi
if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "DATABASE_URL is required." >&2
  exit 2
fi
if [[ -z "${SYNTHIA_DB_BACKUP_PASSPHRASE_FILE:-}" || ! -r "$SYNTHIA_DB_BACKUP_PASSPHRASE_FILE" ]]; then
  echo "SYNTHIA_DB_BACKUP_PASSPHRASE_FILE must point to a readable local file." >&2
  exit 2
fi

ROOT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
BACKUP_FILE=${SYNTHIA_DB_BACKUP_FILE:-"$ROOT_DIR/database/synthia-real-ui-20261221.pgdump.gpg"}
if [[ ! -r "$BACKUP_FILE" ]]; then
  echo "Encrypted database dump not found: $BACKUP_FILE" >&2
  exit 2
fi

TEMP_DUMP=$(mktemp "${TMPDIR:-/tmp}/synthia-db-restore.XXXXXX.pgdump")
trap 'rm -f "$TEMP_DUMP"' EXIT

gpg --batch --yes --pinentry-mode loopback \
  --passphrase-file "$SYNTHIA_DB_BACKUP_PASSPHRASE_FILE" \
  --decrypt "$BACKUP_FILE" > "$TEMP_DUMP"
pg_restore --clean --if-exists --no-owner --no-privileges \
  --dbname "$DATABASE_URL" "$TEMP_DUMP"
echo "Synthia database restore completed."
