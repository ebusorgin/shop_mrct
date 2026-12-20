import { Component, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { AuthService } from '../core/auth.service';
import { httpErr } from '../core/format';

interface Receipt {
  id:number; number:string; date:string; store:string; name:string; batch:number; expires:string;
  blocked:boolean; received:string|null; shipped:number; accepted:number; available:number;
  damaged:number; refused:number; excess:number; missing:number; reason:string; hasPhoto:boolean;
  quarantined:number; unresolved:number; returned:number; shortage:number; resolution:string|null;
}

@Component({
  selector:'app-store-receipts',standalone:true,imports:[FormsModule],
  template:`
    <div class="bar">
      <h2>{{ store ? 'Приёмка поставок' : 'Расхождения при приёмке' }}</h2>
      <button class="btn sm" [disabled]="busy() || active" (click)="load()">Обновить поставки</button>
    </div>
    @if (error()) { <p class="err" role="alert">{{ error() }}</p> }
    @if (rows()?.length===0) { <p class="muted">{{store?'Поставок пока нет':'Открытых расхождений нет'}}</p> }
    @for (r of rows(); track r.id) {
      <article class="panel">
        <div class="muted">{{ r.store }} · Накладная №{{ r.number }} от {{ r.date }}</div>
        <h3>{{ r.name }} · партия №{{ r.batch }}</h3>
        <p>Годен до {{ r.expires }} · Отправлено {{ r.shipped }} уп.</p>
        @if (r.received) {
          <p>Принято {{ r.accepted }} · Доступно {{ r.available }} · Карантин {{ r.quarantined }}</p>
          @if (r.missing || r.refused || r.damaged || r.excess) {
            <p>Недостача {{r.missing}} · Отказ {{r.refused}} · Повреждено {{r.damaged}} · Излишек {{r.excess}}</p>
            <p>{{ r.reason }}</p>
            @if (r.resolution) {
              <p>Подтверждено офисом · В карантине центра {{ r.returned }} · Недостача {{r.shortage}} · {{ r.resolution }}</p>
            } @else { <b>На разборе {{r.quarantined+r.unresolved}} уп.</b> }
          }
          @if (r.hasPhoto) {
            <button class="btn sm" (click)="showPhoto(r)">Фото расхождения</button>
            @if (shown===r.id) { <img [src]="image" alt="Фото расхождения"> }
          }
        }
        @if (!store && r.unresolved && !auth.isAdmin()) {
          <p>Подтверждение недостачи доступно администратору</p>
        } @else if (!r.received || !store) {
          @if (active!==r.id) {
            <button class="btn primary" [disabled]="!!active || busy()" (click)="open(r)">{{store?'Начать приёмку':'Разобрать'}}</button>
          } @else {
            <fieldset [disabled]="busy()">
              @if (store) {
                @if (r.blocked) { <p class="err">Партия заблокирована или истёк срок. Доступен отказ.</p> }
                <div class="fields">
                  <label>Принято<input type="number" min="0" [disabled]="r.blocked" [(ngModel)]="draft.accepted"></label>
                  <label>Повреждено<input type="number" min="0" [(ngModel)]="draft.damaged"></label>
                  <label>Отказ<input type="number" min="0" [(ngModel)]="draft.refused"></label>
                  <label>Излишек<input type="number" min="0" [(ngModel)]="draft.excess"></label>
                </div>
                <p>Недостача {{missing(r)}} · В карантин {{draft.damaged+draft.refused+draft.excess}}</p>
                <label>Фото расхождения<input type="file" accept="image/*" (change)="attach($event)"></label>
                @if (draft.photo) { <img [src]="draft.photo" alt="Фото к акту"> }
              } @else {
                @if (r.quarantined) { <p>Подтвердите фактический возврат {{r.quarantined}} уп. в карантин центра.</p> }
                @if (r.unresolved) { <p>Подтвердите недостачу {{r.unresolved}} уп.</p> }
              }
              <label>{{ store?'Причина расхождения':'Основание решения' }}
                <input type="text" maxlength="500" [(ngModel)]="draft.reason">
              </label>
              <div class="bar">
                <button class="btn primary" [disabled]="invalid(r)" (click)="save(r)">{{store?'Провести приёмку':'Подтвердить решение'}}</button>
                <button class="btn" (click)="active=0;error.set('')">Отмена</button>
              </div>
            </fieldset>
          }
        }
      </article>
    }
  `,
  styles:[`
    article{margin:12px 0;padding:16px;overflow-wrap:anywhere}
    fieldset{border:0;padding:0;min-width:0}
    .fields{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(115px,1fr))}
    label,input,img{display:block;max-width:100%;min-width:0}
    input{box-sizing:border-box;width:100%;margin:6px 0 12px}
    img{max-height:300px;margin-bottom:10px}
    .bar{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
  `]
})
export class StoreReceiptsComponent {
  readonly auth=inject(AuthService);
  readonly store=this.auth.isStoreUser();
  private http=inject(HttpClient);
  private url='/api/receipts';
  rows=signal<Receipt[]|null>(null);
  error=signal('');
  busy=signal(false);
  active=0;
  shown=0;
  image='';
  draft={accepted:0,damaged:0,refused:0,excess:0,reason:'',photo:'',key:''};
  ngOnInit(){ void this.load(); }
  async load(){
    this.busy.set(true); this.error.set('');
    try { this.rows.set(await firstValueFrom(this.http.get<Receipt[]>(this.url))); }
    catch(e){this.error.set(httpErr(e));}
    finally{this.busy.set(false);}
  }
  open(r:Receipt){
    this.active=r.id; this.error.set('');
    this.draft={accepted:r.blocked?0:r.shipped,damaged:0,refused:r.blocked?r.shipped:0,
      excess:0,reason:'',photo:'',key:crypto.randomUUID()};
  }
  missing(r:Receipt){return r.shipped-this.draft.accepted-this.draft.damaged-this.draft.refused;}
  invalid(r:Receipt){
    const d=this.draft, missing=this.missing(r);
    if (!this.store) return !d.reason.trim();
    return [d.accepted,d.damaged,d.refused,d.excess,missing].some(n=>!Number.isInteger(n)||n<0)
      || !!(missing && d.excess) || !!((missing+d.damaged+d.refused+d.excess)&&!d.reason.trim());
  }
  async save(r:Receipt){
    if (this.busy() || this.invalid(r)) return;
    this.busy.set(true);
    const decision=r.quarantined ? (r.unresolved?'combined':'returned'):'shortage';
    const data=this.store ? {...this.draft,photo:this.draft.photo||null} :
      {decision,key:this.draft.key,reason:this.draft.reason};
    try {
      await firstValueFrom(this.http.post(this.url+(this.store?'':'/resolve'),{id:r.id,...data}));
      this.active=0; this.rows.set(null); await this.load();
    } catch(e){this.error.set(httpErr(e));}
    finally{this.busy.set(false);}
  }
  async showPhoto(r:Receipt){
    try {
      const {photo}=await firstValueFrom(this.http.get<{photo:string}>(this.url+'/'+r.id+'/photo'));
      this.image=photo; this.shown=r.id;
    } catch(e){this.error.set(httpErr(e));}
  }
  async attach(event:Event){
    const file=(event.target as HTMLInputElement).files?.[0];
    this.draft.photo=''; this.error.set('');
    if (!file) return;
    this.busy.set(true);
    try {
      const bitmap=await createImageBitmap(file);
      const canvas=document.createElement('canvas');
      const scale=Math.min(1,900/Math.max(bitmap.width,bitmap.height));
      canvas.width=Math.round(bitmap.width*scale); canvas.height=Math.round(bitmap.height*scale);
      canvas.getContext('2d')!.drawImage(bitmap,0,0,canvas.width,canvas.height);
      bitmap.close();
      this.draft.photo=canvas.toDataURL('image/jpeg',0.74);
    } catch {this.error.set('Не удалось прочитать фото');}
    finally{this.busy.set(false);}
  }
}
