/**
 * Настройки CRM (только администратор).
 *
 * Блоки: календарь доставок производства, реквизиты производства, транспорт GPT и каталоги.
 */
import { Router } from 'express';
import { pool, tx } from '../db';
import { wrap, reqStr, reqInt, ApiError } from '../http';
import { config } from '../config';
import { audit, auditTx } from '../services/audit';
import { requireOffice } from '../services/auth';
import {
  deliveryRule,
  deliveryRuleInput,
  deliveryDateStores,
  isDeliveryDay,
  writeDeliveryRule,
  type DeliveryRule,
} from '../services/delivery-rule';
import {
  CURRENCY_DEFAULTS,
  CUTOFF_MAX_HOURS,
  currencySettings,
  deliverySettings,
  documentsSettings,
  finishedExpirySettings,
  normalizeFinishedExpiry,
  saveFinishedExpirySettings,
  laborSettings,
  normalizeLabor,
  saveLaborSettings,
  overheadSettings,
  normalizeOverheads,
  saveOverheadSettings,
  normalizeDocuments,
  saveDocumentsSettings,
  sheetSettings,
  normalizeSheet,
  saveSheetSettings,
  GPT_DEFAULTS,
  gptSettings,
  normalizeCurrencySymbol,
  normalizeProduction,
  normalizeProxyUrl,
  productionSettings,
  proxyTarget,
  saveCurrencySettings,
  saveDeliverySettings,
  saveGptSettings,
  saveProductionSettings,
  tcpProbe,
} from '../services/settings';
import { createGptClient } from '../services/gpt-transport';
import { savedGoogleSheet, setSheetRowLink, syncGoogleSheet } from '../services/google-sheet';
import { importOrderHistory } from '../services/order-history';

export const settingsRouter = Router();

// ============ КАЛЕНДАРЬ ДОСТАВОК ПРОИЗВОДСТВА ============

/** Строгая календарная дата без часового пояса, включая годы 0001–0099. */
export function deliveryDate(value: unknown, field = 'date'): string {
  const invalid = () => new ApiError(400, `Поле «${field}»: укажите существующую дату в формате YYYY-MM-DD, год от 0001 до 9999`);
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw invalid();
  const [year, month, day] = value.split('-').map(Number);
  if (year === 0) throw invalid();
  // Date.UTC(1, ...) означал бы 1901 год; setUTCFullYear сохраняет исходный год.
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day);
  if (utc.toISOString().slice(0, 10) !== value) throw invalid();
  return value;
}

export function deliveryEnabled(body: unknown): boolean {
  if (
    body === null || typeof body !== 'object' || Array.isArray(body) ||
    !Object.prototype.hasOwnProperty.call(body, 'enabled') ||
    typeof (body as Record<string, unknown>).enabled !== 'boolean'
  ) {
    throw new ApiError(400, 'Поле «enabled» обязательно и должно быть логическим значением true или false');
  }
  return (body as { enabled: boolean }).enabled;
}

/**
 * Все ручные даты расписания. Окно календаря серверу не нужно: клиент рисует любые
 * три месяца сам, а даты правила в базе не лежат — их он тоже считает сам.
 */
settingsRouter.get(
  '/delivery-calendar',
  requireOffice,
  wrap(async (_req, res) => {
    const { rows } = await pool.query<{ today: string; dates: string[] }>(
      `select to_char(current_date, 'YYYY-MM-DD') as today,
              coalesce(array_agg(to_char(delivery_date, 'YYYY-MM-DD') order by delivery_date),
                       '{}'::text[]) as dates
         from delivery_schedule`
    );
    // Ограничения по магазинам: только даты, для которых список задан явно.
    res.json({ today: rows[0].today, dates: rows[0].dates, stores: await deliveryDateStores() });
  })
);

/**
 * Магазины, которым разрешён заказ на дату доставки, в порядке списка (перетаскивание).
 * storeIds: null — снять ограничение, заказывать снова могут все активные магазины;
 * пустой массив — не может никто.
 */
