#!/bin/bash
# Проверка свежей копии на стенде без параллельного ввода документов.
set -euo pipefail
umask 077
[[ $1 =~ ^[0-9]{8}-[0-9]{6}$ ]]
cd "/var/backups/mixpilot/$1"
sha256sum -c SHA256SUMS
work=$(mktemp -d)
pg() { runuser -u postgres -- "$1" -h /run/mixpilot-db -p 5544 "${@:2}"; }
query() { pg psql -XAtq -v ON_ERROR_STOP=1 -d "$1" -c "$2"; }
created=()
cleanup() {
  for db in "${created[@]}"; do pg dropdb "$db"; done
  rm -rf -- "$work"
}
trap cleanup EXIT
tar -xzf uploads.tar.gz -C "$work"
diff -qr "$work/uploads" /var/lib/mixpilot/uploads
for db in mixpilot_crm mixpilot_sheets; do
  copy="rehearsal_${db}_$$"
  pg createdb -O mixpilot -T template0 "$copy"
  created+=("$copy")
  pg pg_restore -e -1 -d "$copy" < "$db.dump"
  # Проверяем все пользовательские таблицы, в том числе bytea и jsonb с вложениями.
  sql="select string_agg(format('select %L, count(*), md5(string_agg(h, '''' order by h)) from (select md5(row_to_json(t)::text) h from %I t) r', tablename, tablename), ' union all ' order by tablename) from pg_tables where schemaname='public'"
  compare=$(query "$db" "$sql")
  query "$db" "$compare" | sort >"$work/live"
  query "$copy" "$compare" | sort >"$work/restored"
  test -s "$work/live"
  cmp "$work/live" "$work/restored"
  echo "$db: $(wc -l < "$work/live") tables verified"
done
