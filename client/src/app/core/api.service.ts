import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams, HttpResponse } from '@angular/common/http';
import { Observable } from 'rxjs';
import * as M from './models';

@Injectable({ providedIn: 'root' })
export class ApiService {
  private http = inject(HttpClient);
  private base = '/api';

  // ---- meta ----
  units$(): Observable<M.Unit[]> { return this.http.get<M.Unit[]>(`${this.base}/meta/units`); }
  categories$(): Observable<{ id: number; name: string }[]> { return this.http.get<{ id: number; name: string }[]>(`${this.base}/meta/categories`); }
  /** Справочник категорий номенклатуры (управляется в настройках): имя + иконка и цвет для выбора. */
  categoriesDictionary$(): Observable<{ id: number; name: string; icon?: string; color?: string }[]> {
    return this.http.get<{ id: number; name: string; icon?: string; color?: string }[]>(`${this.base}/meta/categories-dictionary`);
  }

  // ---- products ----
  products$(params?: Record<string, string>): Observable<M.Product[]> {
    let hp = new HttpParams();
    Object.entries(params ?? {}).forEach(([k, v]) => (hp = hp.set(k, v)));
    return this.http.get<M.Product[]>(`${this.base}/products`, { params: hp });
  }
  createProduct(body: unknown): Observable<{ id: number }> {
    return this.http.post<{ id: number }>(`${this.base}/products`, body);
  }
  /** Одна позиция номенклатуры целиком (для модалки редактирования из других страниц). */
  product$(id: number): Observable<M.Product> {
    return this.http.get<M.Product>(`${this.base}/products/${id}`);
  }
  patchProduct(id: number, body: unknown): Observable<{ ok: boolean }> {
    return this.http.patch<{ ok: boolean }>(`${this.base}/products/${id}`, body);
  }
  deleteProduct(id: number): Observable<unknown> {
    return this.http.delete(`${this.base}/products/${id}`);
  }
  /** Где используется позиция: полуфабрикаты и техкарты. */
  productUsage$(id: number): Observable<M.ProductUsage> {
    return this.http.get<M.ProductUsage>(`${this.base}/products/${id}/usage`);
  }
  /** Поставщики позиции по накладным. */
  productSuppliers$(id: number): Observable<M.ProductSupplier[]> {
    return this.http.get<M.ProductSupplier[]>(`${this.base}/products/${id}/suppliers`);
  }

  // ---- stock ----
  stock$(): Observable<M.StockRow[]> { return this.http.get<M.StockRow[]>(`${this.base}/stock`); }
  /** Остатки тары. */
  packages$(): Observable<M.PackageStockRow[]> {
    return this.http.get<M.PackageStockRow[]>(`${this.base}/packages`);
  }
  /** Новая позиция тары. */
  createPackage$(body: { name: string; kind: string }): Observable<{ id: number; name: string; kind: string }> {
    return this.http.post<{ id: number; name: string; kind: string }>(`${this.base}/packages`, body);
  }
  /** Правка тары: название, вид и цена за штуку. */
  patchPackage$(id: number, body: { name?: string; kind?: string; price?: number }): Observable<{ ok: boolean }> {
    return this.http.patch<{ ok: boolean }>(`${this.base}/packages/${id}`, body);
  }
  /** Фото тары: base64 уже сжатого на клиенте изображения. */
  uploadPackagePhoto$(id: number, base64: string, mime: string): Observable<{ ok: boolean }> {
    return this.http.post<{ ok: boolean }>(`${this.base}/packages/${id}/photo`, { base64, mime });
  }
  deletePackagePhoto$(id: number): Observable<{ ok: boolean }> {
    return this.http.delete<{ ok: boolean }>(`${this.base}/packages/${id}/photo`);
  }
  /** URL фото тары (отдаётся с cookie-сессией); version сбрасывает кэш после замены. */
  packagePhotoUrl(id: number, version?: string | null): string {
    const v = version ? `?v=${encodeURIComponent(version)}` : '';
    return `${this.base}/packages/${id}/photo${v}`;
  }
  /** Удалить тару (только если не используется и без движений). */
  deletePackage$(id: number): Observable<{ ok: boolean }> {
    return this.http.delete<{ ok: boolean }>(`${this.base}/packages/${id}`);
  }
  /** Движения тары. */
  packageMovements$(params: { packageId?: number; limit?: number } = {}): Observable<M.PackageMovementRow[]> {
    let hp = new HttpParams();
    if (params.packageId != null) hp = hp.set('packageId', String(params.packageId));
    if (params.limit != null) hp = hp.set('limit', String(params.limit));
    return this.http.get<M.PackageMovementRow[]>(`${this.base}/packages/movements`, { params: hp });
  }
  /** Приход, списание или корректировка тары. */
  addPackageMovement$(body: {
    packageId: number;
    type: 'receipt' | 'writeoff' | 'adjustment';
    qty: number;
    unitCost?: number;
    comment?: string;
  }): Observable<{ ok: boolean }> {
    return this.http.post<{ ok: boolean }>(`${this.base}/packages/movements`, body);
  }