settingsRouter.put(
  '/delivery-calendar/:date/stores',
  requireOffice,
  wrap(async (req, res) => {
    const date = deliveryDate(req.params.date);
    const raw = (req.body ?? {}).storeIds;
    let storeIds: number[] | null = null;
    if (raw !== null && raw !== undefined) {
      if (!Array.isArray(raw)) throw new ApiError(400, 'Поле «storeIds»: массив id магазинов или null');
      const seen = new Set<number>();
      for (const value of raw) {
        const id = Number(value);
        if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, 'Поле «storeIds»: нужны целые id магазинов');
        seen.add(id);
      }
      storeIds = [...seen];
    }
    const result = await tx(async (client) => {
      const { rows: [clock] } = await client.query<{ today: string }>(
        "select to_char(current_date, 'YYYY-MM-DD') as today"
      );
      if (date <= clock.today) throw new ApiError(400, 'Сегодняшнюю и прошедшие даты доставки нельзя изменять');
      if (!(await isDeliveryDay(date, client))) {
        throw new ApiError(400, 'Дата не является днём доставки — сначала включите доставку в календаре');
      }
      if (storeIds) {
        const { rows: found } = await client.query<{ id: number }>(
          'select id from stores where id = any($1::int[]) and deleted_at is null',
          [storeIds]
        );
        if (found.length !== storeIds.length) throw new ApiError(400, 'Указан несуществующий магазин');
        await client.query(
          `insert into delivery_date_stores (delivery_date, store_ids, updated_at, updated_by)
           values ($1::date, $2::int[], now(), $3)
           on conflict (delivery_date) do update
             set store_ids = excluded.store_ids, updated_at = now(), updated_by = excluded.updated_by`,
          [date, storeIds, req.user?.id ?? null]
        );
      } else {
        await client.query('delete from delivery_date_stores where delivery_date = $1::date', [date]);
      }
      await auditTx(client, req.user, {
        action: 'update',
        entity: 'setting',
        entityId: 'delivery-calendar',
        title: storeIds
          ? `Доставка ${date}: магазинов ${storeIds.length}`
          : `Доставка ${date}: магазины не ограничены`,
        details: { date, storeIds },
      });
      return { date, storeIds };
    });
    res.json(result);
  })
);

/**
 * Одна дата вручную. Ручная отметка ставится и снимается независимо от правила:
 * день может идти и по правилу, и быть отмеченным руками — это разные источники.
 */
settingsRouter.put(
  '/delivery-calendar/:date',
  requireOffice,
  wrap(async (req, res) => {
    const date = deliveryDate(req.params.date);
    const enabled = deliveryEnabled(req.body);
    const result = await tx(async (client) => {
      const { rows: [clock] } = await client.query<{ today: string }>(
        "select to_char(current_date, 'YYYY-MM-DD') as today"
      );
      if (date <= clock.today) throw new ApiError(400, 'Сегодняшнюю и прошедшие даты доставки нельзя изменять');
      const { rows } = enabled
        ? await client.query<{ date: string }>(
          `insert into delivery_schedule (delivery_date, created_by) values ($1::date, $2)
           on conflict (delivery_date) do nothing
           returning to_char(delivery_date, 'YYYY-MM-DD') as date`,
          [date, req.user?.id ?? null]
        )
        : await client.query<{ date: string }>(
          `delete from delivery_schedule where delivery_date = $1::date
           returning to_char(delivery_date, 'YYYY-MM-DD') as date`,
          [date]
        );
      if (rows.length) {
        await auditTx(client, req.user, {
          action: 'update',
          entity: 'setting',
          entityId: 'delivery-calendar',
          title: enabled ? `Доставка ${date} включена` : `Доставка ${date} отключена`,
          details: { date, enabled },
        });
      }
      return { date: rows[0]?.date ?? date, enabled };
    });
    res.json(result);
  })
);

/** Сохранённое правило повторяющихся доставок: дни недели ИЛИ числа месяца. */
settingsRouter.get(
  '/delivery-rule',
  requireOffice,
  wrap(async (_req, res) => {
    res.json(await deliveryRule());
  })
);

/**
 * Правило — активные элементы справочника периодов. Дат в расписании оно не оставляет,
 * но ручные отметки на тех же днях не трогает: источники могут пересекаться.
 */
settingsRouter.patch(
  '/delivery-rule',
  requireOffice,
  wrap(async (req, res) => {
    const rule: DeliveryRule = deliveryRuleInput(req.body);
    const before = await deliveryRule();
    await tx(async (client) => {
      await writeDeliveryRule(client, rule);
      await auditTx(client, req.user, {
        action: 'update',
        entity: 'setting',
        entityId: 'delivery-rule',
        title: rule.weekdays.length || rule.monthDays.length
          ? `Правило доставок: ${rule.weekdays.length} дн. недели, ${rule.monthDays.length} чисел месяца`
          : 'Правило доставок выключено',
        details: { from: before, to: rule },
      });
    });
    res.json({ ok: true, rule });
  })
);

