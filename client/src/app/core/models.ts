export interface Unit {
  id: number;
  code: string;
  name: string;
  dimension: 'mass' | 'volume' | 'count';
  baseFactor: number;
}

export interface Product {
  id: number;
  name: string;
  /** Альтернативные названия для накладных и поиска (без учёта регистра). */
  aliases?: string[];
  categoryId: number;
  /** Имя категории — только для отображения, приходит join-ом из справочника. */
  categoryName: string;
  unitId: number;
  unitCode: string;
  dimension: string;
  baseFactor: number;
  minStock: number;
  active: boolean;
  /** Срок годности в днях (null = не задан). */
  shelfLifeDays: number | null;
  /** Парные коэффициенты пересчёта между размерностями (null = связь не задана). */
  gPerPcs: number | null;
  mlPerPcs: number | null;
  gPerMl: number | null;
  stockQty: number;
  avgCost: number;
}

/** Где используется складская позиция: строка состава полуфабриката или техкарты. */
export interface ProductUsageSemi {
  id: number;
  name: string;
  qty: number;
  yieldPct: number | null;
  unitCode: string;
  outQty: number;
  outUnitCode: string;
}
export interface ProductUsageCard {
  id: number;
  name: string;
  qty: number;
  unitCode: string;
  portionQty: number;
  portionUnitCode: string;
}
export interface ProductUsage {
  semis: ProductUsageSemi[];
  cards: ProductUsageCard[];
}
/** Поставщик позиции по накладным: число поставок, последняя дата и цена за базовую единицу. */
export interface ProductSupplier {
  supplier: string;
  deliveries: number;
  lastDate: string;
  lastPrice: number;
  unitCode: string;
}

export interface StockRow {
  uncovered?: number;
  hasLots?: boolean;
  productId: number;
  name: string;
  categoryId: number;
  categoryName: string;
  unitCode: string;
  qty: number;
  avgCost: number;
  minStock: number;
  low: boolean;
}

export type ReceiptPart = {
  qty: number | null;
  price: number | null;
  receivedOn?: string;
  supplierBatch?: string;
  expiresOn?: string;
  noExpiry?: boolean;
  held?: boolean;
};
export type LotEntry = ReceiptPart & { parts?: ReceiptPart[] };
export interface StockLot {
  id: number;
  receivedOn: string;
  expiresOn: string | null;
  expirySource: string;
  supplierBatch: string | null;
  qty: number;
  qtyLeft: number;
  unitCost: number;
  held: boolean;
  reserved: number;
  docType: string;
  docId: number;
  location: string;
  status: string;
  waybillNumber: string | null;
  supplier: string | null;
  blocked: string | null;
  acts: { id: number; kind: string; reason: string; qty: number; unitCost: number; at: string }[];
}
export interface StockCount {
  id: number;
  cutoff: string;
  qty: number;
  value: number;
  today: string;
}

export interface Movement {
  lotId?: number | null;
  id: number;
  productId: number;
  productName: string;
  unitCode: string;
  type: 'receipt' | 'writeoff' | 'adjustment';
  qty: number;
  unitCost: number;
  docType: string | null;
  docId: number | null;
  comment: string | null;
  created_at: string;
  /** Кто сделал движение (логин); null — система/старые записи. */
  userLogin?: string | null;
  /** ФИО автора движения (без ФИО — логин). */
  userName?: string | null;
}

export interface WaybillShort {
  id: number;
  number: string;
  supplier: string;
  docDate: string;
  itemsCount: number;
  total: number;
  hasFile?: boolean;
  /** Число дополнительных листов фото. */
  extraCount?: number;
  status?: 'posted' | 'reversed';
  /** Кто принял накладную на склад и когда. */
  acceptedLogin?: string | null;
  acceptedName?: string | null;
  acceptedAt?: string | null;
  /** Кто отменил приход и когда (только для отменённых). */
  reversedLogin?: string | null;
  reversedName?: string | null;
  reversedAt?: string | null;
}

/** Результат GPT-разбора файла накладной (одна строка документа). */
export interface ImportItem {
  rawName: string;
  /** количество уже в базовых единицах (г/мл/шт) */
  qty: number | null;
  unitId: number | null;
  /** как напечатано в документе («kg», 50) — для сверки с базовыми цифрами */
  docUnitPrinted?: string | null;
  docQtyPrinted?: number | null;
  /** печатная цена за напечатанную единицу документа (195,00 за «kom») — редактируется из накладной */
  docPricePrinted?: number | null;
  /** qty/единица пересчитаны по решению GPT «в чём класть» (упаковки -> г/мл), а не как напечатано */
  qtyForecast?: boolean;
  /** сомнение GPT по строке — карточка подсвечивается, чтобы человек посмотрел фото */
  doubt?: string | null;
  /** замечания именно по этой строке (пересчёт по фасовке, единица и т. п.) — показываются в её карточке */
  warnings?: string[];
  /** цена за базовую единицу — производная от денег строки (сумма ÷ количество), не вводится вручную */
  price: number | null;
  /** Ставка PDV, % (5/10/20) или null. */
  vatRate: number | null;
  /** Ставка PDV прочитана неуверенно — проверить по фото. */
  vatSuspect?: boolean;
  /** Ставку не напечатали в документе — вывели по итогам/товару, проверить. */
  vatInferred?: boolean;
  /** Деньги строки — якорь: цена за базовую единицу считается из них, а не вводится. */
  lineSum: number | null;
  /** Сумма напечатана в документе; если false — это Кол × Цена, и подпись в карточке другая. */
  lineSumPrinted?: boolean;
  /** Шифра/артикул поставщика (METRO Šifra) — по ней скидка POPUST находит свою строку. */
  supplierCode?: string | null;
  /** Как строка считалась при разборе — уходит обратно при приёме в словарь поставщика. */
  countAs?: 'contents' | 'pieces' | null;
  packQty?: number | null;
  packUnit?: string | null;
  baseUnit?: string | null;
  /** Строка проверена ранее этим поставщиком (шифра/словарь) — повторно не проверяем. */
  trusted?: boolean;
  /** Сумма строки с PDV, как напечатана — по ней выводится ставка, если колонки ставки нет. */
  docLineGross?: number | null;
  /** Скидка на этот товар из отдельной строки POPUST — уже вычтена из lineSum и цены. */
  rowDiscount?: {
    name: string;
    amount: number;
    amountGross: number | null;
    percent: number | null;
    vatRate: number | null;
    reason: string | null;
  } | null;
  match: { productId: number; name: string; unitCode: string; via: 'name' | 'alias' | 'llm' | 'lexicon' | 'code' | 'memory' } | null;
  candidates: { productId: number; name: string; sim: number }[];
  newHint: { name: string; categoryId: number } | null;
}

export interface ImportParseResult {
  storedFile: string;
  fileName: string;
  /** Дополнительные листы/дубли фото пакета (store-имена и исходные названия). */
  extraFiles?: { stored: string; name: string }[];
  model: string;
  doc: {
    number: string | null;
    supplier: string | null;
    date: string | null;
    supplierPib: string | null;
    currency: string | null;
    /** Сумма без PDV («Вредност»). */
    totalSum: number | null;
    /** Сумма НДС («ПДВ»). */
    totalVat: number | null;
    /** К оплате с НДС («Наплата»). */
    totalGross: number | null;
  };
  items: ImportItem[];
  /** Что проверить: спорные строки и расхождения контрольных сумм. */
  warnings: string[];
  /** Что разбор уточнил сам — справка, а не требование действовать. */
  corrections: string[];
  /** Сырая транскрипция GPT — приходит только при debug-разборе, для сверки с фото. */
  transcript?: string;
  /** Скидки и служебные начисления, посчитанные отдельно от товаров (на склад не приходовываются). */
  serviceLines?: ServiceLine[];
  /** Отдельный блок скидок из разбора GPT: подтверждённая сумма + роспись по скидкам. */
  discounts?: DiscountBlock;
}

