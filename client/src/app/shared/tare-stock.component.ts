import { ChangeDetectionStrategy, Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../core/api.service';
import { PackageMovementRow, PackageStockRow } from '../core/models';
import { fmtMoney, fmtQty, httpErr } from '../core/format';
import { currencySymbol } from '../core/currency';

type MoveMode = 'receipt' | 'writeoff' | 'adjustment';

interface TareEdit {
  row: PackageStockRow;
  mode: MoveMode;
  qty: number;
  unitCost: number;
  comment: string;
}

/** Правка карточки тары: название, вид, цена и фото. */
interface TareEditor {
  id: number;
  name: string;
  kind: string;
  price: number;
  hasPhoto: boolean;
  photoAt: string | null;
  /** Текущий остаток — определяет текст подсказки о переоценке. */
  qty: number;
}

/** Выбранное фото, уже сжатое на клиенте до jpeg. */
interface PendingPhoto {
  base64: string;
  mime: string;
  preview: string;
}

const KIND_LABEL: Record<string, string> = {
  jar: 'банка',
  lid: 'крышка',
  bag: 'пакет',
  container: 'контейнер',
  other: 'прочее',
};

const MODE_LABEL: Record<MoveMode, string> = {
  receipt: 'Приход тары',
  writeoff: 'Списание тары',
  adjustment: 'Корректировка тары',
};

/** Учёт тары: остатки, приход/списание/корректировка и журнал движений. */
@Component({
  selector: 'app-tare-stock',
  standalone: true,
  imports: [CommonModule, FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [`
    .tare-head { display: flex; align-items: center; gap: 12px; margin-bottom: 10px; }
    .tare-head p { flex: 1; margin: 0; font-size: 12px; color: var(--muted); line-height: 1.45; }
    .edit-card { margin-bottom: 12px; padding: 12px 14px; border: 1px solid var(--border); border-radius: 10px; background: #fbfcfd; }
    .edit-card b { display: block; font-size: 13.5px; margin-bottom: 8px; }
    .fields { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: flex-end; }
    .fields .f { min-width: 120px; }
    .fields .grow { flex: 1; min-width: 180px; }
    .fields input, .fields select { width: 100%; }
    .acts { display: flex; gap: 6px; }
    .photo-box { display: flex; gap: 12px; align-items: flex-start; margin-top: 12px; }
    .photo-box img { width: 120px; height: 120px; object-fit: cover; border-radius: 10px; border: 1px solid var(--border); background: #f3f5f7; }
    .photo-empty { width: 120px; height: 120px; border-radius: 10px; border: 1px dashed var(--border); background: #fafbfc;
                   display: flex; align-items: center; justify-content: center; color: var(--muted); font-size: 34px; }
    .photo-actions { display: flex; flex-direction: column; gap: 6px; align-items: flex-start; }
    .photo-actions .hint { font-size: 11px; color: var(--muted); max-width: 220px; line-height: 1.4; }
    .photo-input { display: none; }
    .tare-table { margin: 0; }
    .tare-table .acts-cell { white-space: nowrap; text-align: right; }
    .tare-table .acts-cell .btn { margin-left: 4px; }
    .tare-name { display: flex; align-items: center; gap: 9px; min-width: 0; }
    .thumb { width: 38px; height: 38px; flex: none; border-radius: 8px; object-fit: cover; border: 1px solid var(--border); background: #f3f5f7; }
    .no-thumb { width: 38px; height: 38px; flex: none; border-radius: 8px; border: 1px dashed var(--border); background: #fafbfc;
                display: inline-flex; align-items: center; justify-content: center; color: var(--muted); font-size: 16px; }
    .icon-btn { border: 1px solid var(--border); background: #fff; color: var(--muted); width: 26px; height: 26px;
                border-radius: 7px; cursor: pointer; font-size: 11px; line-height: 1; padding: 0; }
    .icon-btn.danger { color: #c0392b; border-color: #e5b4b4; }
    .icon-btn.danger:hover { background: #fdf4f4; }
    .tare-table .num { text-align: right; font-variant-numeric: tabular-nums; }
    .moves-head { display: flex; align-items: center; gap: 10px; margin: 18px 0 8px; }
    .moves-head h3 { margin: 0; font-size: 15px; }
    .filter-chip { display: inline-flex; align-items: center; gap: 6px; padding: 2px 4px 2px 9px; border-radius: 999px;
                   background: var(--accent-soft); color: var(--accent); font-size: 11.5px; font-weight: 600; }
    .filter-chip button { border: 0; background: transparent; color: var(--accent); cursor: pointer; font-size: 11px; padding: 1px 4px; }
    .moves-table .num { text-align: right; font-variant-numeric: tabular-nums; }
    .move-in { color: #236b4c; }
    .move-out { color: #a8551b; }
    .muted-sm { margin: 0; padding: 14px; text-align: center; color: var(--muted); font-size: 12.5px; }
  `],
  template: `
    <div class="tare-head">
      <p>Тара ведётся отдельно от складской номенклатуры: банки, крышки, пакеты и контейнеры.
         Приход увеличивает остаток по цене за штуку, списание уменьшает, корректировка задаёт изменение вручную.
         Название, вид, цену и фото можно изменить кнопкой ✎.</p>
      <button type="button" class="btn primary" (click)="openCreate()">＋ Новая тара</button>
      <button type="button" class="btn sm" [disabled]="loading()" (click)="load()">⟳ Обновить</button>
    </div>

    @if (err()) { <div class="err">{{ err() }}</div> }
    @if (msg()) { <div class="ok-msg">{{ msg() }}</div> }

    @if (addOpen()) {
      <div class="edit-card">
        <b>Новая тара</b>
        <div class="fields">
          <label class="f grow">Название
            <input [ngModel]="newName()" (ngModelChange)="newName.set($event)" placeholder="например, банка 700 г" />
          </label>
          <label class="f">Вид
            <select [ngModel]="newKind()" (ngModelChange)="newKind.set($event)">
              <option value="jar">банка</option>
              <option value="lid">крышка</option>
              <option value="bag">пакет</option>
              <option value="container">контейнер</option>
              <option value="other">прочее</option>
            </select>
          </label>
          <div class="acts">
            <button type="button" class="btn primary" [disabled]="creating()" (click)="create()">
              {{ creating() ? 'Создаём…' : 'Создать' }}
            </button>
            <button type="button" class="btn" [disabled]="creating()" (click)="closeCreate()">Отмена</button>
          </div>
        </div>
      </div>
    }

    @if (editor(); as e) {
      <div class="edit-card">
        <b>Редактирование тары</b>
        <div class="fields">
          <label class="f grow">Название
            <input [ngModel]="e.name" (ngModelChange)="setEditorName($event)" />
          </label>
          <label class="f">Вид
            <select [ngModel]="e.kind" (ngModelChange)="setEditorKind($event)">
              <option value="jar">банка</option>
              <option value="lid">крышка</option>
              <option value="bag">пакет</option>
              <option value="container">контейнер</option>
              <option value="other">прочее</option>
            </select>
          </label>
          <label class="f">Цена за шт, {{ currency() }}
            <input type="number" min="0" step="any" [ngModel]="e.price" (ngModelChange)="setEditorPrice($event)" />
          </label>
        </div>
        @if (e.qty > 0) {
          <p class="muted" style="margin:8px 0 0;font-size:11.5px">
            Цена — это себестоимость тары: весь остаток ({{ fmtQty(e.qty, 'шт') }}) переоценивается на новую цену.
          </p>
        } @else {
          <p class="muted" style="margin:8px 0 0;font-size:11.5px">
            Остатка нет — цена сохранится как ориентир. Первый приход задаст себестоимость по своей цене.
          </p>
        }
        <div class="photo-box">
          @if (editorPhotoUrl(); as src) {
            <img [src]="src" alt="Фото тары" />
          } @else {
            <div class="photo-empty">🫙</div>
          }
          <div class="photo-actions">
            <label class="btn sm">
              {{ photoReading() ? 'Читаем…' : (editorPhotoUrl() ? 'Заменить фото' : 'Загрузить фото') }}
              <input class="photo-input" type="file" accept="image/*" [disabled]="photoReading()" (change)="onPhotoPick($event)" />
            </label>
            @if (editorPhotoUrl()) {
              <button type="button" class="btn sm" (click)="removeEditorPhoto()">Убрать фото</button>
            }
            <span class="hint">JPG или PNG до 15 МБ. Фото сжимается автоматически.</span>
          </div>
        </div>
        <div class="acts" style="margin-top:12px">
          <button type="button" class="btn primary" [disabled]="saveBusy()" (click)="saveEdit()">
            {{ saveBusy() ? 'Сохраняем…' : 'Сохранить' }}
          </button>
          <button type="button" class="btn" [disabled]="saveBusy()" (click)="closeEditor()">Отмена</button>
        </div>
      </div>
    }

    @if (edit(); as e) {
      <div class="edit-card">
        <b>{{ modeLabel(e.mode) }} · {{ e.row.name }}</b>
        <div class="fields">
          <label class="f">Количество, шт
            <input type="number" step="any" [ngModel]="e.qty" (ngModelChange)="setQty($event)" />
          </label>
          @if (e.mode === 'receipt') {
            <label class="f">Цена за шт
              <input type="number" min="0" step="any" [ngModel]="e.unitCost" (ngModelChange)="setCost($event)" />
            </label>
          }
          <label class="f grow">Комментарий
            <input [ngModel]="e.comment" (ngModelChange)="setComment($event)" placeholder="необязательно" />
          </label>
          <div class="acts">
            <button type="button" class="btn primary" [disabled]="saving()" (click)="save()">
              {{ saving() ? 'Сохраняем…' : 'Сохранить' }}
            </button>
            <button type="button" class="btn" [disabled]="saving()" (click)="cancel()">Отмена</button>
          </div>
        </div>
        @if (e.mode === 'adjustment') {
          <p class="muted" style="margin:8px 0 0;font-size:11.5px">Отрицательное число уменьшает остаток, положительное — увеличивает.</p>
        }
      </div>
    }

    <table class="tbl tare-table">
      <tr>
        <th>Тара</th>
        <th>Вид</th>
        <th class="num">Остаток</th>
        <th class="num">Себест., {{ currency() }}</th>
        <th class="num">Сумма</th>
        <th></th>
      </tr>
      @for (r of rows(); track r.id) {
        <tr>
          <td>
            <div class="tare-name">
              @if (r.hasPhoto) {
                <img class="thumb" [src]="photoUrl(r)" [alt]="r.name" loading="lazy" />
              } @else {
                <span class="no-thumb">🫙</span>
              }
              <b>{{ r.name }}</b>
            </div>
          </td>
          <td class="muted">{{ kindLabel(r.kind) }}</td>
          <td class="num">{{ fmtQty(r.qty, 'шт') }}</td>
          <td class="num">{{ money(r.avgCost) }}</td>
          <td class="num">{{ money(r.value) }}</td>
          <td class="acts-cell">
            <button type="button" class="btn sm" title="Редактировать тару" (click)="openEdit(r)">✎</button>
            <button type="button" class="btn sm" (click)="start(r, 'receipt')">+ приход</button>
            <button type="button" class="btn sm" (click)="start(r, 'writeoff')">− списать</button>
            <button type="button" class="btn sm" (click)="start(r, 'adjustment')">± корректировка</button>
            <button type="button" class="btn sm" (click)="history(r)">история</button>
            <button type="button" class="icon-btn danger" title="Удалить тару" (click)="remove(r)">✕</button>
          </td>
        </tr>
      } @empty {
        <tr class="empty"><td colspan="6">Тара не заведена</td></tr>
      }
    </table>

    <div class="moves-head">
      <h3>Движения тары</h3>
      @if (filter(); as f) {
        <span class="filter-chip">только «{{ f.name }}»
          <button type="button" title="Показать все" (click)="clearFilter()">✕</button>
        </span>
      }
    </div>
    <table class="tbl moves-table">
      <tr>
        <th>Дата</th><th>Тара</th><th>Операция</th><th class="num">Количество</th>
        <th class="num">Себест.</th><th>Кто</th><th>Комментарий</th>
      </tr>
      @for (m of moves(); track m.id) {
        <tr>
          <td class="nw muted">{{ m.createdAt }}</td>
          <td>{{ m.packageName }}</td>
          <td>{{ modeLabel(m.type) }}</td>
          <td class="num" [class.move-in]="m.qty > 0" [class.move-out]="m.qty < 0">{{ fmtQty(m.qty, 'шт', true) }}</td>
          <td class="num">{{ money(m.unitCost) }}</td>
          <td class="nw">{{ m.userName || m.userLogin || '—' }}</td>
          <td>{{ m.comment || '—' }}</td>
        </tr>
      } @empty {
        <tr class="empty"><td colspan="7">Движений тары ещё нет</td></tr>
      }
    </table>
  `,
})
export class TareStockComponent implements OnInit {
  private readonly api = inject(ApiService);

  readonly rows = signal<PackageStockRow[]>([]);
  readonly moves = signal<PackageMovementRow[]>([]);
  readonly loading = signal(true);
  readonly saving = signal(false);
  readonly err = signal('');
  readonly msg = signal('');
  readonly edit = signal<TareEdit | null>(null);
  readonly filter = signal<PackageStockRow | null>(null);
  readonly addOpen = signal(false);
  readonly creating = signal(false);
  readonly newName = signal('');
  readonly newKind = signal('jar');

  readonly editor = signal<TareEditor | null>(null);
  readonly saveBusy = signal(false);
  readonly photoReading = signal(false);
  readonly pendingPhoto = signal<PendingPhoto | null>(null);
  readonly photoRemove = signal(false);

  readonly fmtQty = fmtQty;
  readonly money = fmtMoney;
  readonly currency = currencySymbol;

  ngOnInit(): void {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.api.packages$().subscribe({
      next: (rows) => { this.rows.set(rows); this.loading.set(false); },
      error: (e) => { this.loading.set(false); this.err.set(httpErr(e)); },
    });
    this.loadMoves();
  }

  private loadMoves(): void {
    const f = this.filter();
    this.api.packageMovements$({ packageId: f?.id, limit: 100 }).subscribe({
      next: (rows) => this.moves.set(rows),
      error: (e) => this.err.set(httpErr(e)),
    });
  }

  kindLabel(kind: string): string {
    return KIND_LABEL[kind] ?? kind;
  }

  modeLabel(mode: MoveMode): string {
    return MODE_LABEL[mode];
  }

  photoUrl(row: PackageStockRow): string {
    return this.api.packagePhotoUrl(row.id, row.photoAt);
  }

  openCreate(): void {
    this.editor.set(null);
    this.edit.set(null);
    this.addOpen.set(true);
    this.newName.set('');
    this.newKind.set('jar');
    this.err.set('');
    this.msg.set('');
  }

  closeCreate(): void {
    this.addOpen.set(false);
    this.err.set('');
  }

  create(): void {
    if (this.creating()) return;
    const name = this.newName().trim();
    if (!name) {
      this.err.set('Введите название тары');
      return;
    }
    this.creating.set(true);
    this.err.set('');
    this.msg.set('');
    this.api.createPackage$({ name, kind: this.newKind() }).subscribe({
      next: () => {
        this.creating.set(false);
        this.addOpen.set(false);
        this.msg.set('Тара добавлена');
        this.load();
      },
      error: (e) => {
        this.creating.set(false);
        this.err.set(httpErr(e));
      },
    });
  }

  remove(row: PackageStockRow): void {
    if (!confirm(`Удалить тару «${row.name}»? Позиции с движениями или привязкой к фасовкам удалить нельзя.`)) {
      return;
    }
    this.err.set('');
    this.msg.set('');
    this.api.deletePackage$(row.id).subscribe({
      next: () => {
        if (this.filter()?.id === row.id) this.filter.set(null);
        this.msg.set('Тара удалена');
        this.load();
      },
      error: (e) => this.err.set(httpErr(e)),
    });
  }

  // ---- правка карточки тары ----

  openEdit(row: PackageStockRow): void {
    this.addOpen.set(false);
    this.edit.set(null);
    this.pendingPhoto.set(null);
    this.photoRemove.set(false);
    this.err.set('');
    this.msg.set('');
    this.editor.set({
      id: row.id,
      name: row.name,
      kind: row.kind,
      price: row.avgCost,
      hasPhoto: row.hasPhoto,
      photoAt: row.photoAt,
      qty: row.qty,
    });
  }

  closeEditor(): void {
    this.editor.set(null);
    this.pendingPhoto.set(null);
    this.photoRemove.set(false);
    this.err.set('');
  }

  setEditorName(value: string): void {
    this.editor.update((e) => (e ? { ...e, name: value } : e));
  }

  setEditorKind(value: string): void {
    this.editor.update((e) => (e ? { ...e, kind: value } : e));
  }

  setEditorPrice(value: unknown): void {
    this.editor.update((e) => (e ? { ...e, price: Math.max(0, Number(value) || 0) } : e));
  }

  editorPhotoUrl(): string | null {
    const e = this.editor();
    if (!e) return null;
    const pending = this.pendingPhoto();
    if (pending) return pending.preview;
    if (this.photoRemove() || !e.hasPhoto) return null;
    return this.api.packagePhotoUrl(e.id, e.photoAt);
  }

  removeEditorPhoto(): void {
    this.pendingPhoto.set(null);
    this.photoRemove.set(true);
  }

  async onPhotoPick(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      this.err.set('Выберите изображение');
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      this.err.set('Фото больше 15 МБ');
      return;
    }
    this.photoReading.set(true);
    this.err.set('');
    try {
      const photo = await this.shrinkPhoto(file);
      this.pendingPhoto.set(photo);
      this.photoRemove.set(false);
    } catch {
      this.err.set('Не удалось прочитать фото');
    } finally {
      this.photoReading.set(false);
    }
  }

  saveEdit(): void {
    const e = this.editor();
    if (!e || this.saveBusy()) return;
    const name = e.name.trim();
    if (!name) {
      this.err.set('Введите название тары');
      return;
    }
    if (!Number.isFinite(e.price) || e.price < 0) {
      this.err.set('Цена тары не может быть отрицательной');
      return;
    }
    this.saveBusy.set(true);
    this.err.set('');
    this.msg.set('');
    this.api.patchPackage$(e.id, { name, kind: e.kind, price: e.price }).subscribe({
      next: () => this.savePhoto(e),
      error: (err) => {
        this.saveBusy.set(false);
        this.err.set(httpErr(err));
      },
    });
  }

  private savePhoto(e: TareEditor): void {
    const pending = this.pendingPhoto();
    if (pending) {
      this.api.uploadPackagePhoto$(e.id, pending.base64, pending.mime).subscribe({
        next: () => this.finishEdit(),
        error: (err) => {
          this.saveBusy.set(false);
          this.err.set(httpErr(err));
        },
      });
      return;
    }
    if (this.photoRemove() && e.hasPhoto) {
      this.api.deletePackagePhoto$(e.id).subscribe({
        next: () => this.finishEdit(),
        error: (err) => {
          this.saveBusy.set(false);
          this.err.set(httpErr(err));
        },
      });
      return;
    }
    this.finishEdit();
  }

  private finishEdit(): void {
    this.saveBusy.set(false);
    this.editor.set(null);
    this.pendingPhoto.set(null);
    this.photoRemove.set(false);
    this.msg.set('Тара сохранена');
    this.load();
  }

  /** Уменьшает фото до 800px по длинной стороне и переводит в jpeg. */
  private shrinkPhoto(file: File): Promise<PendingPhoto> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error);
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('image'));
        img.onload = () => {
          const max = 800;
          const scale = Math.min(1, max / Math.max(img.width, img.height));
          const width = Math.max(1, Math.round(img.width * scale));
          const height = Math.max(1, Math.round(img.height * scale));
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            reject(new Error('canvas'));
            return;
          }
          ctx.drawImage(img, 0, 0, width, height);
          const preview = canvas.toDataURL('image/jpeg', 0.85);
          const base64 = preview.split(',')[1] ?? '';
          if (!base64) {
            reject(new Error('empty'));
            return;
          }
          resolve({ base64, mime: 'image/jpeg', preview });
        };
        img.src = String(reader.result);
      };
      reader.readAsDataURL(file);
    });
  }

  start(row: PackageStockRow, mode: MoveMode): void {
    this.editor.set(null);
    this.err.set('');
    this.msg.set('');
    this.edit.set({
      row,
      mode,
      qty: mode === 'adjustment' ? 0 : 1,
      unitCost: row.avgCost,
      comment: '',
    });
  }

  cancel(): void {
    this.edit.set(null);
    this.err.set('');
  }

  setQty(value: unknown): void {
    this.edit.update((e) => (e ? { ...e, qty: Number(value) || 0 } : e));
  }

  setCost(value: unknown): void {
    this.edit.update((e) => (e ? { ...e, unitCost: Math.max(0, Number(value) || 0) } : e));
  }

  setComment(value: string): void {
    this.edit.update((e) => (e ? { ...e, comment: value } : e));
  }

  save(): void {
    const e = this.edit();
    if (!e || this.saving()) return;
    if (e.mode === 'adjustment' ? e.qty === 0 : !(e.qty > 0)) {
      this.err.set(e.mode === 'adjustment' ? 'Корректировка не может быть 0' : 'Количество должно быть больше 0');
      return;
    }
    this.saving.set(true);
    this.err.set('');
    this.msg.set('');
    this.api.addPackageMovement$({
      packageId: e.row.id,
      type: e.mode,
      qty: e.qty,
      unitCost: e.mode === 'receipt' ? e.unitCost : undefined,
      comment: e.comment.trim() || undefined,
    }).subscribe({
      next: () => {
        this.saving.set(false);
        this.edit.set(null);
        this.msg.set('Движение тары сохранено');
        this.load();
      },
      error: (err) => {
        this.saving.set(false);
        this.err.set(httpErr(err));
      },
    });
  }

  history(row: PackageStockRow): void {
    this.filter.set(row);
    this.loadMoves();
  }

  clearFilter(): void {
    this.filter.set(null);
    this.loadMoves();
  }
}