  /** Сроки годности по партиям прихода (FIFO): остаток раскладывается по накладным. */
  stockLots$(productId: number) {
    return this.http.get<M.StockLot[]>(`${this.base}/stock/lots`, { params: { productId } });
  }
  startCount$(productId: number) {
    return this.http.post<M.StockCount>(`${this.base}/stock/counts`, { productId });
  }
  confirmStockLots$(countId: number, parts: M.ReceiptPart[], reason: string) {
    return this.http.post<{lotIds: number[]}>(`${this.base}/stock/opening`, { countId, parts, reason });
  }
  lotAct$(body: object) {
    return this.http.post<{id: number; delta: number; value: number}>(`${this.base}/stock/lot-acts`, body);
  }

  stockNearExpiry$(limit = 200): Observable<M.NearExpiryRow[]> {
    return this.http.get<M.NearExpiryRow[]>(`${this.base}/stock/near-expiry`, { params: { limit: String(limit) } });
  }
  movements$(params: Record<string, string>): Observable<M.Movement[]> {
    let hp = new HttpParams();
    Object.entries(params).forEach(([k, v]) => (hp = hp.set(k, v)));
    return this.http.get<M.Movement[]>(`${this.base}/stock/movements`, { params: hp });
  }
  adjust(body: { productId: number; delta: number; comment?: string; expectedQty?: number }): Observable<unknown> {
    return this.http.post(`${this.base}/stock/adjustments`, body);
  }

  // ---- waybills ----
  waybills$(): Observable<M.WaybillShort[]> { return this.http.get<M.WaybillShort[]>(`${this.base}/waybills`); }
  waybill$(id: number): Observable<M.Waybill> { return this.http.get<M.Waybill>(`${this.base}/waybills/${id}`); }
  createWaybill(body: unknown): Observable<{ id: number }> {
    return this.http.post<{ id: number }>(`${this.base}/waybills`, body);
  }
  reverseWaybill$(id: number, reason?: string): Observable<{ ok: boolean; productsRecalculated: number }> {
    return this.http.post<{ ok: boolean; productsRecalculated: number }>(`${this.base}/waybills/${id}/reverse`, { reason });
  }

  // ---- импорт накладных из файлов (GPT) ----
  importParse$(body: {
    fileName?: string;
    mime?: string;
    base64?: string;
    files?: { fileName: string; mime: string; base64: string }[];
    /** true — сервер вернёт ещё и транскрипцию GPT, чтобы сверить разбор с фото */
    debug?: boolean;
  }): Observable<M.ImportParseResult> {
    return this.http.post<M.ImportParseResult>(`${this.base}/import/parse`, body);
  }
  importConfirm$(body: unknown): Observable<M.ImportConfirmResult> {
    return this.http.post<M.ImportConfirmResult>(`${this.base}/import/confirm`, body);
  }
  /** Разбор накладной агентами ИИ на сервере. */
  importParseCli$(body: {
    fileName?: string;
    mime?: string;
    base64?: string;
    files?: { fileName: string; mime: string; base64: string }[];
    /** true — сервер вернёт транскрипцию агента распознавания, чтобы сверить разбор с фото */
    debug?: boolean;
  }): Observable<M.ImportParseResult> {
    return this.http.post<M.ImportParseResult>(`${this.base}/import/parse-cli`, body);
  }

  // ---- фоновый «Умный приход» ----
  /** Отправить фото в очередь распознавания: ответ приходит сразу, разбор идёт на сервере. */
  importJobCreate$(files: { fileName: string; mime: string; base64: string }[]): Observable<{ id: number }> {
    return this.http.post<{ id: number }>(`${this.base}/import/jobs`, { files });
  }
  importJobs$(): Observable<M.ImportJobSummary[]> {
    return this.http.get<M.ImportJobSummary[]>(`${this.base}/import/jobs`);
  }
  importJob$(id: number): Observable<M.ImportJobDetail> {
    return this.http.get<M.ImportJobDetail>(`${this.base}/import/jobs/${id}`);
  }
  importJobConfirm$(id: number, body: unknown): Observable<M.ImportConfirmResult> {
    return this.http.post<M.ImportConfirmResult>(`${this.base}/import/jobs/${id}/confirm`, body);
  }
  importJobCancel$(id: number): Observable<{ ok: boolean }> {
    return this.http.post<{ ok: boolean }>(`${this.base}/import/jobs/${id}/cancel`, {});
  }
  importJobRetry$(id: number): Observable<{ ok: boolean }> {
    return this.http.post<{ ok: boolean }>(`${this.base}/import/jobs/${id}/retry`, {});
  }
  /** Распознать заново по уже загруженным фото: результат разбора сбрасывается. */
  importJobReparse$(id: number): Observable<{ ok: boolean }> {
    return this.http.post<{ ok: boolean }>(`${this.base}/import/jobs/${id}/reparse`, {});
  }

