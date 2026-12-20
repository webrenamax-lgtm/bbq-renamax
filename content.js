/* content.js — fills [data-key] elements from content.json.
 * The HTML already contains real content inline; this only overwrites it,
 * so if fetch fails the site still works.
 * When done, exposes window.SITE_CONTENT and fires `content:ready` (order.js listens). */
(async () => {
  let c = null;
  try {
    // нова адреса щохвилини: зміни з адмінки видно одразу після оновлення GitHub Pages, без старого кешу
    const res = await fetch('content.json?v=' + Math.floor(Date.now() / 60000));
    if (res.ok) {
      c = await res.json();
      const get = (path) => path.split('.').reduce((o, k) => (o == null ? o : o[k]), c);
      const fill = (tpl) => tpl.replace(/\{([^}]+)\}/g, (_, p) => get(p) ?? '');
      const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
      // лише звичайні посилання: https, http, tel, mailto або відносні; javascript: та інше — ігноруємо
      const safeUrl = (u, protocols) => {
        u = String(u).trim();
        if (/^tel:/i.test(u)) u = 'tel:' + u.slice(4).replace(/[^\d+]/g, '');
        if (!u || u === 'tel:') return '';
        try { return protocols.includes(new URL(u, location.href).protocol) ? u : ''; } catch (e) { return ''; }
      };

      document.querySelectorAll('[data-key]').forEach(el => {
        const v = get(el.dataset.key);
        if (v != null && v !== '') el.textContent = v;
      });
      // text templates: <span data-tpl="Доставка {delivery.area} — {delivery.price}">…</span>
      document.querySelectorAll('[data-tpl]').forEach(el => {
        const v = fill(el.dataset.tpl);
        if (v.trim()) el.textContent = v;
      });
      // show only when a flag is on: <div data-show="delivery.enabled">…</div>
      document.querySelectorAll('[data-show]').forEach(el => { el.hidden = !get(el.dataset.show); });
      document.querySelectorAll('[data-href]').forEach(el => {
        const u = safeUrl(fill(el.dataset.href), ['https:', 'http:', 'tel:', 'mailto:']);
        if (u) el.setAttribute('href', u);
      });
      document.querySelectorAll('[data-src]').forEach(el => {
        const u = safeUrl(fill(el.dataset.src), ['https:', 'http:']);
        if (u) el.setAttribute('src', u);
      });

      // штучні страви з ціною за кг ("price": "650 грн/кг", "piece_g": 300): у меню — орієнтовна ціна за штуку
      (Array.isArray(c.services) ? c.services : []).forEach(s => {
        if (!s || typeof s !== 'object') return;
        const price = String(s.price || '').trim();
        const g = +s.piece_g;
        const m = /(\d+(?:[.,]\d+)?)\s*грн\s*\/\s*кг/i.exec(price.replace(/(\d)\s+(?=\d)/g, '$1'));
        s.price_show = price;
        s.piece_note = '';
        if (g > 0 && m) {
          s.price_show = `≈${Math.round(parseFloat(m[1].replace(',', '.')) * g / 1000)} грн/шт`;
          s.piece_note = `1 шт ≈ ${g} г · ${price}`;
        }
      });

      // списки: порожній масив у content.json — порожній блок (обгортку ховає data-show="<list>.0.title")
      // у шаблоні: data-item-if="img" — елемент лише коли поле заповнене; data-item-src="img" — src з поля
      document.querySelectorAll('[data-list]').forEach(box => {
        const items = get(box.dataset.list);
        const tpl = box.querySelector('template');
        if (!Array.isArray(items) || !tpl) return;
        box.querySelectorAll(':scope > :not(template)').forEach(n => n.remove());
        items.forEach(item => {
          if (!item || typeof item !== 'object') return;
          const t = document.createElement('template');
          t.innerHTML = tpl.innerHTML.replace(/\{([^}]+)\}/g, (_, k) => esc(item[k])).trim();
          const root = t.content.firstElementChild;
          t.content.querySelectorAll('[data-item-src]').forEach(el => {
            const u = safeUrl(item[el.dataset.itemSrc] ?? '', ['https:', 'http:']);
            if (u) { el.setAttribute('src', u); el.removeAttribute('data-item-src'); } else (el.closest('[data-item-if]') || el).remove();
          });
          t.content.querySelectorAll('[data-item-if]').forEach(el => {
            const k = el.dataset.itemIf;
            if (!item[k]) return el.remove();
            el.removeAttribute('data-item-if');
            if (root) root.classList.add('has-' + k);
          });
          box.appendChild(t.content);
        });
      });

      const ann = document.getElementById('announcement');
      if (ann && c.announcement && c.announcement.enabled && c.announcement.text) ann.hidden = false;
    }
  } catch (e) { c = null; /* inline HTML remains — intended fallback */ }

  // фото страви на весь екран: <button class="dish-ph"><img></button> + <dialog id="photo">
  const ph = document.getElementById('photo');
  if (ph && typeof ph.showModal === 'function') {
    document.addEventListener('click', (e) => {
      const b = e.target.closest('.dish-ph');
      if (!b) return;
      const img = b.querySelector('img');
      const dish = b.closest('.dish');
      const title = dish && dish.querySelector('h3') ? dish.querySelector('h3').textContent.trim() : '';
      if (!img || !img.getAttribute('src')) return;
      document.getElementById('ph-img').src = img.currentSrc || img.src;
      document.getElementById('ph-img').alt = title;
      document.getElementById('ph-cap').textContent = title;
      ph.showModal();
    });
    ph.addEventListener('click', (e) => { if (e.target === ph || e.target.closest('.ph-x')) ph.close(); });
  }

  window.SITE_CONTENT = c;
  document.dispatchEvent(new CustomEvent('content:ready', { detail: c }));
})();