/** Одна скидка/акция из блока discounts (не товарная строка). */
export interface ImportDiscount {
  name: string;
  /** Товар, к которому относится скидка, если связь однозначна. */
  productName: string | null;
  discountKind: 'line' | 'percent' | 'promotion' | 'unknown';
  /** Сумма скидки положительным числом; null — не напечатана/не вычислилась. */
  amount: number | null;
  percent: number | null;
  vatRate: number | null;
  /** true — уже учтена в суммах товарных строк (повторно не вычитаем); null — не определить. */
  includedInLineSum: boolean | null;
  doubt: string | null;
}

export interface DiscountBlock {
  /** Общая сумма скидок, подтверждённая документом; null — документ её не даёт. */
  total: number | null;
  items: ImportDiscount[];
  doubt: string | null;
}

/** Не-товарная строка документа: скидка (discount) или служба/доставка/плата (service). */
export interface ServiceLine {
  kind: 'discount' | 'service';
  name: string;
  amount: number | null;
}

export interface ImportConfirmResult {
  waybillId: number;
  created: { id: number; name: string }[];
  aliasesSaved: number;
}

/** Статус фонового задания «Умного прихода». */
export type ImportJobStatus = 'queued' | 'parsing' | 'parsed' | 'failed' | 'posted' | 'cancelled';

/** Строка списка «Накладные в работе» — без байтов и полного результата. */
export interface ImportJobSummary {
  id: number;
  status: ImportJobStatus;
  createdAt: string;
  updatedAt: string;
  author: string;
  waybillId: number | null;
  /** Статус связанной накладной: 'posted' | 'reversed' — отменённую можно распознать заново. */
  waybillStatus: string | null;
  error: string | null;
  fileName: string;
  fileCount: number;
  number: string | null;
  supplier: string | null;
  docDate: string | null;
  totalSum: number | null;
  items: number;
  matched: number;
  /** Всего замечаний разбора: документ + строки. */
  warnings: number;
  /** Строки, которые нельзя провести без правки: нет веса/единицы и т.п. */
  blocking?: number;
  /** Критичность проверки: нельзя провести/суммы не сходятся / есть замечания / всё чисто. */
  critical: 'high' | 'medium' | 'low' | null;
}

/** Карточка задания: полный результат разбора для проверки и проведения. */
export interface ImportJobDetail {
  id: number;
  status: ImportJobStatus;
  createdAt: string;
  updatedAt: string;
  author: string;
  files: { stored: string; name: string; mime: string }[];
  result: ImportParseResult | null;
  error: string | null;
  waybillId: number | null;
}

export interface WaybillItem {
  stockQty?: number | null;
  stockUnitId?: number | null;
  conversionFactor?: number | null;
  needsReview?: boolean;
  roundingDelta?: number;
  lineNet?: number;
  lots?: { id: number; qty: number; receivedOn: string; unitCost: number; held: boolean; expirySource: string; supplierBatch: string | null; expiresOn: string | null; status: string; qtyLeft: number }[];
  id?: number;
  productId: number;
  productName?: string;
  qty: number;
  unitId: number;
  unitCode?: string;
  price: number;
  vatRate?: number | null;
  vatAmount?: number;
}

export interface Waybill extends WaybillShort {
  fileName?: string | null;
  /** Доп. листы фото (без байтов): [{stored, name, mime}]. */
  extraFiles?: { stored: string; name: string; mime: string }[] | null;
  currency?: string;
  supplierPib?: string | null;
  totalNet?: number | null;
  totalVat?: number | null;
  totalGross?: number | null;
  docTotalNet?: number | null;
  docTotalVat?: number | null;
  docTotalGross?: number | null;
  items?: WaybillItem[];
}

/**
 * Вход состава заготовки. Ролей больше нет: у каждого входа своё количество
 * НА ПАРТИЮ (в базовых единицах самого входа) и свой необязательный выход после обработки.
 */
export interface SemiInput {
  id?: number;
  sourceType: 'raw' | 'semi';
  refId: number;
  name?: string;
  /** количество входа на партию, в базовых единицах входа */
  qty: number;
  /** выход после обработки этого входа, % (null = без потерь) */
  yieldPct?: number | null;
  unitCode?: string;
  unitId?: number;
}

export interface Semi {
  id: number;
  name: string;
  note: string;
  unitId: number;
  unitCode: string;
  /** размер партии: сколько заготовки (в базовых единицах выхода) даёт состав */
  outQty: number;
  /** Срок годности в днях (null = не задан). */
  shelfLifeDays: number | null;
  /** Парные коэффициенты пересчёта размерностей выхода (null = связь не задана). */
  gPerPcs: number | null;
  mlPerPcs: number | null;
  gPerMl: number | null;
  inputs: SemiInput[];
  /** стол конструктора (блоки + связи) этой же заготовки; null — заготовка не собиралась на столе */
  board?: DiagramData | null;
  /** есть ли сохранённый стол (список отдаёт только признак, сам jsonb тяжёлый) */
  hasBoard?: boolean;
}

export interface CardItem {
  id?: number;
  sourceType: 'raw' | 'semi' | 'product';
  refId: number;
  refName?: string;
  refNameEn?: string;
  refNameSr?: string;
  qty: number;
  unitId: number;
  unitCode?: string;
  position?: number;
}

/** За что указана цена фасовки: кг/л/шт, упаковка (порция) или штука. */
export type PriceBasis = 'unit' | 'portion' | 'piece';

/** Фасовка техкарты — продаваемая позиция (SKU): выход упаковки и минимальный заказ. */
export interface Packaging {
  id: number;
  /** Выход одной упаковки в единице выхода техкарты. */
  qtyBase: number;
  /** Минимальный заказ в упаковках. */
  minOrder: number;
  /** Можно ли уже заказывать эту фасовку магазинам. */
  available: boolean;
  /** Цена продажи (RSD); 0 — не задана. */
  price: number;
  /** База цены: за кг/л/шт, за порцию (упаковку) или за штуку. */
  priceBasis: PriceBasis;
  /** Себестоимость (RSD за ту же базу, что и цена); 0 — не задана. */
  cost: number;
}

export type PackagingInput = Omit<Packaging, 'id'> & { id?: number };

/** Единица количества в документе: кг/л/шт или порция — база цены фасовки. */
export type ReportUnit = 'kg' | 'l' | 'kom' | 'porcija';

/** Строка отчёта-отгрузки (Otpremnica): количество уже в кг / л / шт. */
export interface ReportLine {
  batches?: { batchId: number; qty: number; expiresOn: string; label: string }[];
  /** id фасовки — ключ для ручного порядка строк. */
  packagingId: number;
  /** id рецептуры — для кнопки «редактировать рецептуру» рядом со строкой. */
  nodeId: number;
  name: string;
  unit: ReportUnit;
  qty: number;
  /** Количество упаковок в заказе — редактируется в отчёте офисом. */
  packQty: number;
  price: number;
  vatRate: number;
  net: number;
  vat: number;
  gross: number;
  /** Себестоимость единицы и строки — только в офисном отчёте (маржа). */
  cost?: number;
  costTotal?: number;
  /** Вес строки в кг (для объёма 1 л = 1 кг); 0 — штучное без веса. */
  weightKg: number;
  /** Каталог рецептуры — разбивка экономики отчёта по категориям. */
  categoryId: number | null;
  categoryName: string;
  categoryColor: string;
  /** Порядок каталога — вкладки категорий идут как в рецептурах. */
  categoryPosition: number;
}

/** Временная правка номера/даты шапки для печати и PDF — в БД не сохраняется. */
export interface ReportOverride {
  number?: string;
  date?: string;
}

