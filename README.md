# MIX markt CRM — система учёта продукции производства

Клиент‑серверное приложение: **Node.js (Express + TypeScript) · PostgreSQL · Angular 19**.

[Дорожная карта на год](docs/superpowers/specs/2026-11-17-retail-operations-roadmap.md) · [Первые 12 недель и приёмка пилота](docs/superpowers/plans/2026-12-18-retail-pilot.md)

[Аудит учёта, партий и сроков, порядок задач и запуск тестов](docs/superpowers/plans/2026-12-19-accounting-chains.md)

Учебный стенд удалён 19.12.2026. [Архив протокола Р0](deploy/pilot/README.md)

## Что есть в CRM

| Раздел | Возможности |
|---|---|
| Закупки | Ручной и «умный» приход, распознавание фото и PDF, сопоставление сырья, отмена накладной, анализ поставщиков и сравнение цен. Фактуры в фотоархиве сами по себе не меняют остаток. |
| Склад | Центральный остаток сырья, средняя стоимость, минимумы, журнал, ручные корректировки и расчётные сроки. Для тары ведутся отдельные остатки и движения. |
| Рецептуры | Состав блюда или заготовки, вложенные рецептуры, потери, выход, труд, фасовки (SKU), цены и комплект тары. |
| Заказы | Кабинет магазина, календарь доставки, импорт из Google Sheets, архив, нумерация и печать Otpremnica. Офис отдельно подтверждает списание сырья по заказам даты. |
| Отчёты | Показатели заказов, точек, ассортимента, труда и расходов, графики и выгрузки. Источник текущего отчёта «Продажи» — заказы магазинов по актуальным ценам фасовок. |

