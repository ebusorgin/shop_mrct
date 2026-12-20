const host = location.hostname;

/** Учебный стенд: метка «ТЕСТ», отключённые внешние интеграции и учебные подписи. */
export const isPilot = host === 'mixpilot.localhost' || host === 'test.mix.severomorets.com';

/** Партионный учёт и новые складские разделы: стенд и основной прод (BATCH_ACCOUNTING). */
export const isBatch = isPilot || host === 'mix.severomorets.com';
