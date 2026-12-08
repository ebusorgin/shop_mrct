# Сравнение цен поставщиков — план реализации

**Цель:** показать по каждому материалу, у кого из поставщиков дешевле, насколько и сколько переплачено за период. Только чтение; распознавание накладных не затрагивается.

**Архитектура:** серверный сервис `supplier-price-compare` читает проведённые (не отменённые) `waybills` + строки `waybill_items` (там уже есть `product_id`, количество в базовой единице и цена без PDV). Ничего не пишет: ни в словарь (`supplier_line_memory`), ни в коды (`supplier_item_codes`), ни в алиасы. Роут `GET /api/suppliers/price-compare`; клиент — вторая вкладка «Сравнение цен» в разделе «Поставщики».

**Стек:** Express + TS, PostgreSQL, Angular 19 (signals, inline template).

## Глобальные ограничения

- Read-only: никаких записей в БД, кроме отдельного демо-скрипта пересечений (локально).
- Цены без PDV; сравнение в единице отображения (кг/л/шт).
- Сопоставление — только по `product_id`; текстовые строки фото-фактур не участвуют.
- Роли: `requireOffice`. Без новой схемы и без миграций данных.

## Задачи

### Task 1: Сервис `server/src/services/supplier-price-compare.ts`
- `supplierPriceCompare({ from, to, category, minSuppliers }): Promise<PriceCompare>`
- Запрос 1: агрегаты по (материал, поставщик): qty, net, первая/последняя дата.
- Запрос 2: последняя цена на поставщика (`distinct on (product_id, supplier) ... order by doc_date desc`).
- Расчёт на материал: цена за единицу (net/qty × 1000 для кг/л), средневзвешенная; медиана по поставщикам; лучший/худший; переплата = Σ(qty × (цена − минимум)); `comparable = suppliers ≥ minSuppliers`.
- Возврат: `rows` (сравнимые первыми, по переплате), `categories`, `totals { materials, comparable, potentialSavings }`.

### Task 2: Роут
`GET /api/suppliers/price-compare?from&to&category&minSuppliers=2` в `routes/suppliers.ts`; даты через `periodParams`; `minSuppliers` 1..10; 200/400.

### Task 3: Клиент — модели и API
`SupplierPriceCompare*` в `models.ts`; `supplierPriceCompare$(params)` в `api.service.ts`.

### Task 4: Клиент — вкладка «Сравнение цен»
- Переключатель «Кабинет / Сравнение цен» в шапке раздела.
- Фильтры: период (общие `from/to`), категория, поиск, чекбокс «только сравнимые».
- KPI: сравнимых материалов, поставщиков, потенциальная переплата.
- Таблица: материал, категория, поставщиков, лучшая цена + поставщик, медиана, переплата; раскрытие строки — предложения поставщиков (последняя цена/дата, средняя, количество, Δ к лучшей).
- Пустое состояние с объяснением: «нет материалов, которые покупаются у 2+ поставщиков за период».

### Task 5: Локальные пересечения для демонстрации
Скрипт `.devtools/mixmarkt-crm-price-overlaps.mjs`: 2 накладные METRO (окт/ноя 2026) на картофель, морковь, сметану и ветчину по ценам на 5–8% выше основного поставщика; проведение через `receiveWithLot`. Идемпотентно (по префиксу номера `CMP-`).

### Task 6: Проверка
- `npm run build` сервера и клиента.
- API: 200; после демо-пересечений `comparable ≥ 4`, `potentialSavings > 0`.
- Read-only-гарантия: количество строк `product_aliases`, `supplier_line_memory`, `supplier_item_codes`, `waybills` до/после вызовов эндпоинта не меняется.
- Распознавание не менялось: в диффе нет файлов `routes/import.ts`, `services/supplier-match.ts`, `services/supplier-memory.ts`.
- Скриншот вкладки через headless Chrome (`.devtools/shot.mjs`).
