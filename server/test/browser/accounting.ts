import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { productionScenario } from '../helpers/production';
import { accountingFixture } from '../helpers/accounting';

const f = accountingFixture();

// Домен нужен для флага пилота в Angular. Все запросы перехватываются до навигации.
// Статика берётся из локальной сборки, API работает с двумя одноразовыми базами.
const origin = 'https://mixpilot.localhost';
async function localBrowser(run:(page:Page,click:(name:string)=>Promise<void>)=>Promise<void>,expectedErrors:string[]=[],role:'admin'|'north'='admin',
    beforeReply?:(path:string)=>Promise<void>) {
  const root = resolve(__dirname,'../../../client/dist/crm/browser');
  const browser = await chromium.launch({ channel:'chrome', headless:true, args:['--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({serviceWorkers:'block',viewport:{width:1366,height:860}});
    page.setDefaultTimeout(8000);
    const errors:string[] = [];
    page.on('pageerror',e=>errors.push(e.message));
    await page.context().route('**/*',async route => {
      const r = route.request();
      const url = new URL(r.url());
      if (url.origin!==origin) return route.abort();
      if (url.pathname.startsWith('/api/')) {
        const response = await f.api(role,url.pathname.slice(5)+url.search,
          r.postData() ? r.postDataJSON() : undefined,r.method(),r.headers()['idempotency-key']);
        await beforeReply?.(url.pathname);
        if (response.status>=400) errors.push(url.pathname+' '+response.status);
        return route.fulfill({status:response.status,body:Buffer.from(await response.arrayBuffer()),
          contentType:response.headers.get('content-type') || 'application/json'});
      }
      const path = r.isNavigationRequest() ? 'index.html' : url.pathname.slice(1);
      if (!/^[a-z0-9_./-]+$/i.test(path) || path.includes('..')) return route.abort();
      return route.fulfill({path:resolve(root,path)});
    });
    const click = async (name:string) => page.getByRole('button',{name,exact:true}).first().click();
    await run(page,click);
    assert.deepEqual(errors,expectedErrors);
  } finally {
    await browser.close();
  }
}

test('Склад в браузере · сверка, порча, журнал по ID и приёмка двух серий', async () => {
  const { tx } = await import('../../src/db');
  const { applyMovement } = await import('../../src/services/stock');
  await tx(c => applyMovement(c,{productId:f.cabbage,type:'receipt',delta:100,unitCost:2}));
  await localBrowser(async(page,click)=>{
    await page.goto(origin+'/stock?tab=items&reconcile=-1');
    await page.locator('.cat-row').first().waitFor();
    await page.waitForTimeout(300);
    const counters=await page.locator('.cat-row').evaluateAll(els=>els.map(e=>({
      name:e.querySelector('.cat-nm')?.textContent?.trim()||'',
      cnt:Number(e.querySelector('.cnt')?.textContent?.trim()||0),
    })));
    const headCount=Number((await page.locator('.head .muted').first().innerText()).replace(/\D+/g,''));
    assert.equal(headCount,counters[0].cnt,'все позиции совпадают со списком');
    assert.equal(counters.filter(c=>c.name!=='Все позиции').reduce((s,c)=>s+c.cnt,0),counters[0].cnt,
      'сумма категорий и «Без категории» совпадает с итогом');
    await click('Партии');
    await click('Начать сверку');
    await page.getByLabel('Дата поступления').fill('2024-06-05');
    await page.getByLabel('Годен до').fill(f.later);
    await page.getByLabel('Серия поставщика').fill('TEST-OPEN');
    await page.getByLabel('Основание сверки').fill('Контроль');
    await click('Подтвердить партии');
    const part = page.locator('.lot').filter({hasText:'TEST-OPEN'});
    await part.getByRole('button',{name:'Оформить акт'}).click();
    await page.locator('.sheet select').selectOption('loss');
    await page.locator('.sheet input[type=number]').fill('5');
    await page.getByLabel('Основание акта').fill('Тестовая порча');
    await click('Утвердить акт');
    await part.getByText(/Тестовая порча/).waitFor();
    await part.getByRole('link',{name:'Движения партии'}).click();
    await page.waitForURL(/tab=journal.*lotId=/);
    await page.getByText(/Тестовая порча/).waitFor();
    const [balance] = await f.balances();
    assert.deepEqual([balance.qty,balance.lots,balance.journal],[10095,10095,10095]);

    await page.setViewportSize({width:390,height:844});
    await page.goto(origin+'/waybills?panel=new');
    await page.getByPlaceholder('напр. 1042').fill('TEST-BROWSER');
    await page.locator('.m-prod').selectOption({index:1});
    await page.locator('.m-unit').selectOption({label:'г'});
    await page.locator('.m-qty').fill('100');
    await page.locator('.m-price').fill('1');
    await click('+ Разделить на партии');
    for (const [i,qty] of ['40','60'].entries()) {
      const parts = page.locator('.parts').nth(i);
      await parts.getByLabel('Часть '+(i+1)).fill(qty);
      await parts.getByLabel('Серия поставщика').fill('NEW-'+i);
      await parts.getByLabel('Годен до').fill(f.later);
    }
    await click('Приходовать на склад');
    await page.getByText(/TEST-BROWSER приходована/).waitFor();
    const {rows} = await f.pool.query("select qty::int from stock_lots where supplier_batch like 'NEW-%' order by id");
    assert.deepEqual(rows,[{qty:40},{qty:60}]);
  });
});

test('Производство в браузере · согласование пустого комплекта и сверка цены после изменения',async()=>{
  await f.pool.query('delete from product_sku_packages where sku_id=1');
  await localBrowser(async(page,click)=>{
    await page.goto(origin+'/production?date='+f.date);
    const confirm=page.getByRole('button',{name:'Подтвердить для выпуска'});
    await confirm.waitFor();
    assert.equal(await confirm.isDisabled(),true);
    const accept=page.getByLabel(/Подтверждаю отпуск без тары/);
    await accept.check();
    await f.pool.query('update product_skus set price=170 where id=1');
    await confirm.click();
    await page.getByRole('alert').filter({hasText:'150 → 170'}).waitFor();
    await click('Обновить');
    await accept.waitFor();
    assert.equal(await accept.isChecked(),false);
    await accept.check();
    await confirm.click();
    await page.getByText('Отпуск без тары подтверждён').waitFor();
  },['/api/production/confirm 409']);
});

test('Производство в браузере · замена партии требует сверки и повторного расчёта',async()=>{
  const {tx}=await import('../../src/db');
  const {receiveWithLot}=await import('../../src/services/stock');
  await localBrowser(async(page,click)=>{
    await page.goto(origin+'/production?date='+f.date);
    await click('Подтвердить для выпуска');
    await page.getByLabel('Годен до').fill(f.later);
    await click('Рассчитать расход');
    const post=page.getByRole('button',{name:'Провести выпуск'});
    await post.waitFor();
    const lotId=await tx(c=>receiveWithLot(c,{productId:f.cabbage,type:'receipt',delta:1000,unitCost:0.08,
      supplierBatch:'C-02',expiresOn:f.date}));
    await post.click();
    const alert=page.getByRole('alert');
    await alert.waitFor();
    assert.match(await alert.innerText(),new RegExp('Отбор для «Капуста» .*→ №'+lotId+' '));
    assert.equal(await post.isDisabled(),true);
    assert.equal((await f.pool.query('select 1 from pilot_batches')).rowCount,0);
    await click('Пересчитать расход');
    await post.click();
    await page.getByText(/Выпущена партия №/).waitFor();
    assert.equal((await f.pool.query('select 1 from pilot_batch_inputs where lot_id=$1',[lotId])).rowCount,1);
  },['/api/production/produce 409']);
});

test('Производство в браузере · подтверждение, выпуск и отгрузка одной из двух упаковок',async()=>{
  await localBrowser(async(page,click)=>{
    await page.goto(origin+'/production?date='+f.date);
    await click('Подтвердить для выпуска');
    await page.getByLabel('Годен до').fill(f.later);
    await click('Рассчитать расход');
    await click('Провести выпуск');
    await page.getByLabel('Резерв, уп.').fill('1');
    await click('В резерв');
    await click('Собрать');
    await page.setViewportSize({width:390,height:844});
    await click('Погрузить');
    await click('Отправить и выписать накладную');
    await page.getByRole('link',{name:'Открыть накладную'}).waitFor();
    assert.equal(await page.locator('.line.sel').getByText(/Осталось/).innerText(),'Осталось 1');
    await click('Происхождение');
    await page.locator('#trace').getByText(/Магазин №901/).waitFor();
    const {rows:[d]} = await f.pool.query('select lines from order_documents where store_id=901');
    assert.equal(d.lines[0].packQty,1);
    assert.equal(d.lines[0].batches[0].qty,1);
  });
});

const {confirm,produce,ship,read}=productionScenario(f);

test('R13 · смешанная дата сохраняет точку при обоих порядках загрузки и при скачивании',async()=>{
  await confirm(1);
  let gate:(path:string)=>Promise<void>=async()=>{};
  await localBrowser(async(page)=>{
    const select=page.getByLabel('Магазин отчёта');
    const pdf=page.getByRole('button',{name:/Скачать PDF/});
    const writeoff=page.getByRole('button',{name:/Списать со склада/});
    const url=origin+'/orders/report?date='+f.date+'&storeId=901';
    for (const shipped of [false,true]) {
      if (shipped) await ship(1,await produce(1,1),2);
      for (const pointsFirst of [true,false]) {
        const fast=pointsFirst?'/api/points':'/api/orders/report';
        const slow=pointsFirst?'/api/orders/report':'/api/points';
        const ready=page.waitForResponse(r=>new URL(r.url()).pathname===fast);
        const done=page.waitForResponse(r=>new URL(r.url()).pathname===slow);
        gate=async path=>{
          if (path===slow) await (await ready).finished();
        };
        await page.goto(url);
        await (await done).finished();
        await select.locator('option').filter({hasText:/TEST-901/}).waitFor({state:'attached'});
        assert.equal(await select.inputValue(),'901');
        assert.equal(await writeoff.count(),0);
        assert.equal(await page.locator('article.sheet').count(),shipped?1:0);
        if (!shipped) {
          await page.getByText('Заказ подтверждён. Ожидается отгрузка').waitFor();
          assert.equal(await pdf.isDisabled(),true);
        } else {
          const pdfResponse=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/orders/report/pdf');
          const downloaded=page.waitForEvent('download');
          await pdf.click();
          const document=await pdfResponse;
          assert.equal(new URL(document.url()).searchParams.get('storeId'),'901');
          assert.equal((await document.body()).subarray(0,4).toString(),'%PDF');
          await (await downloaded).delete();
        }
      }
    }
    await select.selectOption('902');
    const request=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/orders/delivery-writeoff/preview');
    await writeoff.click();
    const data=await (await request).json();
    assert.equal(data.storeId,902);
    assert.deepEqual(data.orders.map((o:{storeId:number})=>o.storeId),[902]);
  },[],'admin',path=>gate(path));
});

test('Otpremnica · временная правка номера и даты влияет на печать и PDF, но не сохраняется',async()=>{
  const {confirm,produce,ship}=productionScenario(f);
  await confirm(1);
  await ship(1,await produce(1,1),2);
  const before=(await read(f.api('office','orders/report?date='+f.date+'&storeId=901'))).documents[0];
  await localBrowser(async(page)=>{
    await page.goto(origin+'/orders/report?date='+f.date+'&storeId=901');
    const head=page.locator('article.sheet .head-edit');
    await head.first().waitFor();
    const popup=page.locator('.qty-pop');
    await head.nth(0).click();
    await popup.getByText('Не сохраняется в базе — влияет только на печать и скачивание PDF.').waitFor();
    await popup.locator('input.head-text').fill('2026-999');
    await popup.getByRole('button',{name:'Сохранить',exact:true}).click();
    await head.nth(0).filter({hasText:'2026-999'}).waitFor();
    await head.nth(1).click();
    await popup.locator('input.head-date').fill('2031-05-06');
    await popup.getByRole('button',{name:'Сохранить',exact:true}).click();
    await head.nth(1).filter({hasText:'06.05.2031'}).waitFor();
    assert.equal(await page.locator('article.sheet').getAttribute('aria-label'),'Otpremnica 2026-999');
    const {doc_no,delivery_date}=((await f.pool.query(
      'select doc_no, delivery_date::text from store_orders where store_id=901 and delivery_date=$1',
      [f.date])).rows[0]);
    assert.equal(Number(doc_no),Number(before.number.split('-')[1]));
    assert.equal(delivery_date,before.deliveryDate);
    const again=(await read(f.api('office','orders/report?date='+f.date+'&storeId=901'))).documents[0];
    assert.equal(again.number,before.number);
    assert.equal(again.deliveryDate,before.deliveryDate);
    const pdfResponse=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/orders/report/pdf');
    const downloaded=page.waitForEvent('download').catch(e=>e);
    await page.getByRole('button',{name:/Скачать PDF/}).click();
    const response=await pdfResponse;
    const dl=await downloaded;
    assert.ok(!(dl instanceof Error),String(dl));
    assert.equal(response.status(),200);
    const url=new URL(response.url());
    assert.deepEqual(JSON.parse(url.searchParams.get('overrides')||'{}'),{
      [before.orderId]:{number:'2026-999',date:'2031-05-06'},
    });
    assert.equal((await response.body()).subarray(0,4).toString(),'%PDF');
    assert.equal(dl.suggestedFilename(),'Otpremnica-2026-999.pdf');
    await dl.delete();
    const encoded=encodeURIComponent(JSON.stringify({[before.orderId]:{number:'2026-999',date:'2031-05-06'}}));
    const direct=await f.api('admin','orders/report/pdf?date='+f.date+'&storeId=901&overrides='+encoded);
    assert.equal(direct.status,200);
    assert.match(direct.headers.get('content-disposition')||'',/Otpremnica-2026-999\.pdf/);
    const own=await f.api('north','store/orders/report/pdf?date='+f.date+'&overrides='+
      encodeURIComponent(JSON.stringify({[before.orderId]:{number:'2026-998'}})));
    assert.equal(own.status,200);
    assert.match(own.headers.get('content-disposition')||'',/Otpremnica-2026-998\.pdf/);
  });
});

test('R14 · магазин сохраняет комментарий, а архивную строку снимает только явно',async()=>{
  await f.pool.query('insert into store_order_items(order_id,packaging_id,qty) values(1,2,3); update product_skus set archived=true,is_active=false where id=2');
  await localBrowser(async(page,click)=>{
    await page.goto(origin+'/store/orders?date='+f.date);
    await page.locator('.unavailable').getByText(/Недоступна для заказа/).waitFor();
    await page.locator('#order-comment').fill('Оставить у двери');
    const save=async()=>{
      const response=page.waitForResponse(r=>r.url().includes('/orders/current') && r.request().method()==='PUT');
      await click('Сохранить изменения');
      assert.equal((await response).status(),200);
    };
    await save();
    assert.deepEqual((await f.northQty()).sort(),[2,3]);
    await click('Удалить из заказа');
    await save();
    assert.deepEqual(await f.northQty(),[2]);
  },[],'north');
});

test('R1 · магазин сверяет конфликт и сохраняет свой комментарий с новым количеством',async()=>{
  await localBrowser(async(page,click)=>{
    await page.goto(origin+'/store/orders?date='+f.date);
    await page.locator('#order-comment').fill('Приём утром');
    const {documents}=await read(f.api('office','orders/report?date='+f.date+'&storeId=901'));
    await read(f.api('office','orders/report/line',{orderId:1,packagingId:1,qty:7,orderVersion:documents[0].orderVersion},'PUT'));
    await click('Сохранить изменения');
    await click('Загрузить состав и оставить мой комментарий');
    await page.getByRole('button',{name:'Сохранить изменения'}).waitFor();
    assert.equal(await page.locator('#order-comment').inputValue(),'Приём утром');
    const response=page.waitForResponse(r=>r.url().includes('/orders/current') && r.request().method()==='PUT');
    await click('Сохранить изменения');
    const {order}=await (await response).json();
    assert.equal(order.comment,'Приём утром');
    assert.equal(order.items[0].qty,7);
  },['/api/store/orders/current 409'],'north');
});

test('R7 · из карточки сырья видны поступления всей серии и отгруженная точка',async()=>{
  await confirm(1);
  await ship(1,await produce(1,1),1);
  await localBrowser(async(page,click)=>{
    await page.goto(origin+'/stock?tab=items&reconcile='+f.cabbage);
    await click('Партии');
    await page.locator('.lot').filter({hasText:'C-01'}).getByRole('link',{name:'Вся серия поставщика'}).click();
    const trace=page.locator('#trace');
    await trace.getByText(/Серия C-01/).waitFor();
    await trace.getByText(/Магазин №901/).waitFor();
    assert.match(await trace.innerText(),/PILOT-001/);
  });
});

test('В1 · приёмка на телефоне, разбор недостачи в офисе и сверка магазина',async()=>{
  const {confirm,produce,ship,read}=productionScenario(f);
  await confirm(1);
  await ship(1,await produce(1,1),2);
  await localBrowser(async(page,click)=>{
    await page.setViewportSize({width:390,height:844});
    await page.goto(origin+'/store');
    await click('Начать приёмку');
    await page.getByLabel('Принято',{exact:true}).fill('1');
    const submit=page.getByRole('button',{name:'Провести приёмку'});
    assert.ok(await submit.isDisabled());
    await page.getByLabel('Причина расхождения').fill('Одной упаковки нет');
    await submit.click();
    await page.getByText('На разборе 1 уп.').waitFor();
    await page.reload();
    await page.getByText(/Принято 1 · Доступно 1/).waitFor();
  },[],'north');
  await localBrowser(async(page,click)=>{
    await page.goto(origin+'/production?date='+f.date);
    await page.getByText('Приёмка магазинами · все точки').click();
    await click('Разобрать');
    await page.getByLabel('Основание решения').fill('Сверено с водителем');
    await click('Подтвердить решение');
    await page.getByText('Открытых расхождений нет').waitFor();
  });
  const [row]=await read(f.api('north','receipts'));
  assert.deepEqual([row.shortage,row.available,row.unresolved],[1,1,0]);
});

test('В3 · карантин и слепой пересчёт с телефона, решение и списание в офисе',async()=>{
  const {confirm,produce,ship,read}=productionScenario(f);
  await confirm(1);
  await ship(1,await produce(1,1),2);
  const [receipt]=await read(f.api('north','receipts'));
  await read(f.api('north','receipts',{id:receipt.id,accepted:2,damaged:0,refused:0,excess:0,reason:'',key:'browser-recv-001'}));
  await localBrowser(async(page,click)=>{
    await page.setViewportSize({width:390,height:844});
    await page.goto(origin+'/store');
    await page.getByText('На складе 2 · Карантин 0 · Доступно 2').waitFor();
    await click('В карантин');
    await page.getByLabel('Количество').fill('1');
    await page.getByLabel('Причина').fill('Плесень на упаковке');
    await click('Заморозить');
    await page.getByText('На складе 2 · Карантин 1 · Доступно 1').waitFor();
    await click('Начать слепой пересчёт');
    await page.locator('app-store-losses .line input[type=number]').fill('1');
    await click('Отправить пересчёт');
    await page.getByText('Ожидает утверждения офисом').waitFor();
  },[],'north');
  await localBrowser(async(page,click)=>{
    await page.goto(origin+'/production?date='+f.date);
    await page.locator('summary').filter({hasText:'Потери, карантин и пересчёт · все точки'}).click();
    await page.getByText('Ожидалось 2').waitFor();
    await page.getByText('Факт 1').waitFor();
    await page.getByPlaceholder('Основание утверждения').fill('Сверено с полкой');
    await click('Утвердить пересчёт');
    await page.getByText('Пересчёт утверждён, остаток скорректирован').waitFor();
    await click('Решение по карантину');
    await page.getByLabel('Причина').fill('Утилизация испорченной упаковки');
    await click('Подтвердить решение');
    await page.getByText('Потери списаны').waitFor();
  });
  const [row]=await read(f.api('north','losses'));
  assert.deepEqual([row.accepted,row.onHand,row.frozen,row.available],[2,0,0,0]);
  const events=await read(f.api('north','losses/events?allocationId='+receipt.id));
  assert.deepEqual(events.map((e:{kind:string})=>e.kind),['writeoff','shortage','hold']);
});

test('Этап 1 · готовая продукция в браузере: реестр, сроки, карточка и происхождение',async()=>{
  const {confirm,produce,ship}=productionScenario(f);
  await confirm(1);
  const batch=await produce(1,1);
  await ship(1,batch,1);
  const {rows:[d]}=await f.pool.query(
    `select ((clock_timestamp() at time zone 'Europe/Belgrade')::date + 3)::text as soon`);
  await f.pool.query('update pilot_batches set expires_on=$1 where id=$2',[d.soon,batch]);
  await localBrowser(async(page)=>{
    await page.goto(origin+'/');
    await page.getByText('🏭 Готовая продукция').waitFor();
    await page.goto(origin+'/stock?tab=finished');
    const row=page.locator('.finished-row').filter({hasText:'Салат с морковью'});
    await row.waitFor();
    await row.getByText('скоро 3 дн.').waitFor();
    await page.getByLabel('Статус').selectOption('expired');
    await page.getByText('Партий готовой продукции нет').waitFor();
    await page.getByLabel('Статус').selectOption('soon');
    await row.waitFor();
    await row.getByRole('button',{name:'Карточка'}).click();
    await page.locator('.finished-locations').getByText('Учебный Север').waitFor();
    await page.locator('.finished-card').getByRole('link',{name:'Происхождение'}).click();
    await page.waitForURL(/\/production\?batchId=\d+/);
    await page.locator('#trace').getByText(/Салат с морковью/).first().waitFor();
  });
});

test('Этап 2 · карантин, списание, журнал и слепой пересчёт центра в браузере',async()=>{
  const {confirm,produce,read}=productionScenario(f);
  await f.pool.query('update store_order_items set qty=4 where order_id=1');
  await confirm(1);
  const batch=await produce(1,1,{planned:4,output:4});
  await localBrowser(async(page,click)=>{
    await page.goto(origin+'/stock?tab=finished');
    const row=page.locator('.finished-row').filter({hasText:'Салат с морковью'});
    await row.waitFor();
    await row.getByRole('button',{name:'В карантин'}).click();
    const holdForm=page.locator('.finished-action-form').first();
    await holdForm.getByLabel('Количество').fill('1');
    await holdForm.getByLabel('Причина').fill('Плесень на упаковке');
    await holdForm.getByRole('button',{name:'Заморозить'}).click();
    await row.getByRole('button',{name:'Решение по карантину'}).waitFor();
    await row.getByRole('button',{name:'Решение по карантину'}).click();
    const decisionForm=page.locator('.finished-action-form').first();
    await decisionForm.getByLabel('Причина').fill('Утилизация испорченной упаковки');
    await decisionForm.getByRole('button',{name:'Подтвердить решение'}).click();
    await row.getByText('Списано в центре: 1').waitFor();
    await click('Журнал движений');
    await page.locator('.finished-movement-row').first().waitFor();
    await page.getByLabel('Операция').selectOption('writeoff');
    await click('Найти');
    await page.waitForFunction(()=>document.querySelectorAll('.finished-movement-row').length===1);
    const writeRow=page.locator('.finished-movement-row').filter({hasText:'Списание'});
    await writeRow.waitFor();
    await writeRow.getByText(/Утилизация испорченной упаковки/).waitFor();
    await click('Пересчёт центра');
    await click('Начать пересчёт центра');
    const count=page.locator('.central-count').first();
    await count.waitFor();
    await count.locator('.central-count-line input').first().fill('2');
    await count.getByRole('button',{name:'Отправить пересчёт'}).click();
    await count.getByPlaceholder('Основание утверждения').fill('Сверено с полкой');
    await count.getByRole('button',{name:'Утвердить пересчёт'}).click();
    await count.getByText(/Отклонение:/).waitFor();
  });
  const data=await read(f.api('admin','production/stock'));
  const row=data.rows.find((r:{batchId:number})=>r.batchId===batch);
  assert.ok(row);
  assert.deepEqual([row.remaining,row.centralFrozen,row.centralWrittenOff,row.centralAdjusted],[2,0,1,-1]);
  const journal=await read(f.api('admin','production/movements?batchId='+batch));
  const kinds=journal.map((m:{kind:string})=>m.kind);
  for(const kind of ['produce','hold','writeoff','shortage']) assert.ok(kinds.includes(kind),kind);
});

test('Этап 3 · настройки сроков, отчёт и уведомления в браузере',async()=>{
  const {confirm,produce,read}=productionScenario(f);
  await f.pool.query('update store_order_items set qty=2 where order_id=1');
  await confirm(1);
  const batch=await produce(1,1);
  await read(f.api('admin','production/stock/hold',{
    batchId:batch,qty:1,reasonCode:'spoilage',reason:'Плесень на упаковке',key:'b3-hold-0001',
  }));
  await read(f.api('admin','production/stock/writeoff',{
    batchId:batch,qty:1,reasonCode:'spoilage',reason:'Утилизация на складе',key:'b3-wr-0001',
  }));
  await f.pool.query(`update pilot_batches set expires_on=(${`(clock_timestamp() at time zone 'Europe/Belgrade')::date`} + 2) where id=$1`,[batch]);
  await localBrowser(async(page,click)=>{
    await page.goto(origin+'/settings');
    await page.locator('#settings-tab-expiry').click();
    await page.getByLabel('Окно предупреждения, дней').fill('5');
    await page.getByLabel('Минимальный срок при отгрузке, дней').fill('2');
    await page.getByLabel('Считать дату «Годен до» включительно').check();
    await click('Сохранить');
    await page.getByText('Сроки годности сохранены').waitFor();
    await page.goto(origin+'/stock?tab=finished');
    await page.locator('.finished-row').filter({hasText:'Салат с морковью'}).getByText('скоро 2 дн.').waitFor();
    await click('Отчёт');
    await page.locator('.finished-report').waitFor();
    await page.getByText('Окно предупреждения: 5 дн. · Мин. срок при отгрузке: 2 дн. · «Годен до» включительно: да').waitFor();
    await page.locator('.finished-report-expiring-row').filter({hasText:'Салат с морковью'}).waitFor();
    const loss=page.locator('.finished-report-loss-row').filter({hasText:'Утилизация на складе'});
    await loss.waitFor();
    assert.match(await loss.innerText(), /Списан/);
    await click('Проверить сроки');
    await page.getByText('Проверка уведомлений: создано 1').waitFor();
  },['/api/settings/sheet 403']);
  const settings=await read(f.api('admin','settings/finished-expiry'));
  assert.deepEqual(settings,{warningDays:5,minShelfDaysOnShip:2,expiryDateInclusive:true});
  const notices=await read(f.api('admin','notifications'));
  assert.ok(notices.items.some((n:{kind:string;link:string})=>n.kind==='expiry' && n.link.includes('status=soon')));
});

test('Рецепт · срок годности в днях подставляется в выпуск',async()=>{
  await f.pool.query("update products set shelf_life_days=7 where name='Салат с морковью'");
  await f.pool.query('update store_order_items set qty=2 where order_id=1');
  const {confirm}=productionScenario(f);
  await confirm(1);
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Belgrade'}).format(new Date());
  const d=new Date(today+'T00:00:00Z'); d.setUTCDate(d.getUTCDate()+7);
  const expected=d.toISOString().slice(0,10);
  await localBrowser(async(page)=>{
    await page.goto(origin+'/production?date='+f.date);
    await page.getByText(/Срок по рецепту: 7 дн\./).waitFor();
    assert.equal(await page.getByLabel('Годен до',{exact:true}).inputValue(),expected);
  });
});
