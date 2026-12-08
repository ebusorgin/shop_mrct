# Раздел «Поставщики»: аналитика закупок — план реализации (MVP)

**Цель:** превратить `/suppliers` из витрины карточек в кабинет закупок: KPI, сравниваемая таблица, карточка поставщика (обзор, документы, цены, словарь), лента «требует внимания».

**Архитектура:** новый серверный сервис `supplier-analytics` считает всё из `waybills`/`waybill_items`/`suppliers`/`supplier_invoices`/`supplier_line_memory`; роут `GET /api/suppliers/analytics`; клиент — таблица + drawer. Бизнес-расчёт только на сервере; клиент ничего не пересчитывает. Склад не затрагивается (read-only).

**Стек:** Express + TS, PostgreSQL, Angular 19 (signals, inline template).

**Спека:** концепция из диалога (KPI-полоса, таблица, карточка, инсайты); доменные правила — `mix-markt-business-logic`.

## Глобальные ограничения

- Только чтение: не менять `stock`, `movements`, `waybills`; `supplier_invoices` — архив, не приход.
- Все суммы — без PDV (`total_net`), деньги в RSD.
- Роли: `requireOffice`.
- Бизнес-расчёт — на сервере, клиент отображает готовые числа.
- Сборки: `cd server && npm run build`; `cd client && npm run build`.

## Задачи

### Task 1: Серверный сервис аналитики
**Файлы:** создать `server/src/services/supplier-analytics.ts`.
**Интерфейсы (производит):**
- `supplierAnalytics({ from, to, kind }): Promise<SupplierAnalytics>`
- `SupplierAnalytics { from, to, months: string[], totals, rows: SupplierRow[], insights: Insight[] }`
- `SupplierRow { id|null, name, kind:'external'|'own', requisites{...}, docs, net, sharePct, first, last, daysSince, avgCheck, categories[], materials, topMaterials[], monthly[], trendPct, recentDocs[], photoInvoices[], dictionary{memory,codes} }`
- `Insight { code, severity:'info'|'warn'|'risk', text, supplierName? }`

Шаги:
1. Загрузка поставщиков (`suppliers`) + магазинов (`stores`) для классификации «свои точки».
2. Закупки: `waybills` где `status <> 'reversed'` и `doc_date` в периоде; агрегаты по `supplier` (text); документы — `count(*)`, деньги — `sum(total_net)`.
3. Интервалы поставок: distinct `doc_date` на поставщика → медиана интервала, `daysSince`.
4. Топ-материалы: `waybill_items` → `materials`, `units`, `material_categories`; net = Σ qty×price, qty в базовой единице; цена = net/qty; Δ к предыдущему периоду той же длины.
5. Месячный ряд (12 бакетов до `to`) для sparkline; тренд — последний квартал к предыдущему.
6. Словарь: `supplier_line_memory`, `supplier_item_codes` по `supplier_id`.
7. Фото-фактуры: `supplier_invoices` по `supplier_id` (id, number, date, gross, source_file), свежие 20.
8. Инсайты: концентрация топ-3 > 60%; поставщик без PIB; «молчит» > max(30, 2.5×медианы); рост цены > 10% по материалу с заметной долей; низкое покрытие словаря; архивные фактуры, не связанные с приходами.

### Task 2: Роут
**Файлы:** изменить `server/src/routes/suppliers.ts`.
**Produces:** `GET /api/suppliers/analytics?from&to&kind=all|external|own` → 200 JSON; неверные даты → 400.
Шаги: валидация `YYYY-MM-DD` (по умолчанию последние 12 месяцев), вызов сервиса, `wrap`.

### Task 3: Клиент — модели и API
**Файлы:** `client/src/app/core/models.ts`, `client/src/app/core/api.service.ts`.
Шаги: типы `SupplierAnalytics*`; метод `supplierAnalytics$(from,to,kind)`.

### Task 4: Клиент — экран
**Файлы:** переписать `client/src/app/pages/suppliers.component.ts`.
Шаги: KPI-полоса; фильтры (внешние/свои, активность, поиск, период); лента инсайтов; таблица с сортировкой; drawer с вкладками «Обзор / Документы / Цены / Словарь»; фото фактуры — прежний overlay.
Проверки: пустые состояния, мобильная ширина, клавиатура (кнопки).

### Task 5: Проверка
- `npm run build` server и client.
- API: логин → `/suppliers/analytics` 200; суммы по поставщикам = SQL-агрегат; `kind=own` непустой (наши точки).
- Бандл: новые строки («Кабинет закупок», «Требует внимания») присутствуют.
- Инварианты: `stock`/`movements` не изменились (read-only).
