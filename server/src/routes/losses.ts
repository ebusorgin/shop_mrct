import { Router } from 'express';
import { ApiError, reqInt, wrap } from '../http';
import { requireStore } from '../services/auth';
import { accountingAccess } from '../services/accounting-guards';
import {
  approveCount, countById, counts, holdStock, lossEvents, recallsList, recallSeries,
  releaseRecall, releaseStock, returnStock, startCount, stockRows, submitCount, writeoffStock,
} from '../services/losses';

export const lossesRouter = Router();
const approve = accountingAccess('approveLoss');

lossesRouter.get('/', wrap(async (req, res) => {
  res.json(await stockRows(req.user!.storeId));
}));

lossesRouter.get('/events', wrap(async (req, res) => {
  const allocationId = req.query.allocationId == null ? null : Number(req.query.allocationId);
  if (allocationId != null && (!Number.isSafeInteger(allocationId) || allocationId <= 0))
    throw new ApiError(400, 'Неверный номер поставки');
  res.json(await lossEvents(req.user!.storeId, allocationId));
}));

lossesRouter.get('/recalls', wrap(async (req, res) => {
  if (req.user!.storeId != null) throw new ApiError(403, 'Доступно только сотрудникам офиса');
  res.json(await recallsList());
}));

lossesRouter.post('/hold', wrap(async (req, res) => {
  res.json(await holdStock(req.body ?? {}, req.user!));
}));

lossesRouter.post('/release', approve, wrap(async (req, res) => {
  res.json(await releaseStock(req.body ?? {}, req.user!));
}));

lossesRouter.post('/writeoff', approve, wrap(async (req, res) => {
  res.json(await writeoffStock(req.body ?? {}, req.user!));
}));

lossesRouter.post('/return', approve, wrap(async (req, res) => {
  res.json(await returnStock(req.body ?? {}, req.user!));
}));

lossesRouter.post('/recall', approve, wrap(async (req, res) => {
  res.json(await recallSeries(req.body ?? {}, req.user!));
}));

lossesRouter.post('/recall/release', approve, wrap(async (req, res) => {
  res.json(await releaseRecall(req.body ?? {}, req.user!));
}));

lossesRouter.get('/counts', wrap(async (req, res) => {
  const filter = req.query.storeId == null ? null : Number(req.query.storeId);
  if (filter != null && (!Number.isSafeInteger(filter) || filter <= 0)) throw new ApiError(400, 'Неверная точка');
  res.json(await counts(req.user!, filter));
}));

lossesRouter.get('/counts/:id', wrap(async (req, res) => {
  res.json(await countById(req.user!, reqInt(req.params, 'id')));
}));

lossesRouter.post('/counts', requireStore, wrap(async (req, res) => {
  res.json(await startCount(req.body ?? {}, req.user!));
}));

lossesRouter.post('/counts/submit', requireStore, wrap(async (req, res) => {
  res.json(await submitCount(req.body ?? {}, req.user!));
}));

lossesRouter.post('/counts/approve', approve, wrap(async (req, res) => {
  res.json(await approveCount(req.body ?? {}, req.user!));
}));
