import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import * as fs from 'fs';
import * as path from 'path';
import { errHandler, wrap } from './http';
import { config } from './config';
import { metaRouter } from './routes/meta';
import { productsRouter } from './routes/products';
import { stockRouter } from './routes/stock';
import { packagesRouter } from './routes/packages';
import { waybillsRouter } from './routes/waybills';
import { importRouter } from './routes/import';
import { importJobsRouter } from './routes/import-jobs';
import { recipesRouter } from './routes/recipes';
import { dashboardRouter } from './routes/dashboard';
import { pointsRouter } from './routes/points';
import { suppliersRouter } from './routes/suppliers';
import { productionRouter } from './routes/production';
import { ordersRouter } from './routes/orders';
import { reportsRouter } from './routes/reports';
import { auditRouter } from './routes/audit';
import { notificationsRouter } from './routes/notifications';
import { sheetChangesRouter } from './routes/sheet-changes';
import { pushRouter } from './routes/push';
import { authRouter } from './routes/auth';
import { storeRouter } from './routes/store';
import { settingsRouter } from './routes/settings';
import { aiRouter } from './routes/ai';
import { qoderRouter } from './routes/qoder';
import { requireAdmin, requireAuth, requireOffice } from './services/auth';
import { receiptsRouter } from './routes/receipts';
import { lossesRouter } from './routes/losses';
import { qoderCliVersion } from './services/qoder-cli';
import { currencySettings } from './services/settings';
import { requestLogger } from './services/logger';

// Дорогие ручки (платный ИИ и разбор накладных): лимит по IP, в том числе до входа,
// чтобы запросы без сессии не жгли память и трафик.
const importLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Слишком много запросов к импорту. Повторите через несколько минут.' },
});
const aiLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Слишком много запросов к ИИ. Повторите через несколько минут.' },
});