/**
 * Срок приёма заказа магазина: за сколько часов до конца дня доставки он закрывается.
 * День доставки длится до 24:00, поэтому 36 ч — это 12:00 предыдущего дня.
 */
settingsRouter.get(
  '/delivery-cutoff',
  requireOffice,
  wrap(async (_req, res) => {
    res.json(await deliverySettings());
  })
);

settingsRouter.put(
  '/delivery-cutoff',
  requireOffice,
  wrap(async (req, res) => {
    const raw = (req.body ?? {}) as { cutoffHours?: unknown };
    const hours = Number(raw.cutoffHours);
    if (!Number.isInteger(hours) || hours < 0 || hours > CUTOFF_MAX_HOURS) {
      throw new ApiError(400, `Поле «cutoffHours»: целое число часов от 0 до ${CUTOFF_MAX_HOURS}`);
    }
    const before = await deliverySettings();
    const next = await saveDeliverySettings({ cutoffHours: hours }, req.user);
    await audit(req.user, {
      action: 'update',
      entity: 'setting',
      entityId: 'delivery-cutoff',
      title: `Приём заказа магазина: за ${hours} ч до конца дня доставки`,
      details: { from: before, to: next },
    });
    res.json(next);
  })
);

// ============ СРОКИ ГОТОВОЙ ПРОДУКЦИИ ============

/**
 * Правила сроков годности: окно предупреждения, минимальный запас дней к дате
 * доставки и считается ли день окончания срока ещё годным.
 */
settingsRouter.get(
  '/finished-expiry',
  requireOffice,
  wrap(async (_req, res) => {
    res.json(await finishedExpirySettings());
  })
);

settingsRouter.put(
  '/finished-expiry',
  requireOffice,
  wrap(async (req, res) => {
    const next = normalizeFinishedExpiry(req.body);
    const before = await finishedExpirySettings();
    await saveFinishedExpirySettings(next, req.user);
    await audit(req.user, {
      action: 'update',
      entity: 'setting',
      entityId: 'finished-expiry',
      title: `Сроки готовой продукции: предупреждение за ${next.warningDays} дн., запас к отгрузке ${next.minShelfDaysOnShip} дн., день окончания ${next.expiryDateInclusive ? 'годен' : 'просрочен'}`,
      details: { from: before, to: next },
    });
    res.json(next);
  })
);

// ============ РЕКВИЗИТЫ ПРОИЗВОДСТВА ============

/**
 * Свои реквизиты: их печатает шапка отгрузочных документов (Otpremnica),
 * поэтому значения живут в настройках, а не в коде отчёта.
 */
settingsRouter.get(
  '/production',
  requireOffice,
  wrap(async (_req, res) => {
    res.json(await productionSettings());
  })
);

settingsRouter.put(
  '/production',
  requireOffice,
  wrap(async (req, res) => {
    const next = normalizeProduction(req.body);
    const before = await productionSettings();
    await saveProductionSettings(next, req.user);
    await audit(req.user, {
      action: 'update',
      entity: 'setting',
      entityId: 'production',
      title: `Реквизиты производства: ${next.name} · PIB ${next.pib}`,
      details: { from: before, to: next },
    });
    res.json(next);
  })
);

// ============ ТРУД ============

/** Средняя зарплата при 40-часовой неделе — база стоимости человеко-часа. */
settingsRouter.get('/labor', wrap(async (_req, res) => {
  res.json(await laborSettings());
}));

settingsRouter.put('/labor', wrap(async (req, res) => {
  const next = normalizeLabor(req.body);
  const before = await laborSettings();
  await saveLaborSettings(next, req.user);
  await audit(req.user, {
    action: 'update',
    entity: 'setting',
    entityId: 'labor',
    title: `Средняя зарплата: ${next.monthlySalary}`,
    details: { from: before, to: next },
  });
  res.json(next);
}));

// ============ НАКЛАДНЫЕ РАСХОДЫ ============

/** Постоянные месячные расходы производства: аренда, электричество, налоги, прочие зарплаты. */
settingsRouter.get('/overheads', wrap(async (_req, res) => {
  res.json(await overheadSettings());
}));