  productCatalogs$(): Observable<M.ProductCatalog[]> {
    return this.http.get<M.ProductCatalog[]>(`${this.base}/meta/product-catalogs`);
  }
  /** Рецептуры новой модели: products + product_nodes + product_skus (только чтение). */
  recipes$(): Observable<M.RecipesData> {
    return this.http.get<M.RecipesData>(`${this.base}/recipes`);
  }
  /** Сохранение рецептуры: поля, состав и SKU одной транзакцией. */
  saveRecipe(id: number, body: unknown): Observable<{ ok: boolean }> {
    return this.http.put<{ ok: boolean }>(`${this.base}/recipes/${id}`, body);
  }
  /** Фасовки (SKU) для ручного сопоставления строк Google-таблицы. */
  sheetSkus$(): Observable<{
    id: number; nodeName: string; title: string | null; qtyBase: number;
    available: boolean; price: number; unitCode: string; catalogName: string | null;
  }[]> {
    return this.http.get<{
      id: number; nodeName: string; title: string | null; qtyBase: number;
      available: boolean; price: number; unitCode: string; catalogName: string | null;
    }[]>(`${this.base}/recipes/skus`);
  }

  // ---- dashboard ----
  /** Панель и список сроков годности (expiryLimit — сколько строк nearExpiry вернуть). */
  dashboard$(params: Record<string, string> = {}): Observable<M.Dashboard> {
    let hp = new HttpParams();
    Object.entries(params).forEach(([k, v]) => hp = hp.set(k, v));
    return this.http.get<M.Dashboard>(`${this.base}/dashboard`, { params: hp });
  }

  // ---- точки продаж (справочник магазинов) ----
  points$(): Observable<M.PointCard[]> { return this.http.get<M.PointCard[]>(`${this.base}/points`); }
  point$(id: number): Observable<M.PointCard> { return this.http.get<M.PointCard>(`${this.base}/points/${id}`); }
  pointStats$(id: number): Observable<M.StoreStats> {
    return this.http.get<M.StoreStats>(`${this.base}/points/${id}/stats`);
  }
  createPoint(body: unknown): Observable<{ id: number }> { return this.http.post<{ id: number }>(`${this.base}/points`, body); }
  patchPoint(id: number, body: unknown): Observable<{ ok: boolean }> {
    return this.http.patch<{ ok: boolean }>(`${this.base}/points/${id}`, body);
  }
  deactivatePoint(id: number): Observable<{ ok: boolean }> {
    return this.http.post<{ ok: boolean }>(`${this.base}/points/${id}/deactivate`, {});
  }
  activatePoint(id: number): Observable<{ ok: boolean }> {
    return this.http.post<{ ok: boolean }>(`${this.base}/points/${id}/activate`, {});
  }
  deletePoint(id: number): Observable<{ ok: boolean }> {
    return this.http.delete<{ ok: boolean }>(`${this.base}/points/${id}`);
  }

  // ---- поставщики и накладные (только чтение) ----
  suppliers$(): Observable<M.SupplierCard[]> { return this.http.get<M.SupplierCard[]>(`${this.base}/suppliers`); }
  /** Кабинет закупок: KPI, поставщики, цены, словарь, инсайты. */
  /** Сравнение цен по поставщикам: только чтение проведённых накладных. */
  supplierPriceCompare$(params: { from: string; to: string; category?: string | null; minSuppliers?: number }): Observable<M.SupplierPriceCompare> {
    let hp = new HttpParams().set('from', params.from).set('to', params.to);
    if (params.category) hp = hp.set('category', params.category);
    if (params.minSuppliers != null) hp = hp.set('minSuppliers', String(params.minSuppliers));
    return this.http.get<M.SupplierPriceCompare>(`${this.base}/suppliers/price-compare`, { params: hp });
  }
  supplierAnalytics$(params: { from: string; to: string; kind: 'all' | M.SupplierKind }): Observable<M.SupplierAnalytics> {
    let hp = new HttpParams().set('from', params.from).set('to', params.to).set('kind', params.kind);
    return this.http.get<M.SupplierAnalytics>(`${this.base}/suppliers/analytics`, { params: hp });
  }
  supplierInvoice$(id: number): Observable<M.SupplierInvoiceDetail> {
    return this.http.get<M.SupplierInvoiceDetail>(`${this.base}/suppliers/invoices/${id}`);
  }

  // ---- страница своего магазина (магазинный сотрудник) ----
  myStore$(): Observable<M.MyStore> { return this.http.get<M.MyStore>(`${this.base}/store`); }
  /** Продукция производства для формы заказа магазина (только чтение). */
  storeOrderCatalog$(): Observable<M.OrderCatalogItem[]> {
    return this.http.get<M.OrderCatalogItem[]>(`${this.base}/store/order-catalog`);
  }
  /** Заказ магазина и окно приёма на выбранную дату (без даты — ближайшая открытая). */
  storeCurrentOrder$(date?: string): Observable<M.StoreOrderWindow> {
    return this.http.get<M.StoreOrderWindow>(`${this.base}/store/orders/current`, {
      params: date ? { date } : {},
    });
  }
  /** Сохранить или изменить заказ до срока приёма (только магазин). */
  saveStoreOrder$(body: { deliveryDate: string; comment: string; items: M.StoreOrderItem[];
    orderVersion?: string; removedUnavailable?: number[] }): Observable<M.StoreOrderWindow> {
    return this.http.put<M.StoreOrderWindow>(`${this.base}/store/orders/current`, body);
  }

