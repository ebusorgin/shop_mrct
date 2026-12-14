#!/usr/bin/env bash
# MIX markt CRM: плановый бэкап боевого сервера (Linux VPS).
# Делает custom-дамп БД (pg_dump -Fc) и архив загрузок накладных (tar.gz)
# в /opt/mixmarkt-crm/backups, удаляет свои файлы старше RETENTION_DAYS.
#
# Запуск:      sudo -u mixmarkt /opt/mixmarkt-crm/bin/backup-crm.sh
# По таймеру:  systemctl start mixmarkt-backup.service (см. deploy/systemd/)
# Настройки:   APP_DIR, BACKUP_DIR, RETENTION_DAYS, LOCK_FILE, PG_DUMP (переменные окружения)
# Пароль БД берётся из /opt/mixmarkt-crm/server/.env и в лог не попадает.
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/mixmarkt-crm}"
ENV_FILE="${ENV_FILE:-$APP_DIR/server/.env}"
BACKUP_DIR="${BACKUP_DIR:-$APP_DIR/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
UPLOADS_DIR="${UPLOADS_DIR:-$APP_DIR/server/uploads/waybills}"
LOCK_FILE="${LOCK_FILE:-$BACKUP_DIR/.backup.lock}"
LOG_FILE="$BACKUP_DIR/backup.log"

log() {
  local level="${2:-INFO}"
  printf '%s [%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$level" "$1" | tee -a "$LOG_FILE"
}

mkdir -p "$BACKUP_DIR"

# Одновременно только один бэкап: таймер и ручной запуск не должны пересекаться.
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  log "Бэкап уже выполняется (lock: $LOCK_FILE) — выход" WARN
  exit 0
fi

ERR_FILE="$(mktemp)"
trap 'rm -f "$ERR_FILE"' EXIT

# --- параметры БД из server/.env (values не логируем) -------------------
if [[ -f "$ENV_FILE" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*# ]] && continue
    [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?(PG[A-Z_]+)=(.*)$ ]] || continue
    key="${BASH_REMATCH[2]}"
    val="${BASH_REMATCH[3]}"
    case "$val" in
      \"*\") val="${val#\"}"; val="${val%\"}" ;;
      \'*\') val="${val#\'}"; val="${val%\'}" ;;
    esac
    export "$key=$val"
  done < "$ENV_FILE"
  log "Параметры БД загружены из $ENV_FILE"
else
  log "Файл $ENV_FILE не найден — используются переменные окружения" WARN
fi

missing=()
for var in PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE; do
  [[ -n "${!var:-}" ]] || missing+=("$var")
done
if (( ${#missing[@]} > 0 )); then
  log "Не заданы параметры БД: ${missing[*]}" ERROR
  exit 1
fi
export PGPASSWORD

# --- pg_dump: PATH, затем стандартные каталоги пакетов Debian/RHEL -------
PG_DUMP="${PG_DUMP:-$(command -v pg_dump || true)}"
if [[ -z "$PG_DUMP" ]]; then
  for candidate in /usr/lib/postgresql/*/bin/pg_dump /usr/pgsql-*/bin/pg_dump; do
    if [[ -x "$candidate" ]]; then
      PG_DUMP="$candidate"
      break
    fi
  done
fi
if [[ -z "$PG_DUMP" ]]; then
  log "pg_dump не найден (установите postgresql-client)" ERROR
  exit 1
fi

STAMP="$(date '+%Y%m%d-%H%M%S')"
DB_SAFE="${PGDATABASE//[^A-Za-z0-9_]/_}"
DUMP_FILE="$BACKUP_DIR/${DB_SAFE}-${STAMP}.dump"
TAR_FILE="$BACKUP_DIR/uploads-${STAMP}.tar.gz"

log "Старт: pg_dump $PGDATABASE@$PGHOST:$PGPORT -> $DUMP_FILE (pg_dump: $PG_DUMP)"

# --- дамп БД -------------------------------------------------------------
if ! "$PG_DUMP" --format=custom --no-password --file "$DUMP_FILE" \
     --host "$PGHOST" --port "$PGPORT" --username "$PGUSER" --dbname "$PGDATABASE" 2>"$ERR_FILE"; then
  log "pg_dump: $(tail -n 5 "$ERR_FILE" | tr '\n' ' ')" ERROR
  rm -f -- "$DUMP_FILE"
  exit 1
fi
if [[ ! -s "$DUMP_FILE" ]]; then
  log "Дамп пуст: $DUMP_FILE" ERROR
  rm -f -- "$DUMP_FILE"
  exit 1
fi
log "Дамп создан: $(basename "$DUMP_FILE") ($(du -h -- "$DUMP_FILE" | cut -f1))"

# --- архив загрузок (в дамп БД не входит!) -------------------------------
TAR_INFO="архив загрузок пропущен"
if [[ -d "$UPLOADS_DIR" ]]; then
  if ! tar -czf "$TAR_FILE" -C "$(dirname "$UPLOADS_DIR")" "$(basename "$UPLOADS_DIR")" 2>"$ERR_FILE"; then
    log "tar: $(tail -n 5 "$ERR_FILE" | tr '\n' ' ')" ERROR
    rm -f -- "$TAR_FILE"
    exit 1
  fi
  if [[ ! -s "$TAR_FILE" ]]; then
    log "Архив загрузок пуст: $TAR_FILE" ERROR
    rm -f -- "$TAR_FILE"
    exit 1
  fi
  TAR_INFO="$(basename "$TAR_FILE") ($(du -h -- "$TAR_FILE" | cut -f1))"
  log "Архив загрузок создан: $TAR_INFO"
else
  log "Каталог $UPLOADS_DIR отсутствует — архив загрузок пропущен" WARN
fi

# --- ротация: только свои файлы старше RETENTION_DAYS --------------------
mapfile -t old_files < <(
  find "$BACKUP_DIR" -maxdepth 1 -type f \
    \( -name "${DB_SAFE}-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9].dump" \
       -o -name 'uploads-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9].tar.gz' \) \
    -mtime +"$RETENTION_DAYS" -print
)
deleted=0
for old in "${old_files[@]}"; do
  [[ -n "$old" ]] || continue
  rm -f -- "$old"
  deleted=$((deleted + 1))
  log "Ротация: удалён $(basename "$old")"
done

log "Готово: $(basename "$DUMP_FILE"), $TAR_INFO, удалено старых файлов: $deleted"
exit 0