settingsRouter.put('/overheads', wrap(async (req, res) => {
  const next = normalizeOverheads(req.body);
  const before = await overheadSettings();
  await saveOverheadSettings(next, req.user);
  await audit(req.user, {
    action: 'update',
    entity: 'setting',
    entityId: 'overheads',
    title: 'Накладные расходы производства',
    details: { from: before, to: next },
  });
  res.json(next);
}));

// ============ ФИКСАЦИЯ ДОКУМЕНТОВ ============

/** Время, когда Otpremnica фиксируется автоматически (по умолчанию 23:59 дня доставки). */
settingsRouter.get('/documents', wrap(async (_req, res) => {
  res.json(await documentsSettings());
}));

settingsRouter.put('/documents', wrap(async (req, res) => {
  const next = normalizeDocuments(req.body);
  const before = await documentsSettings();
  await saveDocumentsSettings(next, req.user);
  await audit(req.user, {
    action: 'update',
    entity: 'setting',
    entityId: 'documents',
    title: `Время фиксации документов: ${next.issueTime}`,
    details: { from: before, to: next },
  });
  res.json(next);
}));

/** Обновление из Excel: как часто автоопрос таблицы (0 — только вручную). */
settingsRouter.get('/sheet', wrap(async (_req, res) => {
  res.json(await sheetSettings());
}));

settingsRouter.put('/sheet', wrap(async (req, res) => {
  const next = normalizeSheet(req.body);
  const before = await sheetSettings();
  await saveSheetSettings(next, req.user);
  await audit(req.user, {
    action: 'update',
    entity: 'setting',
    entityId: 'sheet',
    title: next.syncMinutes
      ? `Обновление из Excel: каждые ${next.syncMinutes} мин`
      : 'Обновление из Excel: только вручную',
    details: { from: before, to: next },
  });
  res.json(next);
}));

/**
 * «Синхронизация Excel»: сохранённая Google-таблица из отдельной базы.
 * null — таблицу ещё ни разу не скачивали.
 */
settingsRouter.get(
  '/google-sheet',
  requireOffice,
  wrap(async (_req, res) => {
    res.json(await savedGoogleSheet());
  })
);

/**
 * «Синхронизировать»: таблица «Микс Маркт Гастро» скачивается сервисным аккаунтом
 * (credentials.json), сохранённые листы в отдельной базе заменяются новыми.
 */
settingsRouter.post(
  '/google-sheet/sync',
  requireOffice,
  wrap(async (req, res) => {
    const { sheet } = await syncGoogleSheet(req.user);
    const matched = new Set<string>();
    for (const tab of sheet.tabs) {
      tab.rows.forEach((row, index) => {
        if (tab.links?.[index] != null) matched.add((row[1] ?? '').trim());
      });
    }
    await audit(req.user, {
      action: 'sync',
      entity: 'setting',
      entityId: 'google-sheet',
      title: `Google-таблица «${sheet.title}» синхронизирована: листов ${sheet.tabs.length}, сопоставлено ${matched.size} из ${matched.size + sheet.unmatched.length}`,
      details: {
        spreadsheetId: sheet.spreadsheetId,
        tabs: sheet.tabs.length,
        matched: matched.size,
        unmatched: sheet.unmatched.length,
      },
    });
    res.json(sheet);
  })
);

/**
 * «Синхронизировать историю»: сохранённые листы раскладываются по магазинам и датам
 * и записываются в заказы магазинов. Повторный запуск обновляет те же заказы.
 */
settingsRouter.post(
  '/google-sheet/order-history',
  requireOffice,
  wrap(async (req, res) => {
    const rawDates = (req.body ?? {}).dates;
    let dates: string[] | undefined;
    if (rawDates != null) {
      if (!Array.isArray(rawDates) || !rawDates.length) {
        throw new ApiError(400, 'dates: нужен непустой массив дат YYYY-MM-DD');
      }
      dates = rawDates.map((v) => String(v));
      if (dates.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d))) {
        throw new ApiError(400, 'dates: даты в формате YYYY-MM-DD');
      }
    }
    const result = await importOrderHistory(dates);
    await audit(req.user, {
      action: 'sync',
      entity: 'store_order',
      entityId: 'order-history',
      title: `История заказов из Google-таблицы: дат ${result.dates}, заказов ${result.orders}, позиций ${result.positions}`,
      details: {
        from: result.from,
        to: result.to,
        dates: result.dates,
        orders: result.orders,
        positions: result.positions,
        rounded: result.rounded,
        skipped: result.skipped,
      },
    });
    res.json(result);
  })
);