/** Документ отчёта по заказу одного магазина за дату доставки. */
export interface ReportDoc {
  orderVersion?: string;
  /** id заказа магазина — к нему привязан сохранённый порядок строк. */
  orderId: number;
  /** Магазин документа (фильтр в шапке). */
  storeId: number;
  number: string;
  deliveryDate: string;
  savedAt: string;
  supplier: { name: string; address: string; pib: string; mbr: string; account: string };
  buyer: { name: string; address: string; pib: string; mbr: string; account: string };
  lines: ReportLine[];
  net: number;
  vat: number;
  gross: number;
  /** Общий вес документа в кг. */
  weightKg: number;
  /** Ставка PDV, применённая к документу, %. */
  vatRate: number;
  /** По какой цене построен документ: продажная или себестоимость. */
  priceMode: 'sale' | 'cost';
  /** null — документ ещё не зафиксирован (живые данные). */
  issuedAt?: string | null;
  editedAt?: string | null;
  editedLogin?: string | null;
  editReason?: string | null;
}

export interface OrderReport {
  documents: ReportDoc[];
  pendingStoreIds?: number[];
}

/** Продукция производства в форме заказа магазина: строка = фасовка. */
export interface OrderCatalogItem {
  /** id фасовки. */
  id: number;
  cardId: number;
  name: string;
  /** То же название техкарты на других языках (пусто — показываем name). */
  nameEn?: string;
  nameSr?: string;
  note: string;
  /** Вес/объём одной упаковки. */
  qtyBase: number;
  /** Минимальный заказ в упаковках. */
  minOrder: number;
  unitCode: string;
  catalogId: number | null;
  catalogName: string | null;
  catalogIcon?: string | null;
  catalogColor?: string | null;
}

/** Позиция сохранённого заказа магазина. */
export interface StoreOrderItem {
  packagingId: number;
  qty: number;
  unavailable?: boolean;
  name?: string;
  qtyBase?: number;
  unitCode?: string;
}

/** Заказ магазина на конкретную дату доставки. */
export interface StoreOrder {
  orderVersion?: string;
  confirmed?: boolean;
  id: number;
  deliveryDate: string;
  comment: string;
  updatedAt: string;
  items: StoreOrderItem[];
}

/** Текущий заказ магазина и окно приёма на выбранную доставку. */
export interface StoreOrderWindow {
  today: string;
  cutoffHours: number;
  /** Выбранная доставка; без ?date= — ближайшая с открытым приёмом. */
  deliveryDate: string | null;
  /** Момент закрытия приёма, ISO; null — доставки нет. */
  deadline: string | null;
  order: StoreOrder | null;
}

/** Позиция заказа в архиве офиса. */
export interface ArchiveOrderItem {
  packagingId: number;
  qty: number;
  cardName: string;
  cardNameEn?: string;
  cardNameSr?: string;
  packagingName: string;
  qtyBase: number;
  unitCode: string;
  /** Количество и единица ровно как в строке отчёта-отгрузки. */
  reportQty: number;
  reportUnit: ReportUnit;
  /** Цена строки в единицах отчёта (из слепка на дату доставки). */
  price: number;
  /** Сумма строки: цена × количество отчёта. */
  sum: number;
  /** Каталог блюда: по нему позиции группируются в архиве. */
  catalogId?: number | null;
  catalogName?: string | null;
  catalogIcon?: string | null;
  catalogColor?: string | null;
}

/** Сохранённый заказ в архиве: магазин, состав и итоги. */
export interface ArchiveOrder {
  issued?: boolean;
  confirmed?: boolean;
  id: number;
  deliveryDate: string;
  storeId: number;
  storeCode: string;
  storeName: string;
  comment: string;
  createdAt: string;
  updatedAt: string;
  packages: number;
  positions: number;
  /** Вес заказа в граммах (только позиции с единицей «г»). */
  weightG: number;
  items: ArchiveOrderItem[];
  /** Сумма заказа по ценам слепка, RSD. */
  total?: number;
}

/** Будущая дата доставки: open — приём заказа ещё не закрыт. */
export interface UpcomingDelivery {
  date: string;
  open: boolean;
}

export interface OrderArchive {
  today: string;
  orders: ArchiveOrder[];
  /** Даты доставки впереди, в том числе без сохранённых заказов. */
  upcoming: UpcomingDelivery[];
}

/** Срок приёма заказа в настройках доставок. */
export interface DeliveryCutoff {
  cutoffHours: number;
}

/** Наши производственные реквизиты: шапка отгрузок и «это мы» на накладных. */
export interface ProductionSettings {
  name: string;
  legalName: string;
  address: string;
  siteAddress: string;
  pib: string;
  mb: string;
  gln: string;
  phone: string;
  email: string;
  accounts: string[];
  note: string;
}

export interface TechCard {
  id: number;
  name: string;
  /** Название на английском; пусто — показываем основное. */
  nameEn: string;
  /** Название на сербском; пусто — показываем основное. */
  nameSr: string;
  note: string;
  portionQty: number;
  portionUnitId: number;
  portionUnitCode: string;
  items: CardItem[];
  /** Продаваемые фасовки: хотя бы одна. */
  packagings: Packaging[];
  /** Каталог готовой продукции (product_catalogs); null — без каталога. */
  catalogId?: number | null;
  catalogName?: string | null;
}

export interface ExpansionRow {
  productId: number;
  qty: number;
  name: string;
  unitCode: string;
  stockQty: number;
  deficit?: boolean;
}

// ================= СТОЛ КОНСТРУКТОРА (он же «блок-схема» заготовки) =================
// Отдельной сущности больше нет: сохранённая схема — это и есть полуфабрикат,
// расположение блоков живёт в semi_products.board.

/** Один блок на столе (снимок для хранения) — совпадает с PlateItem компонента. */
export interface DiagramBlock {
  uid: number;
  /** ingredient — сброшен с левого меню; note — свободный блок (сборка) */
  kind: 'ingredient' | 'note';
  sourceType: 'raw' | 'semi';
  refId: number;
  name: string;
  title: string;
  x: number;
  y: number;
  qty: string;
  unitCode: string;
}

/** Связь между блоками: from → to, yieldPct — «выход после обработки» (текст поля). */
export interface DiagramLink {
  id: number;
  from: number;
  to: number;
  yieldPct: string;
}

export interface DiagramData {
  blocks: DiagramBlock[];
  links: DiagramLink[];
}

/** Партия (приход) с истекающим сроком: остаток раскладывается по приходам FIFO. */
export interface NearExpiryRow {
  supplierBatch?: string | null;
  lotId: number | null;
  productId: number;
  name: string;
  unitCode: string;
  /** остаток именно этой партии на складе (в базовой единице) */
  qty: number;
  receiptDate: string;
  expiryDate: string | null;
  /** дней до истечения: отрицательное — уже просрочено */
  expiryDays: number | null;
  status: 'expired' | 'soon' | 'unknown';
}

/** Партия готовой продукции в реестре склада (Stage 1). */
export interface FinishedStockRow {
  batchId: number;
  name: string;
  unit: string;
  kind: 'sku' | 'prep';
  skuId: number | null;
  skuWeight: number | null;
  productId: number;
  orderId: number;
  originStoreId: number;
  originStore: string;
  producedOn: string;
  expiresOn: string;
  /** дней до истечения: отрицательное — уже просрочено */
  expiryDays: number;
  expiryStatus: 'ok' | 'soon' | 'expired';
  qty: number;
  remaining: number;
  reserved: number;
  held: boolean;
  centralAvailable: number;
  /** Карантин центрального склада (частичная заморозка партии). */
  centralFrozen: number;
  /** Списано на центральном складе. */
  centralWrittenOff: number;
  /** Корректировка остатка центра по пересчёту. */
  centralAdjusted: number;
  transit: number;
  storeOnHand: number;
  storeFrozen: number;
  storeAvailable: number;
  storeQuarantined: number;
  storeUnresolved: number;
  returnedToCenter: number;
  storeWrittenOff: number;
  cost: number;
  unitCost: number;
}

