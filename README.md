# MIX markt CRM — система учёта продукции производства

Клиент‑серверное приложение: **Node.js (Express + TypeScript) · PostgreSQL · Angular 19**.

## Возможности (по ТЗ)

| Раздел | Что делает |
|---|---|
| 📥 **Входящие накладные** | Вносим позиции из накладной поставщика (продукт, кол-во в любой единице — кг/шт/л — цена). При проведение всё автоматически приходует на склад с пересчётом в складские единицы и средневзвешенную себестоимость. |
| 🏬 **Склад** | Остатки по позициям, себестоимость, стоимость склада; поиск/фильтр по категориям; алерт «ниже минимального остатка»; журнал всех движений с фильтрами; ручные корректировки (инвентаризация); CRUD номенклатуры. |
| 🍲 **Карта производства** | Единый граф: сырьё → операции → заготовки → блюда. Полуфабрикат и техкарта — одна сущность (узел карты) с составом, потерями, партией, фасовками и ценами. В боковой панели — список рецептур, поиск и предупреждения о несбалансированной партии. Сырьё по умолчанию собрано облаками по категориям, а кнопка «Разложить ИИ» пересобирает композицию ещё компактнее и перекладывает этапы. Выпуск партии и отгрузка списывают сырьё по графу. |
| 🚚 **Расход продукции** | Отгрузка: «20 порций борща 400 г» → система раскрывает техкарту через полуфабрикаты с учётом уварки/очистки, **списывает сырьё со склада**, фиксирует дату, себестоимость партии и снимок списанного. Партию можно отменить — сырьё возвращается на склад. |

Стартовая «Панель» — KPI: стоимость склада, отгрузки за день, завершающиеся позиции, последние накладные.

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
# .env уже создан из .env.example; при необходимости поправьте доступ к БД
npm run db:seed   # схема БД + демо-данные (борщ из ТЗ, овощи, уварки)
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

## Автодеплой на боевой сервер

> Сервер: `5.222.9.164` (`mix.severomorets.com`). Выкладка идёт из GitHub Actions при пуше в `main`; серверный таймер остаётся страховкой. Тестовый стенд удалён 19.12.2026.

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
- **Схема БД** инициализируется самим сервисом при старте из единственного идемпотентного файла
  `server/sql/init.sql` (`server/src/init-db.ts`); отдельного шага миграций нет.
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

## Архитектура и ключевые решения

- **Единицы измерения.** Всё хранится в *базовых* единицах измерения: масса — г, объём — мл, количество — шт. Накладная/техкарта могут указывать кг, л, десятки — сервер конвертирует по `units.base_factor` и проверяет размерность. UI сам показывает «50 кг» вместо «50000 г».
- **Склад = журнал движений.** Таблица `stock` материализована и обновляется строго внутри транзакций из `movements`; остаток всегда пересчитываем из журнала (см. SQL-рецепт ниже), что даёт аудит и восстановление после сбоев.
- **Себестоимость** — средневзвешенная: обновляется при приходе, списание идёт по текущей средней, партия хранит *снимок* списанного (стабильная история).
- **Раскрытие состава** (`services/expansion.ts`): `сырьё = qty_полуфабриката / (выход% / 100)`, добавки — `qty × расход_на_выход`. Одинаковый код для предпросмотра и для боевого списания — цифры в UI всегда совпадают с фактом.
- **Гонки и отмены.** Строки склада блокируются (`FOR UPDATE` в детерминированном порядке), отрицательные остатки запрещены (флаг `ALLOW_NEGATIVE_STOCK`), отмена партии — обратным приходом по снимку.

### Модель данных
```
units ─┐
       ├─ products ─┬─ stock / movements          (склад и журнал)
       │            ├─ waybill_items -> waybills  (приход)
       │            └─ prod_nodes (kind=product)  (сырьё в карте)
       ├─ prod_nodes ─ prod_ops ─ prod_op_inputs  (рецептуры и состав)
       ├─ prod_nodes ─ prod_packagings            (фасовки и цены)
       └─ map_batches ─ map_batch_items           (история выпусков и списаний)
```

## Предложения: как улучшить раздел «Склад»

Уже реализовано: поиск/фильтр по категориям, минимальные остатки с алертом, себестоимость и стоимость склада, полный журнал движений, инвентаризация.

Планы дальнейшего развития:
1. **Учёт мест хранения** — таблица `locations` (цех/камера заморозки/стеллаж) + остаток в разрезе мест; пока места добавляются через `stock` без изменения API-контракта.
2. **Партии и сроки годности** — хранить `batch_no`/`expiry_date` в `movements` прихода, списание по FEFO («что раньше портится — то раньше в дело»), алерт просрочки на панели.
3. **Штрихкоды/QR и маркировка** — поле barcode в `products`, приём накладной сканером, инвентаризация мобильным ТСД.
4. **ABC/XYZ-аналитика** — частота списания сырья из `movements` → приоритет контроля (группа A — точный учёт каждую неделю).
5. **Склад на момент даты** — остаток на любое число: `select sum(qty) from movements where created_at < :date and product_id = …` (журнал уже это позволяет, нужен только график).
6. **Расхождения приёмки** — сравнение «по накладной» vs «по факту» с автоматической корректировкой и отчётом поставщику.
7. **Роли и аудит** — ключевые API-точки уже изолированы транзакциями; далее: JWT + роли (кладовщик/технолог/управляющий) и лог правок.

## Полезные команды

```powershell
# остаток на любую дату (из журнала)
docker exec mixmarkt-crm-db psql -U postgres -d mixmarkt_crm -c "
  select p.name, sum(m.qty) as qty_base
  from movements m join products p on p.id=m.product_id
  where m.created_at < '2026-10-01'
  group by p.name;"

# чистый демо-рестард
docker exec mixmarkt-crm-db psql -U postgres -d mixmarkt_crm -c "drop schema public cascade; create schema public;"
cd server; npm run db:seed
```

## Структура репозитория
```
server/    Express + pg: sql/init.sql (единая схема), src/routes (REST), src/services (склад, раскрытие уварка)
client/    Angular 19 standalone+signals: src/app/pages/{dashboard,waybills,stock,semis,cards,batches}
docker-compose.yml   PostgreSQL 16 (restart: unless-stopped)
scripts/             start-crm.ps1 (Docker+БД+PM2), install/remove-autostart.ps1
```