/**
 * Ручное сопоставление позиции листа с фасовкой: запоминается по названию строки,
 * поэтому после пересинхронизации связь восстанавливается сама.
 */
settingsRouter.post(
  '/google-sheet/link',
  requireOffice,
  wrap(async (req, res) => {
    const tab = reqStr(req.body, 'tab');
    const row = reqInt(req.body, 'row');
    if (row < 0) throw new ApiError(400, 'Поле «row» — номер строки с нуля');
    const raw = (req.body as Record<string, unknown>).packagingId;
    const packagingId = raw === null || raw === undefined || raw === '' ? null : reqInt(req.body, 'packagingId');
    const link = await setSheetRowLink(tab, row, packagingId);
    await audit(req.user, {
      action: link ? 'update' : 'delete',
      entity: 'setting',
      entityId: 'google-sheet',
      title: link
        ? `Ручное сопоставление листа «${tab}», строка ${row + 1}: «${link.rowName}» → ${link.name} (#${link.id})`
        : `Сопоставление снято: лист «${tab}», строка ${row + 1} — позиция осталась без продукции`,
    });
    res.json({ ok: true, link });
  })
);

/** Что включено сейчас + доступен ли порт прокси (для индикатора на странице). */
settingsRouter.get(
  '/',
  wrap(async (_req, res) => {
    const gpt = await gptSettings();
    const target = proxyTarget(gpt.proxyUrl);
    res.json({
      gpt,
      defaults: GPT_DEFAULTS,
      currency: await currencySettings(),
      openai: { keyConfigured: Boolean(config.openaiKey), model: config.openaiModel },
      proxy: { ...target, reachable: !config.pilot && await tcpProbe(target.host, target.port) },
    });
  })
);

/** Значок валюты: «дин.» по умолчанию, меняется в настройках и сразу виден во всех суммах. */
settingsRouter.put(
  '/currency',
  wrap(async (req, res) => {
    const before = await currencySettings();
    const next = await saveCurrencySettings({ symbol: normalizeCurrencySymbol((req.body ?? {}).symbol) }, req.user);
    await audit(req.user, {
      action: 'update',
      entity: 'setting',
      entityId: 'currency',
      title: `Значок валюты: «${next.symbol}»`,
      details: { from: before, to: next },
    });
    res.json(next);
  })
);

/** Сохранить транспорт GPT: галочка «через Tor» и адрес прокси. */
settingsRouter.patch(
  '/gpt',
  wrap(async (req, res) => {
    const body = req.body ?? {};
    const before = await gptSettings();
    const gpt = await saveGptSettings(
      {
        viaProxy: body.viaProxy === true || body.viaProxy === 'true',
        proxyUrl: normalizeProxyUrl(body.proxyUrl),
      },
      req.user
    );
    await audit(req.user, {
      action: 'update',
      entity: 'setting',
      entityId: 'gpt',
      title: gpt.viaProxy ? `GPT через прокси ${gpt.proxyUrl}` : 'GPT напрямую',
      details: { from: before, to: gpt },
    });
    res.json({ ok: true, gpt });
  })
);


/**
 * Проверка связи с GPT текущим транспортом: настоящий (короткий) запрос к модели.
 * Через Tor это может занять десятки секунд — кнопка в интерфейсе это переживает.
 */