  // ---- архив заказов магазинов (офис) ----
  orderArchive$(): Observable<M.OrderArchive> {
    return this.http.get<M.OrderArchive>(`${this.base}/orders/archive`);
  }
  /** Отчёт-отгрузка за дату доставки; storeId не указан — все магазины. priceMode=cost — по себестоимости. */
  orderReport$(
    date: string,
    storeId?: number,
    priceMode: 'sale' | 'cost' = 'sale',
    vatRate = 20,
    lang: 'ru' | 'en' | 'sr' = 'sr'
  ): Observable<M.OrderReport> {
    const params: Record<string, string> = { date };
    if (storeId !== undefined) params['storeId'] = String(storeId);
    if (priceMode === 'cost') params['price'] = 'cost';
    if (vatRate !== 20) params['vat'] = String(vatRate);
    if (lang !== 'sr') params['lang'] = lang;
    return this.http.get<M.OrderReport>(`${this.base}/orders/report`, { params });
  }
  /** Сохранить ручной порядок строк отчёта-отгрузки (офис): id фасовок в новом порядке. */
  reorderReportLines$(orderId: number, packagingIds: number[]): Observable<{ ok: boolean; packagingIds: number[] }> {
    return this.http.put<{ ok: boolean; packagingIds: number[] }>(`${this.base}/orders/report/order`, { orderId, packagingIds });
  }
  /** Документы даты в PDF: один документ — сам PDF, несколько — zip-архив. */
  downloadOrderReportFile$(
    date: string,
    storeId?: number,
    priceMode: 'sale' | 'cost' = 'sale',
    vatRate = 20,
    lang: 'ru' | 'en' | 'sr' = 'sr',
    sort?: { key: string; dir: 'asc' | 'desc' } | null,
    overrides?: Record<number, M.ReportOverride>
  ): Observable<HttpResponse<Blob>> {
    const params: Record<string, string> = { date };
    if (storeId !== undefined) params['storeId'] = String(storeId);
    if (priceMode === 'cost') params['price'] = 'cost';
    if (vatRate !== 20) params['vat'] = String(vatRate);
    if (lang !== 'sr') params['lang'] = lang;
    if (sort) {
      params['sort'] = sort.key;
      params['sortDir'] = sort.dir;
    }
    if (overrides && Object.keys(overrides).length) params['overrides'] = JSON.stringify(overrides);
    return this.http.get(`${this.base}/orders/report/pdf`, { params, responseType: 'blob', observe: 'response' });
  }
  /** Изменить количество упаковок позиции в заказе (офис) — строка заказа перезаписывается. */
  setReportLineQty$(orderId: number, packagingId: number, qty: number, orderVersion?: string): Observable<{ ok: boolean }> {
    return this.http.put<{ ok: boolean }>(`${this.base}/orders/report/line`, { orderId, packagingId, qty, orderVersion });
  }
  /** Правка выписанного документа (админ): количество упаковок, цена и себестоимость строк. */
  updateReportLines$(body: {
    date: string;
    storeId: number;
    reason: string;
    lines: { packagingId: number; packQty?: number; price?: number; cost?: number }[];
  }): Observable<{ ok: boolean; changed: number }> {
    return this.http.put<{ ok: boolean; changed: number }>(`${this.base}/orders/report/lines`, body);
  }

  /** Время фиксации документов и интервал обновления из Excel. */
  documentsSettings$(): Observable<M.DocumentsSettings> {
    return this.http.get<M.DocumentsSettings>(`${this.base}/settings/documents`);
  }
  saveDocumentsSettings$(body: M.DocumentsSettings): Observable<M.DocumentsSettings> {
    return this.http.put<M.DocumentsSettings>(`${this.base}/settings/documents`, body);
  }
  sheetSettings$(): Observable<M.SheetSettings> {
    return this.http.get<M.SheetSettings>(`${this.base}/settings/sheet`);
  }
  saveSheetSettings$(body: M.SheetSettings): Observable<M.SheetSettings> {
    return this.http.put<M.SheetSettings>(`${this.base}/settings/sheet`, body);
  }
  laborSettings$(): Observable<M.LaborSettings> {
    return this.http.get<M.LaborSettings>(`${this.base}/settings/labor`);
  }
  saveLaborSettings$(body: M.LaborSettings): Observable<M.LaborSettings> {
    return this.http.put<M.LaborSettings>(`${this.base}/settings/labor`, body);
  }
  overheadSettings$(): Observable<M.OverheadSettings> {
    return this.http.get<M.OverheadSettings>(`${this.base}/settings/overheads`);
  }
  saveOverheadSettings$(body: M.OverheadSettings): Observable<M.OverheadSettings> {
    return this.http.put<M.OverheadSettings>(`${this.base}/settings/overheads`, body);
  }

