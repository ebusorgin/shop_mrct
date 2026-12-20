import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { AuthService } from '../core/auth.service';
import { StoreReceiptsComponent } from '../shared/store-receipts.component';
import { StoreLossesComponent } from '../shared/store-losses.component';
import { fmtMoney, fmtQty, httpErr } from '../core/format';

type Version = Record<string,string>;
interface OrderChoice { id:number; name:string; storeId:number; issued:boolean; confirmed:boolean; posted:boolean }
interface Card { id:number; name:string; unit:string; output:number; laborHours:number; shelfLifeDays:number|null }
interface Line {
  packagingId:number; name:string; nodeId:number; qtyBase:number; packQty:number; unitCode:string;
  lineVersion:number; sourceUnit:string; rounding:number; price:number; priceBasis:string;
  outstanding:number; unreserved:number; shipped:number; toProduce:number; recipe:{cards:Card[];packages:number[]};
}
interface Batch {
  id:number; orderId:number; productId:number; skuId:number|null; remaining:number; reserved:number;
  available:number; held:boolean; cost:number; qty:number; expiresOn:string; transit:number;
  unit:string; waste:number; producedOn:string; location:string;
}
interface Order extends OrderChoice {
  date:string; storeName:string; lines:Line[]; version:Version; revision:number; batches:Batch[];
  history:{revision:number;createdAt:string;login:string;source:string;lines:Line[]}[];
  cargoVersion:Version; allocations:{id:number;batchId:number;qty:number;state:string;valid:boolean;held:boolean;docNo:number}[];
}
interface Need {
  id:number; name:string; qty:number; unit:string; norm:number; available:number; enough:boolean;
  takes?:{lotId?:number;batchId?:number;qty:number;expiresOn?:string;unitCost:number}[];
}
function selection(row:Need) {
  return row.takes?.map(t=>'№'+(t.lotId??t.batchId)+' · '+t.qty+' '+row.unit+
    (t.expiresOn?' до '+t.expiresOn:'')+' по '+t.unitCost).join(', ') || 'нет';
}

interface Calculation {raws:Need[];preps:Need[];packs:Need[]; cost:number|null; complete:boolean;version:Version}
interface SeriesTrace {
  name:string; unit:string; series:string; supplier:string|null; pib:string|null;
  lots:{id:number; number:string; receivedOn:string; remaining:number; held:boolean; expiresOn:string|null}[];
  batches:Trace[];
}
interface Trace {
  id:number; name:string; unit:string; producedOn:string; expiresOn:string; qty:number; skuId:number|null;
  inputs:{lotId:number|null;prepId:number|null;packageId:number|null;qty:number;name:string;unit:string;series:string;receiptId:number|null;receivedOn:string|null;expiresOn:string|null}[];
  destinations:{storeId:number;storeName:string;state:string;qty:number;date:string;docNo:number|null}[];
}