settingsRouter.post(
  '/gpt/test',
  wrap(async (_req, res) => {
    const gpt = await gptSettings();
    const started = Date.now();
    const transport = gpt.viaProxy ? gpt.proxyUrl : 'напрямую';
    try {
      const oa = await createGptClient();
      const r = await oa.chat.completions.create({
        model: config.openaiModel,
        max_completion_tokens: 300,
        messages: [{ role: 'user', content: 'ответь одним словом: работает' }],
      });
      const reply = String(r.choices[0]?.message?.content ?? '').trim();
      res.json({
        ok: true,
        ms: Date.now() - started,
        transport,
        reply: (reply || `связь есть, текст пустой (${r.choices[0]?.finish_reason ?? 'без choice'})`).slice(0, 80),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const cause = (e as { cause?: { message?: string } }).cause?.message;
      const detail = [msg, cause].filter(Boolean).join(' · ');
      const hint =
        gpt.viaProxy && /connection error|fetch failed|ECONN/i.test(detail)
          ? ` — проверьте, что прокси ${gpt.proxyUrl} запущен (для Tor: systemctl status tor)`
          : '';
      res.json({ ok: false, ms: Date.now() - started, transport, error: (detail + hint).slice(0, 400) });
    }
  })
);

// ============ КАТЕГОРИИ СЫРЬЯ (номенклатура склада, materials) ============
// Словарь material_categories — единственный владелец категории; materials.category_id — FK на него.
// «прочее» — корзина нераспределённого (не заносится в словарь). Matching — без регистра.

/** Список категорий сырья с количеством активных позиций. */
settingsRouter.get(
  '/raw-categories',
  wrap(async (_req, res) => {
    const { rows } = await pool.query(
      `select pc.id, pc.name, pc.icon, pc.color, pc.protected, pc.position,
              count(p.id) filter (where p.active)::int as "productCount"
         from material_categories pc
         left join materials p on p.category_id = pc.id
        group by pc.id, pc.name, pc.icon, pc.color, pc.protected, pc.position
        order by pc.position, pc.name`
    );
    res.json(rows);
  })
);

/** Порядок категорий склада: массив id сверху вниз. */
settingsRouter.put(
  '/raw-categories/order',
  wrap(async (req, res) => {
    const ids = orderIds(req.body?.ids);
    await tx(async (client) => {
      const { rows } = await client.query(
        'select id from material_categories where id = any($1::int[])',
        [ids]
      );
      if (rows.length !== ids.length) throw new ApiError(400, 'Часть категорий не найдена');
      for (let i = 0; i < ids.length; i++) {
        await client.query('update material_categories set position = $2 where id = $1', [ids[i], i + 1]);
      }
    });
    await audit(req.user, {
      action: 'update',
      entity: 'setting',
      title: 'Порядок категорий склада',
      details: { positions: ids.length },
    });
    res.json({ ok: true });
  })
);

/** Создать категорию сырья. */
settingsRouter.post(
  '/raw-categories',
  wrap(async (req, res) => {
    const name = reqStr(req.body, 'name').toLowerCase().trim();
    if (!name || name === 'прочее') return res.status(400).json({ error: 'Некорректное имя' });
    const icon = catalogIcon(req.body.icon);
    const color = catalogColor(req.body.color);
    if (icon) {
      const { rows: busy } = await pool.query('select name from material_categories where icon = $1', [icon]);
      if (busy.length) throw new ApiError(409, `Иконка ${icon} уже используется категорией «${busy[0].name}»`);
    }
    const { rows } = await pool.query(
      `insert into material_categories (name, icon, color, position)
       values ($1, $2, $3, coalesce((select max(position) + 1 from material_categories), 1))
       on conflict (name) do nothing returning id, name, icon, color, position`,
      [name, icon, color]
    );
    if (!rows.length) return res.status(409).json({ error: 'Уже существует' });
    await audit(req.user, { action: 'create', entity: 'setting', entityId: `rawcat:${rows[0].id}`, title: `Категория сырья «${name}»` });
    res.status(201).json(rows[0]);
  })
);

/** Изменить категорию сырья: имя, иконку и/или цвет (поле отсутствует — не трогаем). */
settingsRouter.patch(
  '/raw-categories/:id',
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const { rows: cur } = await pool.query(
      'select name, icon, color, protected from material_categories where id = $1',
      [id]
    );
    if (!cur.length) throw new ApiError(404, 'Категория не найдена');
    const has = (field: string) => Object.prototype.hasOwnProperty.call(req.body ?? {}, field);
    const name = has('name') ? reqStr(req.body, 'name').toLowerCase().trim() : (cur[0].name as string);
    if (!name || name === 'прочее') return res.status(400).json({ error: 'Некорректное имя' });
    if (cur[0].protected && name !== cur[0].name) {
      throw new ApiError(409, 'Системную категорию нельзя переименовать');
    }
    const icon = has('icon') ? catalogIcon(req.body.icon) : (cur[0].icon as string);
    const color = has('color') ? catalogColor(req.body.color) : (cur[0].color as string);
    if (icon) {
      const { rows: busy } = await pool.query(
        'select name from material_categories where icon = $1 and id <> $2',
        [icon, id]
      );
      if (busy.length) throw new ApiError(409, `Иконка ${icon} уже используется категорией «${busy[0].name}»`);
    }
    await tx(async (client) => {
      if (name !== cur[0].name) {
        const { rows: clash } = await client.query('select 1 from material_categories where name = $2 and id <> $1', [id, name]);
        if (clash.length) throw new ApiError(409, 'Такая категория уже есть');
      }
      await client.query('update material_categories set name = $2, icon = $3, color = $4 where id = $1', [id, name, icon, color]);
    });
    await audit(req.user, { action: 'update', entity: 'setting', entityId: `rawcat:${id}`, title: `Категория сырья → «${name}»` });
    res.json({ ok: true, name, icon, color });
  })
);