/** Сводные показатели склада готовой продукции (считаются до limit). */
export interface FinishedStockTotals {
  batches: number;
  expired: number;
  soon: number;
  quarantine: number;
  centralAvailable: number;
  reserved: number;
  transit: number;
  storeOnHand: number;
  storeFrozen: number;
  storeAvailable: number;
}

/** Ответ GET /api/production/stock. */
export interface FinishedStockResponse {
  centralPreparations: { unit: string; qty: number }[];
  today: string;
  warningDays: number;
  rows: FinishedStockRow[];
  totals: FinishedStockTotals;
}

/** Сводка по срокам готовой продукции (дашборд и /stock/expiry). */
export interface FinishedStockExpiry {
  expired: number;
  soon: number;
  quarantine: number;
}

/** Ответ GET /api/production/stock/expiry. */
export interface FinishedStockExpiryResponse {
  today: string;
  warningDays: number;
  totals: FinishedStockExpiry;
  rows: FinishedStockRow[];
}

/** Остаток партии готовой продукции в конкретном магазине (накладная). */
export interface FinishedStockLocation {
  allocationId: number;
  storeId: number;
  store: string;
  deliveryDate: string;
  number: string;
  inTransit: number;
  accepted: number;
  onHand: number;
  frozen: number;
  available: number;
  writtenOff: number;
  returnedCenter: number;
  adjusted: number;
  blocked: boolean;
  shortage: number;
  unresolved: number;
  quarantined: number;
  returned: number;
}