export function createApp(): express.Express {
  const app = express();
  if (config.trustProxy !== false) app.set('trust proxy', config.trustProxy);
  // id запроса и одна строка лога на каждый ответ (включая 401/429)
  app.use(requestLogger);
  // CSP пока не включаем: Angular-сборка и inline-стили настраиваются отдельно.
  app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
  app.use(cors());

  // Рабочие снимки счетов не попадают в каталог статики Angular.
  const scans = path.join(__dirname, 'assets', 'invoices');
  app.use('/invoices', requireAuth, requireOffice,
    express.static(fs.existsSync(scans) ? scans : path.resolve(__dirname, '../assets/invoices'), {
      index: false, redirect: false, setHeaders: res => res.setHeader('Cache-Control', 'private, no-store'),
    }),
    (_req, res) => res.sendStatus(404));

  const disabled: express.RequestHandler = (_req, res) => {
    res.status(403).json({ error: 'Функция отключена в этом окружении' });
  };
  if (!config.jobs.importQueue) app.use('/api/import/jobs', disabled);
  if (!config.jobs.push) app.use('/api/push', disabled);
  if (config.pilot) {
    app.use(['/api/ai', '/api/qoder', '/api/health/cli', '/api/settings/gpt',
      '/api/settings/google-sheet', '/api/settings/sheet', '/api/import/parse',
      '/api/import/parse-cli'], disabled);
  }

  app.use('/api/import', importLimiter);
  app.use('/api/ai', aiLimiter);

  // Большие тела (накладные и фото тары): сначала проверяем сессию, потом читаем тело.
  // Иначе 80 МБ JSON парсились бы до авторизации.
  app.use('/api/import', requireAuth, express.json({ limit: '80mb' }));
  app.use('/api/packages', requireAuth, express.json({ limit: '8mb' }));
  // Остальные запросы — обычный лимит тела.
  app.use(express.json({ limit: '1mb' }));

  // /api/health — для watchdog деплоя: строго 200 и сразу, без запуска qodercli
  // (раньше spawn мог ждать до 10 с и «подвешивать» проверку готовности).
  app.get('/api/health', (_req, res) => {
    if (config.pilot) {
      res.json({ ok: true, service: 'mixmarkt-crm', environment: 'pilot', build: process.env.MIX_BUILD });
      return;
    }
    res.json({ ok: true, service: 'mixmarkt-crm' });
  });
  // версия qodercli видна снаружи: регрессии CLI ломают чтение фото в «Умном приходе».
  // Отдельная ручка и кэш 60 с: ожидание ответа CLI не блокирует проверку живости.
  app.get('/api/health/cli', (_req, res) => {
    void qoderCliVersion()
      .then((cli) => res.json({ ok: true, cli }))
      .catch(() => res.json({ ok: true, cli: null }));
  });
  // вход/выход и управление пользователями — свои проверки внутри роутера
  app.use('/api/auth', authRouter);
  // всё остальное API — только с действующей сессией
  app.use('/api', requireAuth);
  // значок валюты нужен и офису, и магазинам: сумма заказа видна обеим ролям
  app.get('/api/currency', wrap(async (_req, res) => {
    res.json(await currencySettings());
  }));
  // страница своего магазина — только для магазинных сотрудников
  app.use('/api/store', storeRouter);
  if (config.pilot) app.use('/api/receipts', receiptsRouter);
  if (config.pilot) app.use('/api/losses', lossesRouter);
  // офисные разделы: магазинному сотруднику закрыты (он видит только свою точку)
  app.use('/api/meta', requireOffice, metaRouter);
  app.use('/api/products', requireOffice, productsRouter);
  app.use('/api/stock', requireOffice, stockRouter);
  // тара: собственный учёт остатков и движений (отдельно от складской номенклатуры)
  app.use('/api/packages', requireOffice, packagesRouter);
  app.use('/api/waybills', requireOffice, waybillsRouter);
  app.use('/api/import', requireOffice, importRouter);
  // фоновая очередь «Умного прихода»: /api/import/jobs/*
  app.use('/api/import', requireOffice, importJobsRouter);
  // рецептуры новой модели: products + product_nodes + product_skus (только чтение)
  app.use('/api/recipes', requireOffice, recipesRouter);
  app.use('/api/dashboard', requireOffice, dashboardRouter);
  // торговые точки: справочник магазинов
  app.use('/api/points', requireOffice, pointsRouter);
  // поставщики и накладные, оцифрованные с фото (только чтение)
  app.use('/api/suppliers', requireOffice, suppliersRouter);
  // архив заказов магазинов по датам доставки
  if (config.pilot) app.use('/api/production',requireOffice,productionRouter);
  app.use('/api/orders', requireOffice, ordersRouter);
  // отчёты по продажам (отгрузкам) за период; себестоимость видит только офис
  app.use('/api/reports', requireOffice, reportsRouter);
  // журнал действий: кто, что и когда сделал
  app.use('/api/audit', requireOffice, auditRouter);
  // уведомления офиса и история изменений Google-таблицы
  app.use('/api/notifications', requireOffice, notificationsRouter);
  app.use('/api/sheet-changes', requireOffice, sheetChangesRouter);
  // браузерные push-уведомления офиса (Web Push)
  app.use('/api/push', requireOffice, pushRouter);
  // настройки CRM (транспорт GPT и т.п.) — только администратор;
  // правила сроков готовой продукции доступны и сотруднику офиса
  app.use('/api/settings', (req, res, next) => {
    if (req.path === '/finished-expiry') return requireOffice(req, res, next);
    return requireAdmin(req, res, next);
  }, settingsRouter);
  // подсказки ИИ (спросить — и подставить в поле): читают справочник, в базу не пишут
  app.use('/api/ai', requireOffice, aiRouter);
  // чат с Qoder: переписка и история диалогов, только администратор
  app.use('/api/qoder', requireAdmin, qoderRouter);

  app.use('/api', (_req, res) => res.status(404).json({ error: 'Не найдено' }));

  // прод: раздаём собранный клиент (если собран) — SPA-fallback на index.html
  const indexHtml = path.join(config.clientDir, 'index.html');
  if (fs.existsSync(indexHtml)) {
    app.use(express.static(config.clientDir));
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api')) return next();
      res.sendFile(indexHtml);
    });
  }

  app.use(errHandler);
  return app;
}