/** Удалить категорию сырья (позиции уходят в «прочее»). */
settingsRouter.delete(
  '/raw-categories/:id',
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    await tx(async (client) => {
      const { rows: cur } = await client.query(
        'select name, protected from material_categories where id = $1',
        [id]
      );
      if (!cur.length) return;
      if (cur[0].protected) {
        throw new ApiError(409, 'Системную категорию нельзя удалить');
      }
      const { rows: fallback } = await client.query(
        "select id from material_categories where lower(btrim(name)) = 'прочее' limit 1"
      );
      if (!fallback.length) throw new ApiError(500, 'В справочнике нет категории «прочее»');
      await client.query('update materials set category_id = $2 where category_id = $1', [id, fallback[0].id]);
      await client.query('delete from material_categories where id = $1', [id]);
    });
    await audit(req.user, { action: 'delete', entity: 'setting', entityId: `rawcat:${id}`, title: 'Категория сырья удалена' });
    res.json({ ok: true });
  })
);

/** Все активные позиции сырья с категорией (null — «прочее»/вне словаря) и параметрами карточки. */
settingsRouter.get(
  '/raw-products-all',
  wrap(async (_req, res) => {
    const { rows } = await pool.query(
      `select p.id, p.name, p.category_id as "categoryId", u.code as "unitCode",
              p.min_stock::float8 as "minStock", p.shelf_life_days as "shelfLifeDays"
         from materials p
         left join units u on u.id = p.unit_id
        where p.active
        order by p.name`
    );
    res.json(rows);
  })
);

// ============ КАТАЛОГ ПРОДУКЦИИ (product_catalogs) ============

/** Иконка каталога — эмодзи, не больше нескольких символов. */
function catalogIcon(v: unknown): string {
  return typeof v === 'string' ? Array.from(v.trim()).slice(0, 8).join('') : '';
}

/** Фоновый цвет каталога — только #rrggbb (пустая строка = без цвета). */
function catalogColor(v: unknown): string {
  const s = typeof v === 'string' ? v.trim() : '';
  return /^#[0-9a-f]{6}$/i.test(s) ? s.toLowerCase() : '';
}

/** Массив id для ручной сортировки: целые положительные, без повторов. */
function orderIds(raw: unknown): number[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 500) {
    throw new ApiError(400, 'ids: нужен непустой массив идентификаторов');
  }
  const ids = raw.map((v) => Number(v));
  if (ids.some((id) => !Number.isInteger(id) || id <= 0)) {
    throw new ApiError(400, 'ids: идентификаторы должны быть целыми положительными');
  }
  if (new Set(ids).size !== ids.length) {
    throw new ApiError(400, 'ids: повторяющиеся идентификаторы');
  }
  return ids;
}

/** Список каталогов продукции с количеством продуктов. */
settingsRouter.get(
  '/product-catalogs',
  wrap(async (_req, res) => {
    const { rows } = await pool.query(
      `select pc.id, pc.name, pc.icon, pc.color, pc.protected, pc.position, count(n.id)::int as "cardCount"
         from product_catalogs pc
         left join products n on n.catalog_id = pc.id
        group by pc.id, pc.name, pc.position, pc.icon, pc.color, pc.protected
        order by pc.position, pc.name`
    );
    res.json(rows);
  })
);

/** Порядок каталогов продукции: массив id сверху вниз. */
settingsRouter.put(
  '/product-catalogs/order',
  wrap(async (req, res) => {
    const ids = orderIds(req.body?.ids);
    await tx(async (client) => {
      const { rows } = await client.query(
        'select id from product_catalogs where id = any($1::int[])',
        [ids]
      );
      if (rows.length !== ids.length) throw new ApiError(400, 'Часть каталогов не найдена');
      for (let i = 0; i < ids.length; i++) {
        await client.query('update product_catalogs set position = $2 where id = $1', [ids[i], i + 1]);
      }
    });
    await audit(req.user, {
      action: 'update',
      entity: 'setting',
      title: 'Порядок каталогов продукции',
      details: { positions: ids.length },
    });
    res.json({ ok: true });
  })
);