  /** Уведомления офиса и история изменений Google-таблицы. */
  notifications$(): Observable<M.NotificationsResponse> {
    return this.http.get<M.NotificationsResponse>(`${this.base}/notifications`);
  }
  readNotifications$(body: { all?: boolean; ids?: number[] }): Observable<{ ok: boolean }> {
    return this.http.post<{ ok: boolean }>(`${this.base}/notifications/read`, body);
  }
  /** Web Push: ключ VAPID, подписка браузера и проверочное уведомление. */
  pushKey$(): Observable<{ publicKey: string }> {
    return this.http.get<{ publicKey: string }>(`${this.base}/push/key`);
  }
  pushSubscribe$(subscription: M.PushSubscriptionJson): Observable<{ ok: boolean }> {
    return this.http.post<{ ok: boolean }>(`${this.base}/push/subscribe`, { subscription });
  }
  pushUnsubscribe$(endpoint: string): Observable<{ ok: boolean }> {
    return this.http.post<{ ok: boolean }>(`${this.base}/push/unsubscribe`, { endpoint });
  }
  pushTest$(): Observable<{ sent: number }> {
    return this.http.post<{ sent: number }>(`${this.base}/push/test`, {});
  }
  sheetChanges$(params: { from: string; to: string; q?: string; tab?: string; limit?: number }): Observable<M.SheetChangesResponse> {
    let hp = new HttpParams().set('from', params.from).set('to', params.to);
    if (params.q) hp = hp.set('q', params.q);
    if (params.tab) hp = hp.set('tab', params.tab);
    if (params.limit != null) hp = hp.set('limit', String(params.limit));
    return this.http.get<M.SheetChangesResponse>(`${this.base}/sheet-changes`, { params: hp });
  }

  // ---- отчёты по продажам (отгрузкам) за период (офис) ----
  /** Сводный отчёт за период в разрезе позиций, магазинов, каталогов или месяцев. */
  salesReport$(params: {
    from: string;
    to: string;
    by: M.SalesReportGroup;
    storeId?: number | null;
    catalogId?: number | null;
    /** true — досчитать итоги такого же предыдущего периода. */
    compare?: boolean;
  }): Observable<M.SalesReport> {
    let hp = new HttpParams().set('from', params.from).set('to', params.to).set('by', params.by);
    if (params.storeId != null) hp = hp.set('storeId', String(params.storeId));
    if (params.catalogId != null) hp = hp.set('catalogId', String(params.catalogId));
    if (params.compare) hp = hp.set('compare', '1');
    return this.http.get<M.SalesReport>(`${this.base}/reports/sales`, { params: hp });
  }

  /** Сводная статистика: итоги, сравнение с прошлым периодом и все разрезы. */
  /** Экономика производства: выручка − сырьё − труд − накладные расходы. */
  economicsReport$(from: string, to: string): Observable<M.EconomicsReport> {
    const hp = new HttpParams().set('from', from).set('to', to);
    return this.http.get<M.EconomicsReport>(`${this.base}/reports/economics`, { params: hp });
  }

  statisticsReport$(params: {
    from: string;
    to: string;
    storeId?: number | null;
    catalogId?: number | null;
    issuedOnly?: boolean;
  }): Observable<M.StatisticsReport> {
    let hp = new HttpParams().set('from', params.from).set('to', params.to);
    if (params.issuedOnly) hp = hp.set('issuedOnly','1');
    if (params.storeId != null) hp = hp.set('storeId', String(params.storeId));
    if (params.catalogId != null) hp = hp.set('catalogId', String(params.catalogId));
    return this.http.get<M.StatisticsReport>(`${this.base}/reports/statistics`, { params: hp });
  }

  /** Месячная выгрузка по номенклатуре в Excel — тот же расчёт, что «По позициям». */
  monthlyExport$(params: {
    from: string;
    to: string;
    storeId?: number | null;
    catalogId?: number | null;
  }): Observable<HttpResponse<Blob>> {
    let hp = new HttpParams().set('from', params.from).set('to', params.to);
    if (params.storeId != null) hp = hp.set('storeId', String(params.storeId));
    if (params.catalogId != null) hp = hp.set('catalogId', String(params.catalogId));
    return this.http.get(`${this.base}/reports/monthly-export`, {
      params: hp,
      responseType: 'blob',
      observe: 'response',
    });
  }

  /** Данные вкладки «Графики»: ряды, структуры, ABC/XYZ, склад, закупки, списания. */
  chartsReport$(params: {
    from: string;
    to: string;
    storeId?: number | null;
    catalogId?: number | null;
  }): Observable<M.ChartsReport> {
    let hp = new HttpParams().set('from', params.from).set('to', params.to);
    if (params.storeId != null) hp = hp.set('storeId', String(params.storeId));
    if (params.catalogId != null) hp = hp.set('catalogId', String(params.catalogId));
    return this.http.get<M.ChartsReport>(`${this.base}/reports/charts`, { params: hp });
  }

