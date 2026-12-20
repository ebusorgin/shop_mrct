import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Client, type Pool } from 'pg';
import { chromium, type Browser, type Page } from 'playwright-core';
import type { TestContext } from 'node:test';

// Для ручного запуска на локальном снимке. В CI нет этого кластера и клиентских данных.
const root = resolve(__dirname, '../../../.devtools');
const local = join(root, 'crm-local');
const bin = join(root, 'pg18/pgsql/bin');
const endpoint = {host:'127.0.0.1', port:55332, user:'postgres'};

export async function store103Fixture(t: TestContext) {
  const password = readFileSync(join(local,'dbpw'),'utf8').trim();
  const admin = new Client({...endpoint, password, database:'postgres'});
  await admin.connect();
  const created:string[]=[];
  let server:Server|undefined, browser:Browser|undefined, pool:Pool|undefined, cache:Pool|undefined;
  t.after(async()=>{
    try {
      await browser?.close();
      if (server) await new Promise<void>(done=>server!.close(()=>done()));
      await Promise.all([pool?.end(), cache?.end()]);
    } finally {
      try {
        for (const db of created) {
          assert.match(db,/^mix_test_103_[a-f0-9]{16}_(crm|sheets)$/);
          await admin.query('drop database '+db);
        }
      } finally { await admin.end(); }
    }
  });
  const {rows:[state]}=await admin.query(`select current_setting('data_directory') dir, inet_server_addr() ip`);
  assert.equal(state.ip,endpoint.host);
  assert.equal(resolve(state.dir),join(local,'data'));
  const base='mix_test_103_'+randomBytes(8).toString('hex');
  // Не трогаем активные подключения CRM. Дамп проходит в памяти, в лог попадают только итоги.
  const env={...process.env, PGHOST:endpoint.host,PGPORT:String(endpoint.port),PGUSER:endpoint.user,PGPASSWORD:password};
  const options={env,windowsHide:true,maxBuffer:256*1024*1024};
  for (const suffix of ['crm','sheets']) {
    const db=base+'_'+suffix;
    const data=execFileSync(join(bin,'pg_dump.exe'),['-Fc','-Z1','--no-owner','--no-acl','--lock-wait-timeout=3s','snapshot_1220_'+suffix],
      {...options,env:{...env,PGOPTIONS:'-c default_transaction_read_only=on'}});
    await admin.query('create database '+db+' template template0');
    created.push(db);
    execFileSync(join(bin,'pg_restore.exe'),['-1','--no-owner','--no-acl','-d',db],{...options,input:data});
  }
  Object.assign(process.env,{PGHOST:endpoint.host,PGPORT:String(endpoint.port),PGUSER:endpoint.user,PGPASSWORD:password,
    PGDATABASE:created[0], PG_SHEETS_DATABASE:created[1],LOG_LEVEL:'silent',COOKIE_SECURE:'true',OPENAI_API_KEY:''});
  const {config}=await import('../../src/config');
  Object.assign(config,{pilot:true,allowNegativeStock:false,trustProxy:false,googleCredentials:join(local,'disabled'),
    openaiKey:'',jobs:{importQueue:false,documents:false,sheetWatcher:false,push:false,expiry:false}});
  ({pool}=await import('../../src/db'));
  ({sheetsPool:cache}=await import('../../src/db-sheets'));
  for(const [i,db] of [pool,cache].entries()){
    assert.equal((await db.query('select current_database() db')).rows[0].db,created[i]);
  }
  // Обновлять разрешено только уникальную тестовую БД, проверенную выше.
  const {applyMigrations}=await import('../../src/init-db');
  const client=await pool.connect();
  try { await applyMigrations(client,config.migrationsDir); }
  finally { client.release(); }
  const {createApp}=await import('../../src/app');
  server=createApp().listen(0,endpoint.host);
  await once(server,'listening');
  const addr=server.address();
  assert.ok(addr && typeof addr!=='string');
  const origin='http://mixpilot.localhost:'+addr.port;
  browser=await chromium.launch({channel:'chrome',headless:true,args:['--host-resolver-rules=MAP mixpilot.localhost 127.0.0.1, MAP * ~NOTFOUND']});
  const errors:string[]=[];
  async function login(name:'pilot-admin'|'store901'){
    const page=await browser!.newPage({serviceWorkers:'block',viewport:{width:1440,height:900}});
    page.setDefaultTimeout(15000);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('response',r=>{if(r.status()>=500) errors.push(r.url()+' '+r.status());});
    await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
    await page.goto(origin+'/login');
    await page.fill('[name=login]',name);
    await page.fill('[name=password]',readFileSync(join(local,name==='store901'?'store901':'admin'),'utf8').trim());
    await page.click('button[type=submit]');
    await page.waitForURL(origin+(name==='store901'?'/store':'/'));
    const {user}=await api(page,'auth/me');
    assert.equal(user.storeId,name==='store901'?103:null);
    assert.equal(user.isAdmin,name==='pilot-admin');
    return page;
  }
  const store=await login('store901'), office=await login('pilot-admin');
  return {pool,store,office,origin,errors};
}

// Те же сессии Chrome, тот же Express. Не подменяем ни ответы API, ни коды ошибок.
export async function api(page:Page,route:string,body?:object,status=200,method=body?'POST':'GET') {
  const r=await page.evaluate(async({route,body,method})=>{
    const res=await fetch('/api/'+route,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    return {status:res.status,data:await res.json()};
  },{route,body,method});
  assert.equal(r.status,status,route+' '+r.status+' '+(r.data?.error||''));
  return r.data;
}