/** Создать каталог продукции. */
settingsRouter.post(
  '/product-catalogs',
  wrap(async (req, res) => {
    const name = reqStr(req.body, 'name').toLowerCase().trim();
    if (!name) return res.status(400).json({ error: 'Некорректное имя' });
    const icon = catalogIcon(req.body.icon);
    const color = catalogColor(req.body.color);
    const { rows: dup } = await pool.query(
      'select name from product_catalogs where lower(btrim(name)) = $1',
      [name]
    );
    if (dup.length) throw new ApiError(409, `Каталог «${dup[0].name}» уже есть`);
    if (icon) {
      const { rows: busy } = await pool.query('select name from product_catalogs where icon = $1', [icon]);
      if (busy.length) throw new ApiError(409, `Иконка ${icon} уже используется каталогом «${busy[0].name}»`);
    }
    const { rows } = await pool.query(
      `insert into product_catalogs (name, position, icon, color)
       values ($1, coalesce((select max(position) + 1 from product_catalogs), 1), $2, $3)
       on conflict (name) do nothing
       returning id, name, icon, color`,
      [name, icon, color]
    );
    if (!rows.length) return res.status(409).json({ error: `Каталог «${name}» уже есть` });
    await audit(req.user, { action: 'create', entity: 'setting', entityId: `prodcat:${rows[0].id}`, title: `Каталог продукции «${name}»` });
    res.status(201).json(rows[0]);
  })
);

/** Изменить каталог продукции: имя, иконку и/или цвет (поле отсутствует — не трогаем). */
settingsRouter.patch(
  '/product-catalogs/:id',
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const { rows: cur } = await pool.query(
      'select name, icon, color, protected from product_catalogs where id = $1',
      [id]
    );
    if (!cur.length) throw new ApiError(404, 'Каталог не найден');
    const has = (field: string) => Object.prototype.hasOwnProperty.call(req.body ?? {}, field);
    const name = has('name') ? reqStr(req.body, 'name').toLowerCase().trim() : cur[0].name;
    if (!name) return res.status(400).json({ error: 'Некорректное имя' });
    if (cur[0].protected && name !== cur[0].name) {
      throw new ApiError(409, 'Системный каталог нельзя переименовать');
    }
    const icon = has('icon') ? catalogIcon(req.body.icon) : cur[0].icon;
    const color = has('color') ? catalogColor(req.body.color) : cur[0].color;
    if (icon) {
      const { rows: busy } = await pool.query(
        'select name from product_catalogs where icon = $1 and id <> $2',
        [icon, id]
      );
      if (busy.length) throw new ApiError(409, `Иконка ${icon} уже используется каталогом «${busy[0].name}»`);
    }
    if (name !== cur[0].name) {
      const { rows: clash } = await pool.query(
        'select 1 from product_catalogs where lower(btrim(name)) = $2 and id <> $1',
        [id, name]
      );
      if (clash.length) throw new ApiError(409, `Каталог «${name}» уже есть`);
    }
    if (name === cur[0].name && icon === cur[0].icon && color === cur[0].color) return res.json({ ok: true });
    await pool.query('update product_catalogs set name = $2, icon = $3, color = $4 where id = $1', [id, name, icon, color]);
    await audit(req.user, { action: 'update', entity: 'setting', entityId: `prodcat:${id}`, title: `Каталог продукции → «${name}»` });
    res.json({ ok: true, name, icon, color });
  })
);

/** Удалить каталог продукции (продукты остаются, но без каталога). */
settingsRouter.delete(
  '/product-catalogs/:id',
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const { rows: cur } = await pool.query(
      'select name, protected from product_catalogs where id = $1',
      [id]
    );
    if (cur.length && cur[0].protected) {
      throw new ApiError(409, 'Системный каталог нельзя удалить');
    }
    const { rows } = await pool.query('delete from product_catalogs where id = $1 returning id, name', [id]);
    if (!rows.length) return res.json({ ok: true });
    await audit(req.user, { action: 'delete', entity: 'setting', entityId: `prodcat:${id}`, title: `Каталог продукции «${rows[0].name}» удалён` });
    res.json({ ok: true });
  })
);