/** Одно движение партии готовой продукции в журнале (Stage 2). */
export interface FinishedMovement {
  id: number;
  batchId: number;
  batchName: string;
  batchKind: 'sku' | 'prep';
  unit: string;
  kind: string;
  qty: number;
  location: 'central' | 'transit' | 'store';
  storeId: number | null;
  store: string | null;
  allocationId: number | null;
  reasonCode: string | null;
  reason: string | null;
  commandKey: string;
  actorLogin: string | null;
  actorName: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

/** Строка слепого пересчёта центрального склада. */
export interface CentralCountLine {
  batchId: number;
  name: string;
  kind: 'sku' | 'prep';
  unit: string;
  expiresOn: string;
  /** Ожидаемые остатки: офису не отдаются до утверждения пересчёта. */
  expected?: number;
  reserved?: number;
  frozen?: number;
  counted?: number | null;
  delta?: number | null;
}

/** Сессия слепого пересчёта центрального склада. */
export interface CentralCount {
  id: number;
  status: 'counting' | 'submitted' | 'approved' | 'cancelled';
  startedAt: string;
  submittedAt: string | null;
  approvedAt: string | null;
  reason: string | null;
  result: unknown;
  items: CentralCountLine[];
}

/** Ответ GET /api/production/stock/:batchId. */
export interface FinishedStockCard {
  batch: FinishedStockRow;
  locations: FinishedStockLocation[];
  movements: FinishedMovement[];
}

/** Правила сроков годности готовой продукции (Stage 3). */
export interface FinishedExpirySettings {
  /** Окно предупреждения «скоро истекает», дней. */
  warningDays: number;
  /** Минимальный остаточный срок партии при отгрузке, дней (0 — годна на дату доставки). */
  minShelfDaysOnShip: number;
  /** Считать дату «Годен до» включительно. */
  expiryDateInclusive: boolean;
}

/** Движения одной партии за период (сводка отчёта). */
export interface FinishedReportMovement {
  batchId: number;
  name: string;
  unit: string;
  kind: 'sku' | 'prep';
  produced: number;
  reserve: number;
  unreserve: number;
  ship: number;
  receive: number;
  returnCenter: number;
  hold: number;
  release: number;
  writeoff: number;
  surplus: number;
  shortage: number;
}

/** Потери партии за период (списания и недостачи). */
export interface FinishedReportLoss {
  batchId: number;
  name: string;
  unit: string;
  /** Вид движения-потери: списание или недостача. */
  kind: 'writeoff' | 'shortage';
  reasonCode: string | null;
  reason: string | null;
  qty: number;
  count: number;
}

/** Ответ GET /api/production/stock/report. */
export interface FinishedReport {
  from: string;
  to: string;
  today: string;
  warningDays: number;
  settings: FinishedExpirySettings;
  summary: {
    expired: number;
    soon: number;
    quarantine: number;
    movements: number;
    losses: number;
  };
  expiring: FinishedStockRow[];
  movements: FinishedReportMovement[];
  losses: FinishedReportLoss[];
}

/** Ответ POST /api/production/stock/notify — созданные уведомления о сроках. */
export interface FinishedNotifyResult {
  created: { key: string; id: number; title: string; link: string }[];
  counts: { expired: number; soon: number; quarantine: number };
  notified: number;
}

export interface Dashboard {
  expiry?: { expired: number; soon: number; unknown: number; uncovered: number; held: number; unknownCost: number; uncoveredByUnit: Record<string,number> };
  finishedExpiry?: FinishedStockExpiry;
  finishedNearExpiry?: FinishedStockRow[];
  stock: { productsInStock: number; stockValue: number };
  today: { todayCost: number; todayBatches: number };
  lowStock: { name: string; unitCode: string; qty: number; minStock: number }[];
  recentBatches: { id: number; cardName: string; portions: number; batchDate: string; status: string; costTotal: number }[];
  monthWaybills: { cnt: number; total: number };
  nearExpiry: NearExpiryRow[];
}

// ================= ТОЧКИ ПРОДАЖ =================

/** Точка продаж (витрина-магазин). id = номер точки (103..110 и далее). */
export interface Store {
  id: number;
  code: string;
  name: string;
  active?: boolean;
  position?: number;
  address?: string;
  phone?: string;
  email?: string;
  contactPerson?: string;
  openingHours?: string;
  pib?: string;
  mbr?: string;
  accountNo?: string;
  note?: string;
  createdAt?: string;
  updatedAt?: string;
  /** Кто завёл точку и кто последним её правил (логин). */
  createdByLogin?: string | null;
  createdByName?: string | null;
  updatedByLogin?: string | null;
  updatedByName?: string | null;
}

/** Карточка точки продаж для раздела «Точки продаж». */
export interface PointCard extends Store {
  active: boolean;
  position: number;
  address: string;
  phone: string;
  email: string;
  contactPerson: string;
  openingHours: string;
  note: string;
  createdAt: string;
  updatedAt: string;
}

/** Показатели точки на её внутренней странице. */
export interface StoreStats {
  orders: {
    total: number;
    last30: number;
    last90: number;
    firstDate: string | null;
    lastDate: string | null;
  };
  revenue: {
    net: number;
    vat: number;
    gross: number;
    last30Net: number;
    avgNet: number;
  };
  /** Ближайшая дата доставки по календарю и правилу. */
  nextDelivery: { date: string; open: boolean; hasOrder: boolean } | null;
  /** Последние 12 месяцев: заказы и сумма без PDV. */
  monthly: { month: string; orders: number; net: number }[];
  /**
   * Рейтинг продукции за 12 месяцев: экономика (доля, ABC), сложный рост (CAGR),
   * маркетинг (RFM: свежесть, частота, деньги).
   */
  topProducts: {
    name: string;
    nameSr: string;
    /** Составной индекс 0–100. */
    score: number;
    abc: 'A' | 'B' | 'C';
    net: number;
    sharePct: number;
    orders: number;
    packages: number;
    cagrPct: number;
    momentumPct: number | null;
    lastDate: string | null;
    rfm: { r: number; f: number; m: number };
  }[];
  productTrends: {
    name: string;
    nameSr: string;
    orders: number;
    totalNet: number;
    lastValue: number;
    points: { date: string; value: number; net: number }[];
  }[];
  recentOrders: {
    id: number;
    deliveryDate: string;
    positions: number;
    packages: number;
    weightG: number;
    net: number;
  }[];
  /** Сотрудники, привязанные к точке. */
  users: { login: string; name: string; active: boolean; lastLogin: string | null }[];
}

/** Вошедший пользователь CRM. */
export interface AuthUser {
  id: number;
  login: string;
  /** ФИО для подписи; без ФИО совпадает с логином. */
  fullName: string;
  isAdmin: boolean;
  /** Магазинный пользователь: точка, к которой привязан; null — офис. */
  storeId: number | null;
  storeName: string | null;
}

/** Строка списка пользователей (раздел «Пользователи»). */
export interface AuthUserRow extends AuthUser {
  /** ФИО как сохранено (null — не задано, в списке показывается логин). */
  fullNameRaw: string | null;
  active: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

/** Своя точка магазинного сотрудника (страница «Мой магазин»). */
export interface MyStore {
  id: number;
  code: string;
  name: string;
  active: boolean;
  position: number;
  address: string | null;
  phone: string | null;
  email: string | null;
  contactPerson: string | null;
  openingHours: string | null;
  pib: string | null;
  mbr: string | null;
  accountNo: string | null;
  note: string | null;
}

// ================= ЖУРНАЛ ДЕЙСТВИЙ =================

/** Вид действия в журнале (фильтр «что сделал»). */
export type AuditAction =
  | 'create' | 'update' | 'delete' | 'post' | 'reverse' | 'adjust' | 'approve'
  | 'login' | 'logout' | 'password' | 'role' | 'sync';

/** Раздел системы, к которому относится запись. */
export type AuditEntity =
  | 'product' | 'waybill' | 'import_job' | 'semi' | 'tech_card' | 'batch'
  | 'store' | 'user' | 'stock' | 'setting';

/** Одна запись журнала: кто, что, когда и с какими деталями. */
export interface AuditEntry {
  id: number;
  userId: number | null;
  userLogin: string;
  /** ФИО автора записи (снимок на момент действия). */
  userName?: string | null;
  action: AuditAction | string;
  entity: AuditEntity | string;
  entityId: string | null;
  title: string;
  details: Record<string, unknown>;
  createdAt: string;
}

/** Страница журнала + сводка для фильтров. */
export interface AuditPage {
  total: number;
  limit: number;
  offset: number;
  entries: AuditEntry[];
  summary: {
    people: { userLogin: string; userName?: string | null; cnt: number }[];
    entities: { entity: string; cnt: number }[];
    actions: { action: string; cnt: number }[];
  };
}

// ================= НАСТРОЙКИ (админ) =================

/** Транспорт запросов к OpenAI: напрямую или через SOCKS/HTTP-прокси (Tor). */
export interface GptSettings {
  viaProxy: boolean;
  proxyUrl: string;
}

/** Всё, что показывает страница «Настройки». */
export interface AppSettings {
  gpt: GptSettings;
  defaults: GptSettings;
  currency: CurrencySettings;
  openai: { keyConfigured: boolean; model: string };
  proxy: { scheme: string; host: string; port: number; reachable: boolean };
}

/** Значок валюты из настроек: «дин.» по умолчанию. */
export interface CurrencySettings {
  symbol: string;
}

/** Результат кнопки «Проверить связь»: настоящий запрос к модели текущим транспортом. */
export interface GptTestResult {
  ok: boolean;
  ms: number;
  transport: string;
  reply?: string;
  error?: string;
}

/** Диалог с Qoder в настройках (у каждого администратора свои). */
export interface QoderDialog {
  id: number;
  title: string;
  updatedAt: string;
  messageCount: number;
  preview: string | null;
}

export interface QoderMessage {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
}

/** Диалог с историей для правой панели чата. */
export interface QoderDialogFull {
  id: number;
  title: string;
  messages: QoderMessage[];
}

export type QoderJobStatus = 'running' | 'done' | 'error' | 'cancelled';
export type QoderApprovalDecision = 'once' | 'always' | 'deny';

/** Шаг работы агента: мысли, текст, вызов инструмента, его результат или служебный статус. */
export interface QoderJobEvent {
  seq: number;
  at: string;
  kind: 'tool' | 'tool_result' | 'status' | 'error' | 'text' | 'thinking';
  title: string;
  detail?: string;
  tool?: string;
  toolUseId?: string;
  status?: 'running' | 'ok' | 'error';
  permissionId?: string;
}

/** Запрос CLI на разрешение команды или правки файла. */
export interface QoderApproval {
  id: string;
  tool: string;
  title: string;
  description?: string;
  preview: string;
  canAlways: boolean;
  createdAt: string;
  resolved?: QoderApprovalDecision;
}

/** Фоновая задача агента: снимок состояния для опроса. */
export interface QoderJob {
  id: string;
  status: QoderJobStatus;
  events: QoderJobEvent[];
  approvals: QoderApproval[];
  answer?: string;
  error?: string;
  assistantMessage?: QoderMessage;
  title?: string;
}

export interface QoderJobStart {
  jobId: string;
  userMessage: QoderMessage;
  title: string;
}

export interface QoderDialogJob {
  job: QoderJob | null;
}

/** Все ручные даты расписания и сегодняшняя дата сервера. Дни правила клиент считает сам — их в расписании нет. */
export interface DeliveryCalendar {
  today: string;
  dates: string[];
  /** Ограничения по магазинам: дата → id магазинов в порядке списка (только заданные даты). */
  stores: Record<string, number[]>;
}

/** Повторяющиеся доставки: дни недели по ISO (1=пн) ИЛИ числа месяца (1..31). */
export interface DeliveryRule {
  weekdays: number[];
  monthDays: number[];
}

/** Лист Google-таблицы: строки как в документе, значения отформатированы Google. */
export interface GoogleSheetTab {
  name: string;
  rows: string[][];
  /** Ширина листа — по ней рисуются колонки, даже если строки нет. */
  width: number;
  /** Локальный id продукции для каждой строки; null — позиция не найдена. */
  links: (number | null)[];
  /** Название продукции из БД для каждой строки; null — позиция не найдена. */
  names: (string | null)[];
  /** Индексы строк-позиций, которым не нашлось продукции. */
  misses: number[];
}

/** Таблица «Микс Маркт Гастро», скачанная сервисным аккаунтом. */
export interface GoogleSheet {
  title: string;
  spreadsheetId: string;
  url: string;
  loadedAt: string;
  tabs: GoogleSheetTab[];
  /** Позиции, которых нет в «Продукции». */
  unmatched: string[];
}

/** Итог импорта истории заказов из сохранённых листов Google-таблицы. */
export interface OrderDifference {
  date: string;
  storeId: number;
  before: { packagingId: number; qty: number }[];
  proposed: { packagingId: number; qty: number }[];
  deltas?: { packagingId: number; delta: number }[];
  cells?: { packagingId: number; row: number; unit: string; value: number; packs: number; rounding: number }[];
  reason: string | null;
}

export interface OrderConflict extends OrderDifference {
  id: string;
  version: string;
  login: string;
  createdAt: string;
}

export interface OrderHistoryResult {
  comparison?: {
    changes: OrderDifference[];
    issues: { date: string; row: number; reason: string }[];
    token: string;
    applied: number;
  };
  from: string | null;
  to: string | null;
  dates: number;
  orders: number;
  positions: number;
  rounded: number;
  skipped: string[];
}

/** Категория сырья (product_categories) для управления в Настройках. */
export interface RawCategory {
  id: number;
  name: string;
  /** Иконка категории (эмодзи); '' — без иконки. */
  icon?: string;
  /** Фоновый цвет #rrggbb; '' — без цвета. */
  color?: string;
  productCount: number;
  /** Системная категория: удаление и переименование запрещены. */
  protected?: boolean;
  /** Ручной порядок в списке настроек. */
  position?: number;
}

/** Каталог готовой продукции (product_catalogs). */
export interface ProductCatalog {
  id: number;
  name: string;
  /** Иконка каталога (эмодзи); '' — без иконки. */
  icon?: string;
  /** Фоновый цвет #rrggbb; '' — без цвета. */
  color?: string;
  /** Сколько продуктов привязано (только в списке настроек). */
  cardCount?: number;
  /** Системный каталог: удаление и переименование запрещены. */
  protected?: boolean;
  position?: number;
}

/** Ссылка на позицию номенклатуры (products) для привязки к категории сырья. */
export interface RawProductRef {
  id: number;
  name: string;
  categoryId?: number | null;
  /** Единица хранения (базовая): г / мл / шт. */
  unitCode?: string;
  /** Минимальный остаток в базовой единице. */
  minStock?: number;
  /** Срок годности, дней (null — не задан). */
  shelfLifeDays?: number | null;
}

/**
 * Результат кнопки «Спросить у ИИ»: число для поля-коэффициента и объяснение.
 * Ничего не сохраняет — значение подставляется в поле, сохраняет человек.
 */
export interface AiCoefficient {
  field: 'gPerPcs' | 'mlPerPcs' | 'gPerMl';
  /** В чём модель ответила (г/мл, г/шт, мл/шт) — сверяемся с ней перед подстановкой. */
  unit: string;
  /** Число для поля; null — вразумительного ответа нет (или он физически невозможен). */
  value: number | null;
  /** high | medium | low — как сама модель оценила ответ. */
  confidence: string;
  reason: string;
  model: string;
}

/** Накладная поставщика в списке раздела «Поставщики» (без позиций). */
export interface SupplierInvoiceShort {
  id: number;
  number: string;
  /** Дата документа YYYY-MM-DD. */
  date: string;
  net: number | null;
  vat: number | null;
  gross: number | null;
  itemsCount: number;
}

/** Поставщик с накладными для раздела «Поставщики». */
export interface SupplierCard {
  id: number;
  code: string;
  name: string;
  legalName: string;
  address: string;
  pib: string;
  mb: string;
  phone: string;
  fax: string;
  email: string;
  accounts: string[];
  gln: string;
  contact: string;
  note: string;
  invoices: SupplierInvoiceShort[];
}

/** Позиция оцифрованной накладной. */
export interface SupplierInvoiceItem {
  position: number;
  ident: string;
  name: string;
  qty: number;
  unit: 'KG' | 'KOM';
  price: number;
  discountPct: number;
  vatRate: number | null;
  net: number;
}

/** Накладная поставщика с позициями и реквизитами. */
export interface SupplierInvoiceDetail {
  id: number;
  number: string;
  date: string;
  currency: string;
  recipient: string;
  buyerCode: string;
  orderRef: string;
  note: string;
  /** Путь к фото накладной (относительно /invoices); null — фото нет. */
  sourceFile: string | null;
  net: number | null;
  vat: number | null;
  gross: number | null;
  supplier: Omit<SupplierCard, 'invoices'>;
  items: SupplierInvoiceItem[];
}

/** Материал поставщика с ценой за единицу отображения (кг/л/шт). */
export interface SupplierAnalyticsMaterial {
  materialId: number;
  name: string;
  unit: string;
  category: string;
  qty: number;
  net: number;
  price: number;
  prevPrice: number | null;
  priceDeltaPct: number | null;
  sharePct: number;
}

export interface SupplierAnalyticsDoc {
  number: string;
  date: string;
  net: number;
  gross: number;
  status: string;
}

export interface SupplierAnalyticsPhoto {
  id: number;
  number: string;
  date: string;
  gross: number | null;
  sourceFile: string | null;
}

export type SupplierKind = 'external' | 'own';
export type SupplierInsightSeverity = 'info' | 'warn' | 'risk';

export interface SupplierAnalyticsRow {
  id: number | null;
  code: string | null;
  name: string;
  kind: SupplierKind;
  requisites: {
    address: string | null;
    pib: string | null;
    mb: string | null;
    accounts: string[];
    gln: string | null;
    contact: string | null;
    phone: string | null;
    email: string | null;
    filled: { pib: boolean; mb: boolean; accounts: boolean; gln: boolean; contact: boolean };
  };
  docs: number;
  net: number;
  sharePct: number;
  avgCheck: number | null;
  first: string | null;
  last: string | null;
  daysSince: number | null;
  intervalDays: number | null;
  months: number[];
  trendPct: number | null;
  categories: string[];
  materials: number;
  topMaterials: SupplierAnalyticsMaterial[];
  recentDocs: SupplierAnalyticsDoc[];
  photoInvoices: SupplierAnalyticsPhoto[];
  dictionary: { memory: number; codes: number; matchedMaterials: number };
}

export interface SupplierAnalyticsInsight {
  code: string;
  severity: SupplierInsightSeverity;
  text: string;
  supplierName: string | null;
}

export interface SupplierPriceOffer {
  supplier: string;
  lastPrice: number;
  lastDate: string;
  price: number;
  qty: number;
  net: number;
  deltaPct: number;
}

export interface SupplierPriceRow {
  materialId: number;
  name: string;
  unit: string;
  category: string;
  offers: SupplierPriceOffer[];
  medianPrice: number;
  bestPrice: number;
  bestSupplier: string;
  overspend: number;
}

export interface SupplierPriceCompare {
  from: string;
  to: string;
  categories: string[];
  rows: SupplierPriceRow[];
  totals: { materials: number; suppliers: number; potentialSavings: number };
}

export interface SupplierAnalytics {
  from: string;
  to: string;
  monthLabels: string[];
  totals: {
    suppliers: number;
    withPurchases: number;
    active90: number;
    net: number;
    docs: number;
    top3SharePct: number;
    withoutPib: number;
    ownStores: number;
    photoInvoices: number;
  };
  rows: SupplierAnalyticsRow[];
  insights: SupplierAnalyticsInsight[];
}

/** ---------- Ручное списание склада по доставке ---------- */

export interface DeliveryWriteoffLine {
  available: number;
  blocked: Record<string,number>;
  takes: {lotId:number|null; qty:number; unitCost:number; expiresOn?:string|null}[];
  uncovered?: number;
  productId: number;
  name: string;
  unitCode: string;
  qty: number;
  unitCost: number;
  cost: number;
  /** Остаток на складе сейчас, в базовых единицах. */
  stockQty: number;
  /** Хватает ли остатка на это списание. */
  enough: boolean;
}

export interface DeliveryWriteoffOrder {
  id: number;
  storeId: number;
  storeCode: string;
  storeName: string;
  number: string;
  positions: number;
}

export interface DeliveryWriteoffRecord {
  id: number;
  storeId: number | null;
  storeCode: string | null;
  storeName: string | null;
  at: string;
  login: string | null;
  costTotal: number;
  positions: number;
}

export interface DeliveryWriteoffPreview {
  version?: string;
  date: string;
  storeId: number | null;
  orders: DeliveryWriteoffOrder[];
  lines: DeliveryWriteoffLine[];
  totalCost: number;
  records: DeliveryWriteoffRecord[];
  blocked: boolean;
  /** Сколько позиций не покрыто остатком. */
  shortages: number;
  canPost: boolean;
}

export interface DeliveryWriteoffResult {
  id: number;
  date: string;
  storeId: number | null;
  positions: number;
  totalCost: number;
  orders: number;
}



/** Наклейка/этикетка для печати из раздела «Настройки». */
export interface LabelItem {
  file: string;
  title: string;
  original: string;
  dimensions: string;
  group: string;
  sizeMb: number;
}

export interface LabelManifest {
  updatedAt: string;
  items: LabelItem[];
}

/** ---- Новая модель рецептур (products / product_nodes / product_skus) ---- */

export interface RecipeSkuPackage {
  id: number;
  name: string;
  /** jar | lid | bag | container | other */
  kind: string;
}

export interface RecipeSku {
  id: number;
  name: string;
  /** Размер фасовки в базовой единице рецептуры */
  qtyBase: number;
  /** База цены: unit (за единицу), portion (за упаковку) */
  priceBasis: string;
  price: number;
  costPrice: number;
  /** weight — выдача по весу, package — упаковка */
  issueType: string;
  isActive: boolean;
  /** Убрана в архив (мягкое удаление) */
  archived: boolean;
  /** Сколько строк заказов ссылается на фасовку: такие удалять нельзя */
  usedInOrders: number;
  packages: RecipeSkuPackage[];
}

export interface RecipeNodeLine {
  id: number;
  materialId: number | null;
  materialName: string | null;
  /** Код единицы сырья: г / мл / шт */
  unitCode: string | null;
  subProductId: number | null;
  subProductName: string | null;
  qty: number;
  lossPct: number;
}

export interface Recipe {
  id: number;
  name: string;
  nameEn: string;
  nameSr: string;
  /** Базовая единица рецептуры: г / мл / шт */
  unitCode: string;
  unitId: number | null;
  /** Выход партии в единице рецептуры */
  portionQty: number;
  /** Человеко-часы на 1 кг/л (или 1 шт) выхода; null — не задано. */
  laborHours: number | null;
  /** Срок годности в днях; null — не задано (дата «Годен до» вводится вручную). */
  shelfLifeDays: number | null;
  catalogId: number | null;
  description: string;
  createdAt: string;
  nodes: RecipeNodeLine[];
  skus: RecipeSku[];
}

export interface RecipeMaterial {
  id: number;
  name: string;
  /** Код единицы: г / мл / шт */
  unitCode: string;
  category: string;
  /** Пересчёт единиц: граммов в штуке, мл в штуке, граммов в мл */
  gPerPcs: number | null;
  mlPerPcs: number | null;
  gPerMl: number | null;
}

export interface RecipePackageItem {
  id: number;
  name: string;
  kind: string;
}

export interface RecipesData {
  catalogs: ProductCatalog[];
  materials: RecipeMaterial[];
  packages: RecipePackageItem[];
  units: Unit[];
  recipes: Recipe[];
}

/** ---- Учёт тары (packages) ---- */

export interface PackageStockRow {
  id: number;
  name: string;
  kind: string;
  qty: number;
  /** Себестоимость одной штуки; правится в настройках как цена тары. */
  avgCost: number;
  value: number;
  hasPhoto: boolean;
  photoAt: string | null;
  updatedAt: string | null;
}

export interface PackageMovementRow {
  id: number;
  packageId: number;
  packageName: string;
  type: 'receipt' | 'writeoff' | 'adjustment';
  qty: number;
  unitCost: number;
  comment: string | null;
  userLogin: string | null;
  userName: string | null;
  createdAt: string;
}

/** ---- Отчёты по продажам (отгрузкам) за период ---- */

/** Разрез отчёта: позиции, магазины, каталоги, месяцы или месячная выгрузка по номенклатуре. */
export type SalesReportGroup = 'items' | 'stores' | 'catalogs' | 'months' | 'monthly';

/** Единица количества строки отчёта — как в Otpremnica. */
export type SalesReportUnit = 'kg' | 'l' | 'kom' | 'porcija';

export interface SalesReportRow {
  key: string;
  name: string;
  /** Вторая строка подписи: каталог у позиции, код у магазина. */
  note: string;
  color: string;
  icon: string;
  unit: SalesReportUnit | null;
  /** Количество в единицах позиции («позиции») или вес в кг («месячная выгрузка»). */
  qty: number | null;
  /** Количество упаковок. */
  packages: number;
  /** Вес строки в кг; штучные позиции без веса дают 0. */
  weightKg: number;
  orders: number;
  positions: number;
  /** Средняя цена за единицу позиции (в месячной выгрузке — за кг). */
  avgPrice: number | null;
  revenue: number;
  cost: number;
  /** Валовая прибыль только по позициям с заданной себестоимостью. */
  profit: number | null;
  markupPct: number | null;
  sharePct: number;
  /** В строке есть позиции без себестоимости. */
  missingCost: boolean;
}

export interface SalesReportTotals {
  revenue: number;
  cost: number;
  profit: number | null;
  markupPct: number | null;
  packages: number;
  /** Общий вес отгруженной продукции в кг (объём 1 л = 1 кг). */
  weightKg: number;
  orders: number;
  positions: number;
  costedRevenue: number;
  missingRevenue: number;
  missingPositions: number;
  /** Сколько разных фасовок с нулевой ценой (выручка по ним нулевая). */
  missingPricePositions: number;
}

export interface SalesReport {
  from: string;
  to: string;
  by: SalesReportGroup;
  rows: SalesReportRow[];
  totals: SalesReportTotals;
  /** Проданные за период позиции без себестоимости и/или без цены. */
  attention: SalesReportAttentionRow[];
  /** Итоги такого же периода непосредственно перед текущим. */
  previous?: {
    from: string;
    to: string;
    totals: SalesReportTotals;
  };
}

/** Производственные факты: ассортимент, потери в рецептурах, склад и дни отгрузок. */
export interface ProductionFacts {
  recipes: number;
  recipesWithSku: number;
  recipesWithoutSku: number;
  skus: number;
  skusNoPrice: number;
  skusNoCost: number;
  skusNoSales: number;
  nodes: number;
  lossNodes: number;
  avgLossPct: number;
  maxLossPct: number;
  stockValue: number;
  lowStock: number;
  deliveryDays: number;
}

/** Сводная статистика за период: итоги, динамика и все разрезы одним ответом. */
export interface StatisticsReport {
  from: string;
  to: string;
  totals: SalesReportTotals;
  previous: { from: string; to: string; totals: SalesReportTotals };
  months: SalesReportRow[];
  stores: SalesReportRow[];
  catalogs: SalesReportRow[];
  items: SalesReportRow[];
  attention: SalesReportAttentionRow[];
  production: ProductionFacts;
}

/** Позиция, которой не хватает цены или себестоимости (в рамках периода и фильтров). */
export interface SalesReportAttentionRow {
  packagingId: number;
  name: string;
  note: string;
  unit: SalesReportUnit;
  qty: number;
  packages: number;
  revenue: number;
  price: number;
  cost: number;
  missingCost: boolean;
  missingPrice: boolean;
}

// ---- вкладка «Графики»: ряды, структуры, ABC/XYZ, склад, закупки, списания ----

/** Шаг осевой: день (короткий период), неделя, месяц (длинный). */
export type ChartGranularity = 'day' | 'week' | 'month';

/** Одна точка временного ряда — все метрики посчитаны на сервере для этого периода. */
export interface ChartPoint {
  key: string;
  label: string;
  revenue: number;
  cost: number;
  profit: number | null;
  /** Выручка позиций с себестоимостью — знаменатель для маржи. */
  costedRevenue: number;
  marginPct: number | null;
  markupPct: number | null;
  foodCostPct: number | null;
  weightKg: number;
  packages: number;
  orders: number;
  positions: number;
  revenuePerKg: number | null;
  costPerKg: number | null;
  profitPerKg: number | null;
  avgCheck: number | null;
  deliveryDays: number;
}

/** Позиция номенклатуры с классами ABC/XYZ и рядом выручки по точкам. */
export interface ChartItem {
  key: string;
  name: string;
  catalog: string;
  color: string;
  icon: string;
  unit: SalesReportUnit;
  revenue: number;
  cost: number;
  profit: number | null;
  marginPct: number | null;
  markupPct: number | null;
  sharePct: number;
  weightKg: number;
  packages: number;
  orders: number;
  /** Выручка по точкам осевой (тот же порядок, что points). */
  values: number[];
  /** Коэффициент вариации выручки, %; null — точек меньше двух. */
  cv: number | null;
  abcClass: 'A' | 'B' | 'C' | null;
  xyzClass: 'X' | 'Y' | 'Z' | null;
  trendPct: number | null;
}

export interface ChartClassSummary {
  count: number;
  revenue: number;
  profit: number | null;
  sharePct: number;
}

/** Ответ /api/reports/charts — готовые к рисованию ряды (офис). */
export interface ChartsReport {
  from: string;
  to: string;
  currency: string;
  granularity: ChartGranularity;
  points: ChartPoint[];
  previous: { from: string; to: string; points: ChartPoint[] };
  lastYear: { from: string; to: string; points: ChartPoint[] };
  totals: ChartPoint;
  previousTotals: ChartPoint;
  lastYearTotals: ChartPoint;
  catalogs: {
    key: string;
    name: string;
    color: string;
    icon: string;
    revenue: number;
    cost: number;
    profit: number | null;
    weightKg: number;
    packages: number;
    orders: number;
    sharePct: number;
    values: number[];
    weights: number[];
  }[];
  stores: {
    name: string;
    revenue: number;
    cost: number;
    profit: number | null;
    weightKg: number;
    packages: number;
    orders: number;
    sharePct: number;
    marginPct: number | null;
    markupPct: number | null;
    avgCheck: number | null;
  }[];
  items: ChartItem[];
  abc: {
    classes: Record<'A' | 'B' | 'C', ChartClassSummary>;
    cumulative: { name: string; value: number; cumPct: number; cls: 'A' | 'B' | 'C' }[];
  };
  xyz: {
    classes: Record<'X' | 'Y' | 'Z', ChartClassSummary>;
    buckets: number;
    classified: number;
  };
  matrix: { abc: 'A' | 'B' | 'C'; xyz: 'X' | 'Y' | 'Z'; count: number; revenue: number }[];
  costBreakdown: {
    name: string;
    catalog: string;
    soldKg: number;
    packages: number;
    revenue: number;
    raw: number;
    semi: number;
    tare: number;
    recipeCost: number;
    bookCost: number;
    diff: number;
    diffPct: number | null;
    shares: { raw: number; semi: number; tare: number };
  }[];
  costBreakdownNote: string;
  costCoverage: { ingredients: number; priced: number };
  stock: {
    asOf: string;
    total: number;
    totalQty: number | null;
    quantities: Record<string,number>;
    tracked: number;
    byCategory: { name: string; value: number; qty: number | null; quantities: Record<string,number>; items: number; belowMin: number }[];
    belowMin: { name: string; qty: number; min: number; unit: string; value: number }[];
    aging: {
      buckets: { label: string; value: number; qty: number | null; quantities: Record<string,number>; items: number }[];
      byCategory: { name: string; values: number[] }[];
      allocated: number;
      total: number;
    };
    trend: {
      key: string;
      label: string;
      opening: number;
      receipts: number;
      writeoffs: number;
      closing: number;
      openingQty: number;
      qty: number;
    }[];
    turnover: {
      key: string;
      label: string;
      cogs: number;
      avgStock: number;
      turns: number | null;
      days: number | null;
    }[];
    flow: {
      name: string;
      unit: string;
      category: string;
      receivedQty: number;
      receivedValue: number;
      writtenQty: number;
      writtenValue: number;
    }[];
    movements: number;
    firstMovement: string | null;
  };
  purchases: {
    months: { key: string; label: string; net: number; docs: number; items: number }[];
    total: number;
    docs: number;
    suppliers: { name: string; net: number; docs: number; items: number; sharePct: number }[];
    categories: { name: string; net: number; docs: number; sharePct: number }[];
    priceTrend: {
      name: string;
      unit: string;
      category: string;
      spend: number;
      points: { key: string; label: string; price: number; qty: number; spend: number; docs: number }[];
    }[];
    periods: { key: string; label: string }[];
  };
  writeoffs: {
    buckets: { key: string; label: string; cost: number; qty: number; docs: number }[];
    reasons: { label: string; code: string; cost: number; qty: number; docs: number; sharePct: number }[];
    total: number;
  };
  /** Графики техзадания, которые CRM сейчас не может построить, и почему. */
  unavailable: { title: string; spec: string; reason: string }[];
}


/** Средняя зарплата при 40-часовой неделе — база стоимости человеко-часа. */
export interface LaborSettings {
  monthlySalary: number;
}

/** Постоянные месячные расходы производства (разносятся по дням периода). */
export interface OverheadSettings {
  rentMonthly: number;
  electricityMonthly: number;
  taxesMonthly: number;
  salaryOtherMonthly: number;
  otherMonthly: number;
}

export interface EconomicsCategory {
  key: 'rent' | 'electricity' | 'taxes' | 'salaryOther' | 'other';
  label: string;
  monthly: number;
  total: number;
}

export interface EconomicsMonth {
  /** YYYY-MM. */
  key: string;
  days: number;
  revenue: number;
  materials: number;
  labor: number;
  laborHours: number;
  overhead: number;
  /** Выручка − сырьё − труд. */
  contribution: number;
  fullCost: number;
  available: number;
  marginPct: number | null;
  weightKg: number;
}

export interface EconomicsReport {
  from: string;
  to: string;
  salary: number;
  hourlyRate: number;
  overheads: {
    monthlyTotal: number;
    categories: EconomicsCategory[];
  };
  totals: {
    revenue: number;
    materials: number;
    labor: number;
    laborHours: number;
    overhead: number;
    contribution: number;
    fullCost: number;
    available: number;
    marginPct: number | null;
    weightKg: number;
    orders: number;
    perKg: { fullCost: number; overhead: number; available: number; labor: number } | null;
  };
  months: EconomicsMonth[];
  coverage: {
    missingRevenue: number;
    laborPositions: number;
    laborWithHours: number;
  };
}

export interface LaborMonth {
  key: string;
  label: string;
  laborHours: number;
  laborCost: number;
  laborPerKg: number | null;
  laborSharePct: number | null;
  revenue: number;
  fullRevenue: number;
  fullCost: number;
  marginAfterLaborPct: number | null;
}

export interface LaborProduct {
  name: string;
  catalog: string;
  laborHours: number;
  laborCost: number;
  weightKg: number;
  revenue: number;
  laborPerKg: number | null;
  laborSharePct: number | null;
  marginAfterLaborPct: number | null;
}

/** Ответ /api/reports/labor — труд по рецептурам и средней зарплате. */
export interface LaborReport {
  salary: number;
  hourlyRate: number;
  monthlyHours: number;
  totals: {
    laborHours: number;
    laborCost: number;
    laborPerKg: number | null;
    laborSharePct: number | null;
    fullRevenue: number;
    fullCost: number;
    profitAfterLabor: number | null;
    marginAfterLaborPct: number | null;
    revenue: number;
    weightKg: number;
  };
  months: LaborMonth[];
  products: LaborProduct[];
  catalogs: LaborProduct[];
  coverage: {
    positions: number;
    withLabor: number;
    revenue: number;
    laborRevenue: number;
    fullRevenue: number;
    fullCost: number;
  };
}

/** Уведомление офиса (изменения Google-таблицы и пр.). */
export interface NotificationItem {
  id: number;
  createdAt: string;
  kind: string;
  title: string;
  body: string;
  link: string | null;
  readAt: string | null;
}

export interface NotificationsResponse {
  unread: number;
  items: NotificationItem[];
}

/** Подписка браузера на Web Push (как отдаёт PushSubscription.toJSON()). */
export interface PushSubscriptionJson {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** Изменение ячейки Google-таблицы между синками. */
export interface SheetChangeItem {
  id: number;
  detectedAt: string;
  syncLogin: string | null;
  tabName: string;
  deliveryDate: string | null;
  cell: string | null;
  rowLabel: string;
  columnLabel: string;
  changeKind: 'qty' | 'name' | 'cell' | 'tab_added' | 'tab_removed';
  storeId: number | null;
  storeCode: string | null;
  packagingId: number | null;
  oldValue: string | null;
  newValue: string | null;
}

export interface SheetChangesResponse {
  from: string;
  to: string;
  total: number;
  items: SheetChangeItem[];
  tabs: string[];
}


/** Время фиксации Otpremnica (HH:MM, Белград). */
export interface DocumentsSettings {
  issueTime: string;
}

/** Как часто автообновлять Google-таблицу (минуты; 0 — только вручную). */
export interface SheetSettings {
  syncMinutes: number;
}
