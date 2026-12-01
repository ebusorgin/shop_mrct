/**
 * Выгрузка одного графика в PNG: SVG карточки сериализуется и дорисовывается на
 * canvas вместе с заголовком и легендой (они вне svg), поэтому файл выглядит так
 * же, как карточка на экране. Внешних библиотек не нужно.
 */
export function downloadCardPng(card: HTMLElement): boolean {
  const svg = card.querySelector('svg');
  if (!svg) return false;
  const box = svg.getBoundingClientRect();
  const vb = (svg.getAttribute('viewBox') ?? `0 0 ${Math.round(box.width)} ${Math.round(box.height)}`)
    .split(/\s+/)
    .map(Number);
  const w = vb[2] || Math.round(box.width) || 760;
  const h = vb[3] || Math.round(box.height) || 240;

  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
  clone.setAttribute('width', String(w));
  clone.setAttribute('height', String(h));
  clone.setAttribute('viewBox', `0 0 ${w} ${h}`);
  // Нативные подсказки <title> в картинке не работают — убираем, чтобы не весили.
  clone.querySelectorAll('title').forEach((t) => t.remove());

  const title = card.dataset.title ?? '';
  const sub = card.dataset.sub ?? '';
  const legend = Array.from(card.querySelectorAll<HTMLElement>('.lg i')).map((dot) => ({
    label: (dot.parentElement?.textContent ?? '').trim(),
    color: rgbOf(getComputedStyle(dot).backgroundColor) || '#1f91d9',
  }));

  const scale = 2;
  const pad = 18;
  const head = 14 + (title ? 21 : 0) + (sub ? 16 : 0) + (legend.length ? 22 : 0);
  const W = w + pad * 2;
  const H = h + head + pad * 2;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(W * scale);
  canvas.height = Math.round(H * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  ctx.scale(scale, scale);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);
  ctx.textBaseline = 'alphabetic';
  let y = pad + 12;
  if (title) {
    ctx.fillStyle = '#16283a';
    ctx.font = '600 15px "Segoe UI", system-ui, sans-serif';
    ctx.fillText(title, pad, y);
    y += 21;
  }
  if (sub) {
    ctx.fillStyle = '#5b6b7d';
    ctx.font = '400 11.5px "Segoe UI", system-ui, sans-serif';
    ctx.fillText(sub, pad, y);
    y += 16;
  }
  if (legend.length) {
    ctx.font = '400 11px "Segoe UI", system-ui, sans-serif';
    let x = pad;
    for (const item of legend) {
      if (x + 20 + ctx.measureText(item.label).width > W - pad) {
        x = pad;
        y += 16;
      }
      ctx.fillStyle = item.color;
      ctx.fillRect(x, y - 8, 10, 10);
      ctx.fillStyle = '#5b6b7d';
      ctx.fillText(item.label, x + 15, y);
      x += 15 + ctx.measureText(item.label).width + 16;
    }
    y += 14;
  }

  const xml = new XMLSerializer().serializeToString(clone);
  const url = URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml;charset=utf-8' }));
  const img = new Image();
  img.onload = () => {
    ctx.drawImage(img, pad, y, w, h);
    URL.revokeObjectURL(url);
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png');
    a.download = `${card.dataset.file || 'grafik'}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
  img.onerror = () => URL.revokeObjectURL(url);
  img.src = url;
  return true;
}

/** getComputedStyle может вернуть oklch/hex — в canvas нужен rgb/hex. */
function rgbOf(color: string): string {
  const value = color.trim();
  if (!value || value === 'none') return '';
  if (value.startsWith('rgb')) return value;
  if (value.startsWith('#')) return value;
  const probe = document.createElement('span');
  probe.style.color = value;
  probe.style.display = 'none';
  document.body.appendChild(probe);
  const resolved = getComputedStyle(probe).color;
  probe.remove();
  return resolved.startsWith('rgb') ? resolved : '';
}