@Component({
  selector:'app-production',standalone:true,
  imports:[CommonModule,FormsModule,RouterLink,StoreReceiptsComponent,StoreLossesComponent],
  templateUrl:'./production.component.html',
  styleUrl:'./production.component.css',
})
export class ProductionComponent implements OnInit {
  private http = inject(HttpClient);
  private route = inject(ActivatedRoute);
  private base = '/api/production/';
  private retry?:{body:string;key:string};
  auth = inject(AuthService);
  money=fmtMoney;
  fmt=fmtQty;
  today = new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Belgrade'}).format(new Date());
  date=this.route.snapshot.queryParamMap.get('date') || this.today;
  choices=signal<OrderChoice[]>([]);
  choice=0;
  plan=signal<Order|null>(null);
  line:Line|null=null;
  error=signal('');
  info=signal('');
  busy=signal(false);
  preview=signal<Calculation|null>(null);
  trace=signal<Trace[]|null>(null);
  series=signal<SeriesTrace|null>(null);
  edited=false;
  prepId:number|null=null;
  planned:number|null=null;
  output:number|null=null;
  producedOn=this.today;
  expiresOn='';
  waste:number|null=0;
  usePrep:Record<number,boolean>={};
  reserveQty:Record<number,number>={};
  holdReason='';
  withoutPackaging:Record<number,boolean>={};
  movement:Record<string,string>={reserved:'Резерв',picked:'Собрано',loaded:'Погружено',transit:'Отгружено'};
  sources:Record<string,string>={office:'Офис',store:'Магазин',sheet:'Таблица',confirm:'Подтверждение'};
  ngOnInit() {
    const raw = Number(this.route.snapshot.queryParamMap.get('lotId'));
    const series = Number(this.route.snapshot.queryParamMap.get('seriesLotId'));
    const batch = Number(this.route.snapshot.queryParamMap.get('batchId'));
    if (series) this.find('seriesLotId',series);
    else if (raw) this.find('lotId',raw);
    else if (Number.isSafeInteger(batch) && batch > 0) this.find('batchId',batch);
    else this.load();
  }
  private async task(run:()=>Promise<void>) {
    if (this.busy()) return;
    this.busy.set(true); this.error.set(''); this.info.set('');
    try { await run(); }
    catch (e) {
      const details=(e as {error?:{details?:{current?:Calculation|Order}}}).error?.details;
      let diff='';
      const prev=this.preview(), next=details?.current;
      if (next && 'lines' in next) {
        const current=this.plan();
        for (const l of next.lines) {
          const old=current?.lines.find(r=>r.packagingId===l.packagingId);
          if (!old) diff+=' Добавлено «'+l.name+'».';
          else {
            if (old.price!==l.price) diff+=' Цена «'+l.name+'» '+old.price+' → '+l.price+'.';
            if (old.packQty!==l.packQty) diff+=' Количество «'+l.name+'» '+old.packQty+' → '+l.packQty+' уп.';
          }
        }
        for (const l of current?.lines ?? []) {
          if (!next.lines.some(r=>r.packagingId===l.packagingId)) diff+=' Снято «'+l.name+'».';
        }
      }
      if (prev && next && 'raws' in next) {
        const changes:string[]=[];
        for (const group of ['raws','preps','packs'] as const) {
          next[group].forEach(n=>{
            const old=prev[group].find(p=>p.id===n.id);
            if (!old) return;
            if (n.available!==old.available) changes.push(n.name+' — '+old.available+' → '+n.available+' '+n.unit);
            const before=selection(old), after=selection(n);
            if (before!==after) changes.push('Отбор для «'+n.name+'» '+before+' → '+after);
          });
        }
        if (next.cost!==prev.cost) changes.push('Стоимость '+(prev.cost??'—')+' → '+(next.cost??'—'));
        diff=changes.length ? '. '+changes.join(', ') : '';
        this.edited=true;
      }
      this.error.set(httpErr(e)+diff);
    } finally { this.busy.set(false); }
  }
  load() {
    this.plan.set(null);this.preview.set(null);this.trace.set(null);this.choice=0;
    void this.task(async()=>{
      this.choices.set([]);
      const list=await firstValueFrom(this.http.get<OrderChoice[]>(this.base,{params:{date:this.date}}));
      this.choices.set(list);
      const first=list.find(o=>o.confirmed || (!o.issued && !o.posted)) ?? list[0];
      if(first){this.choice=first.id;await this.refresh();}
      else this.info.set('На эту дату нет заказов');
    });
  }
  select() {
    this.plan.set(null); this.preview.set(null); this.trace.set(null);
    void this.task(()=>this.refresh());
  }
  private async refresh() {
    const data=await firstValueFrom(this.http.get<Order>(this.base+'order',{params:{orderId:this.choice}}));
    this.plan.set(data);
    this.choices.update(list=>list.map(o=>o.id===this.choice ? {...o,confirmed:data.confirmed}:o));
    this.reserveQty={};this.withoutPackaging={};
    this.setLine(data.lines.find(l=>l.packagingId===this.line?.packagingId) ?? data.lines[0] ?? null);
  }
  readyToConfirm(p:Order) {
    return p.lines.length>0 && p.lines.every(l=>l.recipe.packages.length || this.withoutPackaging[l.packagingId]);
  }
  confirm(p:Order) {
    const withoutPackaging=p.lines.filter(l=>this.withoutPackaging[l.packagingId]).map(l=>l.packagingId);
    this.save('confirm',{version:p.version,withoutPackaging});
  }
  closed() {
    const o=this.choices().find(c=>c.id===this.choice);
    return !!this.plan()?.allocations.some(a=>a.state==='transit') || !!(o && !o.confirmed && (o.posted || o.issued));
  }
  shippable() {
    const a=this.plan()?.allocations ?? [];
    return a.length>0 && a.every(x=>x.valid && !x.held && x.state==='loaded');
  }
  setLine(l:Line|null) {
    this.line=l; this.prepId=null;this.expiresOn='';this.producedOn=this.today;this.waste=0;this.usePrep={};
    this.reset();
  }
  reset() {
    this.preview.set(null);this.usePrep={};
    if (!this.prepId && this.line?.recipe.packages.length) this.producedOn=this.today;
    const n=this.prepId ? this.preps().find(c=>c.id===this.prepId)?.output : this.line?.toProduce;
    this.planned=this.output=n && n>0 ? n : null;
    this.applyShelfLife();
  }
  /** Срок «Годен до» по рецептуре: дата производства + срок годности в днях. */
  private applyShelfLife() {
    const card = this.line?.recipe.cards.find(c=>c.id===(this.prepId ?? this.line?.nodeId));
    const days = card?.shelfLifeDays;
    if (!days || days < 1 || !this.producedOn) { this.expiresOn=''; return; }
    const d = new Date(this.producedOn+'T00:00:00Z');
    if (!Number.isFinite(d.getTime())) { this.expiresOn=''; return; }
    d.setUTCDate(d.getUTCDate()+days);
    this.expiresOn = d.toISOString().slice(0,10);
  }
  onProducedOn(value:string) { this.producedOn=value; this.applyShelfLife(); }
  shelfLifeDays(): number | null {
    const card = this.line?.recipe.cards.find(c=>c.id===(this.prepId ?? this.line?.nodeId));
    return card?.shelfLifeDays && card.shelfLifeDays > 0 ? card.shelfLifeDays : null;
  }
  productionWarning():string {
    if (!this.prepId && this.line) {
      if (this.producedOn>this.date) return 'Дата выпуска позже даты доставки. Проверьте заказ.';
      if (this.expiresOn && (this.expiresOn<=this.date || this.expiresOn<=this.today))
        return 'Срок готовой продукции должен быть позже сегодняшнего дня и даты доставки.';
      if (Math.max(this.planned??0,this.output??0)>this.line.toProduce)
        return 'Количество превышает остаток к выпуску.';
    }
    if (this.expiresOn && this.expiresOn<=this.producedOn) return 'Срок партии должен быть позже даты выпуска.';
    return '';
  }
  preps() { return this.line?.recipe.cards.filter(c=>c.id!==this.line?.nodeId) ?? []; }
  productUnit() {return this.preps().find(c=>c.id===this.prepId)?.unit ?? this.line?.unitCode;}
  batchName(b:Batch) {
    const lines=this.plan()?.lines ?? [];
    const l=lines.find(r=>r.packagingId===b.skuId);
    return l ? l.name+' · '+l.qtyBase+' '+l.unitCode :
      lines.flatMap(r=>r.recipe.cards).find(c=>c.id===b.productId)?.name ?? 'Заготовка №'+b.productId;
  }
  groups(p:Calculation) {
    return [{name:'Сырьё',rows:p.raws},{name:'Заготовки',rows:p.preps},{name:'Тара',rows:p.packs}].filter(x=>x.rows.length);
  }
  private body() {
    const calc=this.preview();
    const qty=(rows:Need[]|undefined)=>rows?.filter(r=>r.qty!==r.norm).map(r=>({id:r.id,qty:r.qty}));
    return {orderId:this.choice,skuId:this.line?.packagingId,prepId:this.prepId,
      planned:this.planned,output:this.output,waste:this.waste,expiresOn:this.expiresOn,producedOn:this.producedOn,
      usePrep:Object.keys(this.usePrep).map(Number).filter(id=>this.usePrep[id]),
      raw:qty(calc?.raws),packages:qty(calc?.packs),preps:qty(calc?.preps)};
  }
  calculate() {
    void this.task(async()=>{
      this.edited=true;
      const p=await firstValueFrom(this.http.post<Calculation>(this.base+'preview',this.body()));
      this.preview.set(p);this.edited=false;
    });
  }
  save(path:string,payload:object) {
    void this.task(async()=>{
      const data={orderId:this.choice,...payload};
      const body=JSON.stringify({path,data});
      if (body!==this.retry?.body) this.retry={body,key:crypto.randomUUID()};
      const r=await firstValueFrom(this.http.post<{batchId?:number;docNo?:number}>(this.base+path,{...data,key:this.retry.key}));
      this.info.set(path==='produce'?'Выпущена партия №'+r.batchId:path==='ship'?'Оформлена накладная №'+r.docNo:
        path==='confirm'?'Заказ передан в производство':'Изменения сохранены');
      this.preview.set(null);this.trace.set(null);this.holdReason='';
      await this.refresh();
      this.retry=undefined;
    });
  }
  produce() {this.save('produce',{...this.body(),version:this.preview()?.version});}
  action(action:string,allocationId:number){this.save('allocate',{action,allocationId});}
  find(kind:'lotId'|'batchId'|'seriesLotId',id:number) {
    void this.task(async()=>{
      this.trace.set(null);
      this.series.set(null);
      const result=await firstValueFrom(this.http.get<Trace[]|SeriesTrace>(this.base+'trace',{params:{[kind]:id}}));
      if (Array.isArray(result)) this.trace.set(result);
      else {
        this.series.set(result);
        this.trace.set(result.batches);
      }
      setTimeout(()=>document.getElementById('trace')?.scrollIntoView({block:'nearest'}));
    });
  }
}
