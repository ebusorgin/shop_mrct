import { Injectable, inject, signal } from '@angular/core';
import { isPilot } from './environment';
import { firstValueFrom } from 'rxjs';
import { ApiService } from './api.service';
import { NotificationItem } from './models';

const b64ToBytes = (value: string): Uint8Array => {
  const padding = '='.repeat((4 - (value.length % 4)) % 4);
  const raw = atob((value + padding).replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
};

/** Push-сервис браузера иногда отвечает очень долго — не держим кнопку вечно. */
const withTimeout = <T>(promise: Promise<T>, ms: number, message: string): Promise<T> =>
  Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
  ]);

/**
 * Браузерные push-уведомления офиса. Фон доставляет service worker (/sw.js),
 * открытая вкладка дополнительно проигрывает короткий звук через WebAudio.
 */
@Injectable({ providedIn: 'root' })
export class PushService {
  private readonly api = inject(ApiService);

  readonly supported =
    !isPilot &&
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window;
  readonly permission = signal<NotificationPermission>(this.supported ? Notification.permission : 'denied');
  readonly subscribed = signal(false);
  readonly busy = signal(false);

  private registration: ServiceWorkerRegistration | null = null;
  private audio: AudioContext | null = null;
  private lastNotifiedId = 0;
  private lastPushAt = 0;

  constructor() {
    if (!this.supported) return;
    navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
      if ((event.data as { type?: string } | null)?.type !== 'push-received') return;
      this.lastPushAt = Date.now();
      const id = Number((event.data as { id?: unknown }).id);
      if (Number.isFinite(id)) this.lastNotifiedId = Math.max(this.lastNotifiedId, id);
      if (document.visibilityState === 'visible' && document.hasFocus()) this.chime();
    });
    // Браузер разрешает звук только после первого действия пользователя.
    window.addEventListener('pointerdown', () => this.audioContext(), { capture: true, once: true });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.audioContext();
    });
  }

  /** Тихо восстанавливает подписку после входа: разрешение уже выдано раньше. */
  async refresh(): Promise<void> {
    if (!this.supported) return;
    this.permission.set(Notification.permission);
    if (Notification.permission !== 'granted') return;
    try {
      const reg = await this.ensureRegistration();
      const sub = await reg.pushManager.getSubscription();
      if (!sub) return;
      await this.post(sub);
      this.subscribed.set(true);
    } catch {
      /* нет сети или SW ещё ставится — повторим при следующем входе */
    }
  }

  async enable(): Promise<'ok' | 'denied' | 'unsupported' | 'error'> {
    if (!this.supported) return 'unsupported';
    this.busy.set(true);
    try {
      const permission =
        Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
      this.permission.set(permission);
      if (permission !== 'granted') return 'denied';
      const reg = await this.ensureRegistration();
      const { publicKey } = await firstValueFrom(this.api.pushKey$());
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await withTimeout(
          reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: b64ToBytes(publicKey).buffer as ArrayBuffer,
          }),
          20000,
          'push-сервис браузера не ответил'
        );
      }
      await this.post(sub);
      this.subscribed.set(true);
      this.chime();
      return 'ok';
    } catch {
      return 'error';
    } finally {
      this.busy.set(false);
    }
  }

  /** Проверочное уведомление: сервер отправит push только на подписки текущего пользователя. */
  async test(): Promise<number> {
    if (!this.supported) return 0;
    const { sent } = await firstValueFrom(this.api.pushTest$());
    return sent;
  }

  markSeen(id: number | undefined): void {
    if (id != null) this.lastNotifiedId = Math.max(this.lastNotifiedId, id);
  }

  /**
   * Запасной путь, если push не дошёл, а вкладка открыта: звук и системное уведомление
   * по данным обычного опроса. Дедупликация по id, чтобы не дублировать push.
   */
  notifyFallback(item: NotificationItem | undefined): void {
    if (!item || item.id <= this.lastNotifiedId) return;
    if (Date.now() - this.lastPushAt < 15000) return;
    this.lastNotifiedId = item.id;
    const visible = document.visibilityState === 'visible';
    if (visible) this.chime();
    if (!this.supported || Notification.permission !== 'granted') return;
    const options: NotificationOptions = {
      body: item.body,
      tag: `mixmarkt-${item.id}`,
      data: { url: item.link || '/sheet-changes', id: item.id },
      silent: visible,
    };
    if (this.registration) {
      void this.registration.showNotification(item.title, options);
    } else {
      new Notification(item.title, options);
    }
  }

  /** Короткий двухтональный сигнал; молча выходит, если браузер ещё не разрешил звук. */
  chime(): void {
    const ctx = this.audioContext();
    if (!ctx || ctx.state !== 'running') return;
    const start = ctx.currentTime;
    for (const [frequency, offset] of [
      [880, 0],
      [1318.5, 0.16],
    ]) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start + offset);
      gain.gain.exponentialRampToValueAtTime(0.18, start + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.28);
      osc.connect(gain).connect(ctx.destination);
      osc.start(start + offset);
      osc.stop(start + offset + 0.3);
    }
  }

  private audioContext(): AudioContext | null {
    if (typeof AudioContext === 'undefined') return null;
    this.audio ??= new AudioContext();
    if (this.audio.state === 'suspended') void this.audio.resume();
    return this.audio;
  }

  private async ensureRegistration(): Promise<ServiceWorkerRegistration> {
    if (!this.registration) {
      this.registration = await withTimeout(
        navigator.serviceWorker.register('/sw.js', { scope: '/' }),
        10000,
        'service worker не установился'
      );
    }
    const ready = await withTimeout(navigator.serviceWorker.ready, 10000, 'service worker не активировался');
    this.registration = ready;
    return ready;
  }

  private async post(sub: PushSubscription): Promise<void> {
    const json = sub.toJSON();
    const keys = json.keys as { p256dh: string; auth: string } | undefined;
    if (!json.endpoint || !keys?.p256dh || !keys?.auth) return;
    await firstValueFrom(this.api.pushSubscribe$({ endpoint: json.endpoint, keys }));
  }
}