  /** Труд по рецептурам: человеко-часы и стоимость по средней зарплате. */
  laborReport$(params: {
    from: string;
    to: string;
    storeId?: number | null;
    catalogId?: number | null;
  }): Observable<M.LaborReport> {
    let hp = new HttpParams().set('from', params.from).set('to', params.to);
    if (params.storeId != null) hp = hp.set('storeId', String(params.storeId));
    if (params.catalogId != null) hp = hp.set('catalogId', String(params.catalogId));
    return this.http.get<M.LaborReport>(`${this.base}/reports/labor`, { params: hp });
  }

  /** Те же числа, что на вкладке «Графики», листом на группу графиков + методика. */
  chartsExport$(params: {
    from: string;
    to: string;
    storeId?: number | null;
    catalogId?: number | null;
  }): Observable<HttpResponse<Blob>> {
    let hp = new HttpParams().set('from', params.from).set('to', params.to);
    if (params.storeId != null) hp = hp.set('storeId', String(params.storeId));
    if (params.catalogId != null) hp = hp.set('catalogId', String(params.catalogId));
    return this.http.get(`${this.base}/reports/charts-export`, {
      params: hp,
      responseType: 'blob',
      observe: 'response',
    });
  }

  /** Исправить цену и/или себестоимость фасовок из отчёта (офис). */
  fixSkuPrices$(
    items: { packagingId: number; price?: number; costPrice?: number }[]
  ): Observable<{ ok: boolean; updated: number }> {
    return this.http.patch<{ ok: boolean; updated: number }>(`${this.base}/reports/skus`, { items });
  }

  // ---- ручное списание склада по доставке (офис) ----
  /** Статус списаний на дату доставки. */
  deliveryWriteoffStatus$(date: string): Observable<{ date: string; records: M.DeliveryWriteoffRecord[] }> {
    return this.http.get<{ date: string; records: M.DeliveryWriteoffRecord[] }>(
      `${this.base}/orders/delivery-writeoff/status`,
      { params: { date } }
    );
  }
  /** Предпросмотр: какое сырьё уйдёт со склада по заказам даты (storeId — только один магазин). */
  deliveryWriteoffPreview$(date: string, storeId?: number | null): Observable<M.DeliveryWriteoffPreview> {
    const params: Record<string, string> = { date };
    if (storeId != null) params['storeId'] = String(storeId);
    return this.http.get<M.DeliveryWriteoffPreview>(`${this.base}/orders/delivery-writeoff/preview`, { params });
  }
  /** Провести ручное списание склада по доставке. */
  deliveryWriteoff$(date: string, storeId: number | null, commandKey: string, version?: string): Observable<M.DeliveryWriteoffResult> {
    return this.http.post<M.DeliveryWriteoffResult>(`${this.base}/orders/delivery-writeoff`, {
      date,
      storeId: storeId ?? null,
      version,
    }, { headers: { 'Idempotency-Key': commandKey } });
  }

  /** История заказов своего магазина (только магазин). */
  myOrderArchive$(): Observable<M.OrderArchive> {
    return this.http.get<M.OrderArchive>(`${this.base}/store/orders/archive`);
  }
  /** Отчёт-отгрузка своего магазина за дату доставки (только магазин). */
  myOrderReport$(date: string): Observable<M.OrderReport> {
    return this.http.get<M.OrderReport>(`${this.base}/store/orders/report`, { params: { date } });
  }
  /** Своя Otpremnica за дату файлом PDF: один документ, имя из Content-Disposition. */
  myOrderReportPdf$(date: string, overrides?: Record<number, M.ReportOverride>): Observable<HttpResponse<Blob>> {
    const params: Record<string, string> = { date };
    if (overrides && Object.keys(overrides).length) params['overrides'] = JSON.stringify(overrides);
    return this.http.get(`${this.base}/store/orders/report/pdf`, { params, responseType: 'blob', observe: 'response' });
  }