В локальном режиме пилота доступны [выпуск и отгрузка по партиям](docs/superpowers/plans/2026-12-19-accounting-chains.md#результат-этапа-3), [исправления этапа 3.1](docs/superpowers/reviews/2026-12-20-stage-3.md) и [приёмка магазином](docs/superpowers/plans/2026-12-19-accounting-chains.md#этап-4--в1-приёмка-в-магазине). Учёт кассовых продаж входит в В2.

## Как запустить

### 1. База данных (Docker)
```powershell
docker compose up -d db
```
(без Docker: поставьте PostgreSQL 14+, создайте БД `mixmarkt_crm` и правьте `server/.env`)

### 2. Сервер (API, порт 4000)
```powershell
cd server
npm install
# Настройте server/.env по примеру .env.example.
# Схема создаётся при старте. db:seed предназначен только для отдельного стенда MIX_ENV=pilot.
npm run dev       # или npm run build && npm start (прод)
```
API: `http://localhost:4000/api/health`

### 3. Клиент (Angular, порт 4200)
```powershell
cd client
npm install
npm start         # ng serve + прокси /api -> :4000
```
Открыть: **http://localhost:4200**

### 4. Автозапуск (прод на рабочей машине)
Сервер раздаёт и API, и собранный клиент одним процессом, поэтому для боевой машины достаточно: собрать и поставить задачу на вход в Windows.

```powershell
npm run build                 # server + client в dist
npm run autostart:install     # задача Планировщика MixmarktCRM-Autostart
npm run autostart:run         # то же самое, но вручную (для проверки)
npm run autostart:remove      # убрать автозапуск
```

При входе в систему `scripts/start-crm.ps1` ждёт Docker Desktop, поднимает `mixmarkt-crm-db`,
старует `pm2 startOrReload ecosystem.config.js`, делает `pm2 save` и проверяет, что
`http://localhost:4000` отвечает. Лог: `%LOCALAPPDATA%\mixmarkt-crm\autostart.log`.

Почему Планировщик, а не `pm2 startup`: у PM2 нет системной службы на Windows, а демон,
запущенный из обычного терминала, умирает вместе с ним. Задача создаётся от имени текущего
пользователя (без прав администратора) — только так доступны именной канал Docker Desktop.
Если задача не создаётся, скрипт кладёт `.cmd` в папку «Автозагрузка».

## Ветки и окружения

- `main` — продакшен (mix.severomorets.com). Прямые пуши запрещены, изменения попадают только через пулреквест из `develop`. Мерж пулреквеста — это пуш в `main`, после которого workflow `Deploy` собирает и выкладывает релиз на прод (`5.222.9.164`).
- `develop` — ветка для тестирования. Сюда идут пулреквесты из рабочих веток; после проверки на тесте `develop` вливается в `main` тем же кодом, без отдельной «релизной» ветки.
- Локальная сборка и стенд сверяются по одному коммиту: выкладывать на тест и проверять на нём можно только запушенный `develop` с чистым рабочим деревом. Текущий коммит стенда совпадает с `develop` — пулреквест `develop → main` содержит ровно то, что проверено на тесте.
- Пулреквесты проверяет workflow `CI` (тесты сервера на PostgreSQL 16). Защита веток в GitHub: для `main` и `develop` включить *Require a pull request before merging* и *Require status checks to pass* (`CI / Тесты`), запретить прямые пуши и force-push.

## Автодеплой на боевой сервер

> Сервер: `5.222.9.164` (`mix.severomorets.com`). Выкладка идёт из GitHub Actions при пуше в `main`; серверный таймер остаётся страховкой. Тестовый стенд удалён 19.12.2026. [История стенда](deploy/pilot/README.md).

Пуш в `main` — и через пару минут на сервере уже новая версия.

**GitHub Actions (основной путь).** Workflow `.github/workflows/deploy.yml`: тесты на PostgreSQL 16 → сборка сервера и клиента → `release.tgz` уезжает по SSH на `5.222.9.164` → `apply-release.sh` применяет релиз с откатом при сбое. Нужен один секрет репозитория — `DEPLOY_SSH_KEY` (приватный ключ пользователя `deployer`).

**Серверный таймер (страховка).** `mixmarkt-autodeploy.timer` каждые 2 минуты запускает
`/opt/mixmarkt-crm/bin/autodeploy.sh`: `git fetch origin/main` → если SHA отличается от
`.deployed-sha`, коммит выкачивается в `/opt/mixmarkt-crm/src`, там собираются сервер и клиент
(`npm ci` только при смене `package-lock.json`), затем вызывается тот же `apply-release.sh`.

- **Сервер** (`5.222.9.164`, `/opt/mixmarkt-crm`): пользователь `deployer` входит только по ключу, а `sudo`
  ему разрешён ровно на один скрипт — `apply-release.sh` (правило в `/etc/sudoers.d/mixmarkt-deploy`).
- **Что делает `apply-release.sh`:** дамп БД в `/var/backups/mixmarkt/pre-deploy-*.dump` → (при изменении
  `package-lock.json`) `npm ci --omit=dev` → подмена `server/dist` и `client/dist/crm` → `systemctl restart mixmarkt-crm`
  → ожидание `/api/health` до 40 с. Если сервис не поднялся — артефакты откатываются на предыдущие, сервис перезапускается.
  Выкладки сериализованы общим lock-файлом `/var/lock/mixmarkt-apply.lock`.
- **Схема БД** инициализируется при старте в [init-db.ts](server/src/init-db.ts). Сначала применяется
  [init.sql](server/sql/init.sql), затем [миграции](server/sql/migrations) по реестру `schema_migrations`.
- **Логи и состояние:** `/var/log/mixmarkt-deploy.log` (logrotate), текущий коммит — `/opt/mixmarkt-crm/.deployed-sha`.
  Коммит, на котором упала сборка, пишется в `/opt/mixmarkt-crm/.build-failed-sha` и больше не повторяется
  (сбросить: `rm /opt/mixmarkt-crm/.build-failed-sha`).
- **Ручной запуск:** `systemctl start mixmarkt-autodeploy.service` (сразу проверить `origin/main`),
  кнопка *Run workflow* в GitHub или `sudo /opt/mixmarkt-crm/bin/apply-release.sh /tmp/release-<sha>.tgz`.
- **Ресурсы:** сборка на VPS идёт с `nice 10` и `--max-old-space-size=1024`, на сервере 2 ГБ swap-файла;
  сборка занимает около минуты и не мешает работающему сервису (он перезапускается только на выкладке).

### HTTPS и cookie сессии

Прод работает через nginx (`mix.severomorets.com` → `127.0.0.1:4000`), поэтому в `server/.env` на сервере
должно быть `TRUST_PROXY=1` — тогда приложение видит реальный IP клиента и `X-Forwarded-Proto`.
Cookie сессии получает `Secure` автоматически на HTTPS-запросах (`COOKIE_SECURE` пустой);
`COOKIE_SECURE=true/false` принудительно переопределяет это поведение. Без TLS пароль и cookie
идут по сети открытым текстом, поэтому HTTP следует закрывать редиректом на HTTPS.

### Бэкапы

Перед каждой выкладкой `apply-release.sh` уже делает защитный дамп (`/var/backups/mixmarkt/pre-deploy-*.dump`),
но это разовые снимки «на момент деплоя». Скрипты ниже добавляют **регулярный** бэкап БД (`pg_dump -Fc`)
и архива загрузок накладных; свои файлы старше 14 дней они удаляют по маске.

- **VPS, ежедневно ~03:30** — `scripts/backup-crm.sh` + `deploy/systemd/mixmarkt-backup.{service,timer}`
  (полный список шагов — в шапке unit-файла):
  ```
  sudo install -m 755 scripts/backup-crm.sh /opt/mixmarkt-crm/bin/backup-crm.sh
  sudo install -d -m 750 -o mixmarkt -g mixmarkt /opt/mixmarkt-crm/backups
  sudo install -m 644 deploy/systemd/mixmarkt-backup.service deploy/systemd/mixmarkt-backup.timer /etc/systemd/system/
  sudo systemctl daemon-reload && sudo systemctl enable --now mixmarkt-backup.timer
  sudo systemctl start mixmarkt-backup.service   # проверка вручную
  ```
  Результат — `/opt/mixmarkt-crm/backups/mixmarkt_crm-ГГГГММДД-ЧЧммсс.dump` и `uploads-*.tar.gz`,
  лог `backup.log` (дублируется в `journalctl -u mixmarkt-backup.service`); параллельные запуски
  отсекает `flock` на `/opt/mixmarkt-crm/backups/.backup.lock`.
- **Windows (офис)** — `scripts/backup-crm.ps1`, запускать Планировщиком задач ежедневно:
  `powershell -NoProfile -ExecutionPolicy Bypass -File <репо>\scripts\backup-crm.ps1`.
  По умолчанию пишет в `%LOCALAPPDATA%\mixmarkt-crm\backups`, срок хранения — `-RetentionDays 30`,
  проверка плана без записи — `-DryRun`. `pg_dump.exe` берётся из `.devtools\pg18\pgsql\bin`, иначе
  из `PATH`; пароль читается из `server\.env` и не выводится.
- **Загрузки накладных в дамп БД не входят** (`server/uploads/waybills`) — их хранит отдельный
  `uploads-*.tar.gz`; при переносе на другую машину распаковать архив в `server/uploads/` вручную.
- **Восстановление БД** из custom-дампа:
  ```
  pg_restore -d mixmarkt_crm mixmarkt_crm-20261212-033000.dump
  ```
  На пустую БД — `createdb mixmarkt_crm && pg_restore -d mixmarkt_crm file.dump`; на живую —
  `pg_restore --clean --if-exists -d mixmarkt_crm file.dump` (сервис лучше остановить).

## GPT через Tor (когда страна сервера не поддерживается)

Из России `api.openai.com` отвечает `403 unsupported_country_region_territory`, из-за этого разбор накладных
не работает совсем. Решение: админ включает галочку **Настройки → GPT (OpenAI) → «Работать через Tor (прокси)»**.
Настройка лежит в БД (`app_settings`), действует сразу (без перезапуска) и пишется в журнал действий
(раздел «настройки»).

- Транспорт: `server/src/services/gpt-transport.ts` — в режиме прокси подменяется `fetch` OpenAI SDK на
  `http(s).request` через `socks-proxy-agent` (Tor) или `https-proxy-agent` (обычный `http://host:port`).
- На сервере нужен SOCKS5-прокси на `127.0.0.1:9050`: пакет `tor` + `systemctl enable --now tor`.
- Раздел **«Настройки»** в меню виден только администратору; API `/api/settings*` закрыт тем же
  `requireAdmin` (магазинный пользователь получит 403). Рядом с галочкой — индикатор «порт доступен /
  недоступен»: сервер проверяет TCP-подключение к прокси, это видно даже без запроса к GPT.
- **В РФ обычные Tor-узлы блокируются DPI** (bootstrap застревает на 10%), поэтому в `/etc/tor/torrc` включены
  мосты Snowflake и установлен `snowflake-client`:
  ```
  UseBridges 1
  ClientTransportPlugin snowflake exec /usr/bin/snowflake-client -url https://snowflake-broker.torproject.net/ -ice stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478
  Bridge snowflake 192.0.2.3:1 2B280B23E1107BB62ABFC40DDCC8824814F80A72
  ```
  Поднятие Snowflake занимает ~40 с после запуска `tor`, поэтому сразу после ребута первая проверка связи
  может не пройти — достаточно подождать минуту.
- Кнопка **«Проверить связь с GPT»** на странице настроек делает настоящий короткий запрос к модели выбранным
  транспортом и показывает время ответа или текст ошибки — этого достаточно, чтобы понять, живой ли Tor.
- Ключ OpenAI остаётся только в `server/.env`; через Tor идёт зашифрованный TLS, выходной узел видит лишь адрес.

## Как связаны данные

- **Сырьё.** В `stock`, `movements` и `waybill_items` поле `product_id` указывает на `materials.id`. Остатки хранятся в г, мл или шт. [Приход](server/src/routes/waybills.ts) пересчитывает количество в единицу материала и обновляет среднюю себестоимость без PDV.
- **Партии.** [Списание по FIFO](server/src/services/stock.ts) выбирает ранние партии из `stock_lots`. Приход по накладной пока не создаёт такие партии. Для остатка без партии расход оценивается по средней. [Экран сроков](server/src/services/stock-expiry.ts) использует даты накладных и срок из карточки сырья.
- **Производство.** В `products` хранятся рецептуры. Каждая строка `product_nodes` указывает на сырьё или вложенную рецептуру. [Расчёт потребности](server/src/services/recipe-need.ts) масштабирует состав по выходу и учитывает потери. Фасовки хранятся в `product_skus`, связь с тарой — в `product_sku_packages`.
- **Доставка.** В `store_order_items.packaging_id` хранится идентификатор фасовки. [Фиксация Otpremnica](server/src/services/order-documents.ts) сохраняет документ в `order_documents`. [Списание по доставке](server/src/services/delivery-writeoff.ts) отдельно проводит расход сырья и пишет `store_delivery_writeoffs`.

Переход к учёту партий по локациям, резервам и фактическим срокам описан в [модели данных пилота](docs/superpowers/plans/2026-12-18-retail-pilot.md#модель-данных).

## Полезные команды

```powershell
# остаток на любую дату (из журнала)
docker exec mixmarkt-crm-db psql -U postgres -d mixmarkt_crm -c "
  select p.id, p.name, sum(m.qty) as qty_base
  from movements m join materials p on p.id=m.product_id
  where m.created_at < '2026-10-01'
  group by p.id, p.name;"
```

## Структура репозитория
```
server/    Express + pg, sql/init.sql, sql/migrations, src/routes, src/services
client/    Angular 19, src/app/pages, src/app/orders, src/app/shared
docs/      Дорожная карта, планы разработки и исторические обзоры
docker-compose.yml   PostgreSQL 16 (restart: unless-stopped)
scripts/             start-crm.ps1 (Docker+БД+PM2), install/remove-autostart.ps1
```
