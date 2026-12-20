/**
 * Проверка сроков годности и карантина готовой продукции.
 *
 * Создаёт уведомления офиса (kind='expiry') по трём категориям: просрочено,
 * скоро истекает, карантин. Повторный запуск при том же состоянии не плодит
 * дубли: подпись состояния хранится в pilot_expiry_notices.
 */
import { config } from '../config';
import { tx } from '../db';
import { logger } from './logger';
import { sendPushToOffice, type PushPayload } from './push';

export type ExpiryNoticeKey = 'expired' | 'soon' | 'quarantine';

export interface ExpiryCheckResult {
  created: { key: ExpiryNoticeKey; id: number; title: string; link: string }[];
  counts: { expired: number; soon: number; quarantine: number };
  notified: number;
}

interface BalanceRow {
  batchId: number;
  name: string | null;
  expiresOn: string;
  expiryDays: number;
  expiryStatus: string;
  held: boolean;
  centralFrozen: number;
  storeFrozen: number;
  storeQuarantined: number;
  storeUnresolved: number;
}

function listBody(lines: string[], total: number): string {
  const shown = lines.slice(0, 5);
  const more = total - shown.length;
  return shown.join('\n') + (more > 0 ? `\n; ещё ${more}` : '');
}

export async function runFinishedExpiryCheck(): Promise<ExpiryCheckResult> {
  const pushes: PushPayload[] = [];
  const result = await tx(async (c) => {
    await c.query('select pg_advisory_xact_lock(71013, 1)');
    const { rows } = await c.query<BalanceRow>(`
      select f.batch_id::int as "batchId", f.name,
        f.expires_on::text as "expiresOn", f.expiry_days::int as "expiryDays",
        f.expiry_status as "expiryStatus", f.held,
        f.central_frozen::float8 as "centralFrozen",
        f.store_frozen::int as "storeFrozen",
        f.store_quarantined::int as "storeQuarantined",
        f.store_unresolved::int as "storeUnresolved"
      from pilot_finished_balances f
      order by f.batch_id asc`);
    const expired = rows.filter((r) => r.expiryStatus === 'expired');
    const soon = rows.filter((r) => r.expiryStatus === 'soon');
    const quarantine = rows.filter(
      (r) => r.held || r.centralFrozen > 0 || r.storeFrozen > 0
        || r.storeQuarantined + r.storeUnresolved > 0
    );
    const categories: {
      key: ExpiryNoticeKey;
      rows: BalanceRow[];
      link: string;
      title: string;
      body: string;
      signature: string;
    }[] = [];

    const expiryRows = (list: BalanceRow[]) =>
      list.map((r) => ({ batchId: r.batchId, expiresOn: r.expiresOn }));
    categories.push({
      key: 'expired',
      rows: expired,
      link: '/stock?tab=finished&status=expired',
      title: `Просрочена готовая продукция: ${expired.length}`,
      body: listBody(
        expired.map((r) => `№${r.batchId} ${r.name ?? ''} — годен до ${r.expiresOn}`),
        expired.length
      ),
      signature: JSON.stringify(expiryRows(expired)),
    });
    categories.push({
      key: 'soon',
      rows: soon,
      link: '/stock?tab=finished&status=soon',
      title: `Истекает срок готовой продукции: ${soon.length}`,
      body: listBody(
        soon.map((r) => `№${r.batchId} ${r.name ?? ''} — годен до ${r.expiresOn}`),
        soon.length
      ),
      signature: JSON.stringify(expiryRows(soon)),
    });
    categories.push({
      key: 'quarantine',
      rows: quarantine,
      link: '/stock?tab=finished&status=quarantine',
      title: `Готовая продукция в карантине: ${quarantine.length}`,
      body: listBody(
        quarantine.map((r) => `№${r.batchId} ${r.name ?? ''}`),
        quarantine.length
      ),
      signature: JSON.stringify(quarantine.map((r) => ({
        batchId: r.batchId, held: r.held, centralFrozen: r.centralFrozen,
        storeFrozen: r.storeFrozen, storeQuarantined: r.storeQuarantined,
        storeUnresolved: r.storeUnresolved,
      }))),
    });

    const created: ExpiryCheckResult['created'] = [];
    for (const cat of categories) {
      if (!cat.rows.length) {
        await c.query('delete from pilot_expiry_notices where notice_key = $1', [cat.key]);
        continue;
      }
      const { rows: [old] } = await c.query<{ signature: string }>(
        'select signature from pilot_expiry_notices where notice_key = $1', [cat.key]);
      if (old && old.signature === cat.signature) continue;
      const { rows: [inserted] } = await c.query<{ id: string }>(
        `insert into notifications (kind, title, body, link) values ('expiry', $1, $2, $3)
         returning id`,
        [cat.title, cat.body, cat.link]);
      const id = Number(inserted.id);
      await c.query(
        `insert into pilot_expiry_notices (notice_key, signature, notified_at)
         values ($1, $2, now())
         on conflict (notice_key) do update
           set signature = excluded.signature, notified_at = now()`,
        [cat.key, cat.signature]);
      created.push({ key: cat.key, id, title: cat.title, link: cat.link });
      pushes.push({ id, title: cat.title, body: cat.body, url: cat.link, kind: 'expiry' });
    }
    return {
      created,
      counts: { expired: expired.length, soon: soon.length, quarantine: quarantine.length },
      notified: created.length,
    };
  });
  if (config.jobs.push) {
    for (const payload of pushes) {
      // Push не должен задерживать проверку и не роняет фоновую задачу.
      void sendPushToOffice(payload).catch((err: unknown) => {
        logger.error({ err }, '[push] рассылка уведомления о сроках не удалась');
      });
    }
  }
  return result;
}

export function startExpiryWatcher(): void {
  const run = (): void => {
    void runFinishedExpiryCheck().catch((err: unknown) => {
      logger.error({ err }, '[expiry] проверка сроков готовой продукции не удалась');
    });
  };
  run();
  const timer = setInterval(run, 15 * 60 * 1000);
  timer.unref();
}