  // ---- журнал действий (кто, что, когда) ----
  audit$(params: Record<string, string> = {}): Observable<M.AuditPage> {
    let hp = new HttpParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== '' && v !== null && v !== undefined) hp = hp.set(k, v);
    });
    return this.http.get<M.AuditPage>(`${this.base}/audit`, { params: hp });
  }

  // ---- настройки CRM (только админ) ----
  settings$(): Observable<M.AppSettings> { return this.http.get<M.AppSettings>(`${this.base}/settings`); }
  /** Значок валюты нужен всем ролям: суммы есть и в заказе магазина. */
  loadCurrency$(): Observable<M.CurrencySettings> { return this.http.get<M.CurrencySettings>(`${this.base}/currency`); }
  saveCurrency$(symbol: string): Observable<M.CurrencySettings> {
    return this.http.put<M.CurrencySettings>(`${this.base}/settings/currency`, { symbol });
  }
  saveGptSettings$(body: M.GptSettings): Observable<{ ok: boolean; gpt: M.GptSettings }> {
    return this.http.patch<{ ok: boolean; gpt: M.GptSettings }>(`${this.base}/settings/gpt`, body);
  }
  testGpt$(): Observable<M.GptTestResult> { return this.http.post<M.GptTestResult>(`${this.base}/settings/gpt/test`, {}); }

  // ---- чат с Qoder (только админ): свои диалоги у каждого пользователя ----
  qoderDialogs$(): Observable<M.QoderDialog[]> { return this.http.get<M.QoderDialog[]>(`${this.base}/qoder/dialogs`); }
  qoderDialog$(id: number): Observable<M.QoderDialogFull> {
    return this.http.get<M.QoderDialogFull>(`${this.base}/qoder/dialogs/${id}`);
  }
  createQoderDialog$(): Observable<M.QoderDialog> {
    return this.http.post<M.QoderDialog>(`${this.base}/qoder/dialogs`, {});
  }
  deleteQoderDialog$(id: number): Observable<{ ok: boolean }> {
    return this.http.delete<{ ok: boolean }>(`${this.base}/qoder/dialogs/${id}`);
  }
  /** Сообщение в диалог: сервер запускает фоновую задачу агента и сразу возвращает её id. */
  sendQoderMessage$(id: number, text: string): Observable<M.QoderJobStart> {
    return this.http.post<M.QoderJobStart>(`${this.base}/qoder/dialogs/${id}/messages`, { text });
  }
  qoderJob$(jobId: string): Observable<M.QoderJob> {
    return this.http.get<M.QoderJob>(`${this.base}/qoder/jobs/${jobId}`);
  }
  qoderDialogJob$(id: number): Observable<M.QoderDialogJob> {
    return this.http.get<M.QoderDialogJob>(`${this.base}/qoder/dialogs/${id}/job`);
  }
  approveQoder$(jobId: string, approvalId: string, decision: M.QoderApprovalDecision): Observable<M.QoderJob> {
    return this.http.post<M.QoderJob>(`${this.base}/qoder/jobs/${jobId}/approvals/${approvalId}`, { decision });
  }
  cancelQoderJob$(jobId: string): Observable<M.QoderJob> {
    return this.http.post<M.QoderJob>(`${this.base}/qoder/jobs/${jobId}/cancel`, {});
  }

  deliveryCalendar$(): Observable<M.DeliveryCalendar> {
    return this.http.get<M.DeliveryCalendar>(`${this.base}/settings/delivery-calendar`);
  }
  setDeliveryDate$(date: string, enabled: boolean): Observable<{ date: string; enabled: boolean }> {
    return this.http.put<{ date: string; enabled: boolean }>(`${this.base}/settings/delivery-calendar/${date}`, { enabled });
  }
  /** Магазины, которым разрешён заказ на дату (порядок списка сохраняется); null — снять ограничение. */
  saveDeliveryStores$(date: string, storeIds: number[] | null): Observable<{ date: string; storeIds: number[] | null }> {
    return this.http.put<{ date: string; storeIds: number[] | null }>(`${this.base}/settings/delivery-calendar/${date}/stores`, { storeIds });
  }
  /** Правило повторов из справочника периодов: дат в расписании оно не оставляет. */
  deliveryRule$(): Observable<M.DeliveryRule> {
    return this.http.get<M.DeliveryRule>(`${this.base}/settings/delivery-rule`);
  }
  saveDeliveryRule$(body: M.DeliveryRule): Observable<{ ok: boolean; rule: M.DeliveryRule }> {
    return this.http.patch<{ ok: boolean; rule: M.DeliveryRule }>(`${this.base}/settings/delivery-rule`, body);
  }
  /** Срок приёма заказа магазина: часы до конца дня доставки. */
  deliveryCutoff$(): Observable<M.DeliveryCutoff> {
    return this.http.get<M.DeliveryCutoff>(`${this.base}/settings/delivery-cutoff`);
  }
  saveDeliveryCutoff$(body: M.DeliveryCutoff): Observable<M.DeliveryCutoff> {
    return this.http.put<M.DeliveryCutoff>(`${this.base}/settings/delivery-cutoff`, body);
  }
  /** Реквизиты производства — только офис: они печатаются в отгрузках. */
  productionSettings$(): Observable<M.ProductionSettings> {
    return this.http.get<M.ProductionSettings>(`${this.base}/settings/production`);
  }
  saveProductionSettings$(body: M.ProductionSettings): Observable<M.ProductionSettings> {
    return this.http.put<M.ProductionSettings>(`${this.base}/settings/production`, body);
  }
  /** Правила сроков годности готовой продукции: окно предупреждения, минимальный срок при отгрузке, включительность даты. */
  finishedExpirySettings$(): Observable<M.FinishedExpirySettings> {
    return this.http.get<M.FinishedExpirySettings>(`${this.base}/settings/finished-expiry`);
  }
  saveFinishedExpirySettings$(body: M.FinishedExpirySettings): Observable<M.FinishedExpirySettings> {
    return this.http.put<M.FinishedExpirySettings>(`${this.base}/settings/finished-expiry`, body);
  }

  // ---- категории сырья (в настройках, только админ) ----
  rawCategories$(): Observable<M.RawCategory[]> { return this.http.get<M.RawCategory[]>(`${this.base}/settings/raw-categories`); }
  createRawCategory$(name: string, icon = '', color = ''): Observable<{ id: number; name: string }> {
    return this.http.post<{ id: number; name: string }>(`${this.base}/settings/raw-categories`, { name, icon, color });
  }
  updateRawCategory$(id: number, patch: { name?: string; icon?: string; color?: string }): Observable<{ ok: boolean }> {
    return this.http.patch<{ ok: boolean }>(`${this.base}/settings/raw-categories/${id}`, patch);
  }
  deleteRawCategory$(id: number): Observable<{ ok: boolean }> {
    return this.http.delete<{ ok: boolean }>(`${this.base}/settings/raw-categories/${id}`);
  }
  reorderRawCategories$(ids: number[]): Observable<{ ok: boolean }> {
    return this.http.put<{ ok: boolean }>(`${this.base}/settings/raw-categories/order`, { ids });
  }
  allRawProducts$(): Observable<M.RawProductRef[]> {
    return this.http.get<M.RawProductRef[]>(`${this.base}/settings/raw-products-all`);
  }

  // ---- каталог продукции (в настройках, только админ) ----
  productCatalogList$(): Observable<M.ProductCatalog[]> {
    return this.http.get<M.ProductCatalog[]>(`${this.base}/settings/product-catalogs`);
  }
  createProductCatalog$(name: string, icon = '', color = ''): Observable<M.ProductCatalog> {
    return this.http.post<M.ProductCatalog>(`${this.base}/settings/product-catalogs`, { name, icon, color });
  }
  reorderProductCatalogs$(ids: number[]): Observable<{ ok: boolean }> {
    return this.http.put<{ ok: boolean }>(`${this.base}/settings/product-catalogs/order`, { ids });
  }
  updateProductCatalog$(id: number, patch: { name?: string; icon?: string; color?: string }): Observable<{ ok: boolean }> {
    return this.http.patch<{ ok: boolean }>(`${this.base}/settings/product-catalogs/${id}`, patch);
  }
  deleteProductCatalog$(id: number): Observable<{ ok: boolean }> {
    return this.http.delete<{ ok: boolean }>(`${this.base}/settings/product-catalogs/${id}`);
  }

  // ---- синхронизация Excel: сохранённая Google-таблица и её обновление из Google ----
  googleSheet$(): Observable<M.GoogleSheet | null> {
    return this.http.get<M.GoogleSheet | null>(`${this.base}/settings/google-sheet`);
  }
  syncGoogleSheet$(): Observable<M.GoogleSheet> {
    return this.http.post<M.GoogleSheet>(`${this.base}/settings/google-sheet/sync`, {});
  }
  /** Импорт истории заказов магазинов из сохранённых листов в архив заказов. */
  compareOrders$(date: string, token?: string): Observable<M.OrderHistoryResult> {
    return this.http.post<M.OrderHistoryResult>(`${this.base}/orders/history`, { date, token });
  }

  orderConflicts$(): Observable<M.OrderConflict[]> {
    return this.http.get<M.OrderConflict[]>(`${this.base}/orders/history/conflicts`);
  }

  keepOrder$(id: string, reason: string, version:string) {
    return this.http.post(`${this.base}/orders/history/conflicts/${id}/keep`, { reason, version });
  }

  syncOrderHistory$(): Observable<M.OrderHistoryResult> {
    return this.http.post<M.OrderHistoryResult>(`${this.base}/settings/google-sheet/order-history`, {});
  }
  /** Ручное сопоставление строки листа с фасовкой; packagingId = null — снять. */
  linkGoogleSheetRow$(tab: string, row: number, packagingId: number | null): Observable<{ ok: boolean; link: { id: number; name: string; rowName: string } | null }> {
    return this.http.post<{ ok: boolean; link: { id: number; name: string; rowName: string } | null }>(
      `${this.base}/settings/google-sheet/link`, { tab, row, packagingId });
  }

  labelsManifest$(): Observable<M.LabelManifest> {
    return this.http.get<M.LabelManifest>('/labels/labels.json');
  }

  // ---- подсказки ИИ: спросить значение, подставить в поле (сохраняет человек) ----
  askCoefficient$(body: {
    sourceType?: 'raw' | 'semi';
    /** Сохранённая позиция: сервер сам возьмёт её карточку из базы. */
    refId?: number;
    /** Ещё не сохранённая позиция: описываем её сами. */
    name?: string;
    unitCode?: string | null;
    context?: string | null;
    field: 'gPerPcs' | 'mlPerPcs' | 'gPerMl';
  }): Observable<M.AiCoefficient> {
    return this.http.post<M.AiCoefficient>(`${this.base}/ai/coefficient`, body);
  }

  /** Сразу три коэффициента одним запросом (один процесс ИИ вместо трёх). */
  askCoefficients$(body: {
    sourceType?: 'raw' | 'semi';
    refId?: number;
    name?: string;
    unitCode?: string | null;
    context?: string | null;
  }): Observable<{ results: (M.AiCoefficient & { field: 'gPerPcs' | 'mlPerPcs' | 'gPerMl'; unit: string })[] }> {
    return this.http.post<{ results: (M.AiCoefficient & { field: 'gPerPcs' | 'mlPerPcs' | 'gPerMl'; unit: string })[] }>(
      `${this.base}/ai/coefficients`, body);
  }
}
