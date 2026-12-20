// Progressive enhancement only: every feature also works through plain forms.

// On requests the page makes by itself, so they don't count as someone using the site
// (src/logins.js logs idle accounts out).
const BACKGROUND = { 'X-GMS-Background': '1' };

// Warns two minutes before a login ends, with Stay logged in. The server is asked first,
// since another tab may have been used meanwhile.
(function sessionWarning() {
  const dialog = document.querySelector('[data-login-left]');
  if (!dialog || !window.fetch || !dialog.showModal) return;
  const WARN_MS = 2 * 60 * 1000;
  let timer = null;
  const again = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(check, Math.max(1000, ms));
  };
  const plan = ({ left, fixed }) => {
    // Ended: loading the page again shows the login page, or the page as a visitor sees it.
    if (left <= 0) {
      window.location.replace(window.location.pathname + window.location.search);
      return;
    }
    if (left > WARN_MS + 1000) {
      if (dialog.open) dialog.close();
      delete dialog.dataset.warned;
      again(left - WARN_MS);
      return;
    }
    dialog.querySelectorAll('[data-session-idle]').forEach((part) => { part.hidden = fixed; });
    dialog.querySelectorAll('[data-session-day]').forEach((part) => { part.hidden = !fixed; });
    // Closed by hand: warned already, so just wait for the end.
    if (!dialog.open && !dialog.dataset.warned) dialog.showModal();
    dialog.dataset.warned = '1';
    again(left + 1000);
  };
  const ask = (options) => fetch('/session', { credentials: 'same-origin', cache: 'no-store', ...options })
    .then((response) => {
      if (!response.ok) throw new Error('no answer');
      return response.json();
    })
    .then(plan)
    .catch(() => again(30000));
  const check = () => ask({ headers: BACKGROUND });
  const stay = () => {
    delete dialog.dataset.warned;
    return ask({ method: 'POST', body: new URLSearchParams({ _csrf: dialog.dataset.csrf }) });
  };
  dialog.querySelector('[data-session-stay]').addEventListener('click', stay);
  dialog.querySelector('[data-session-close]').addEventListener('click', () => dialog.close());
  // Escape on the idle warning means they're there.
  dialog.addEventListener('cancel', () => { if (!dialog.querySelector('[data-session-stay]').hidden) stay(); });
  // A laptop that was asleep doesn't run timers: look again when the page is back in view.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
  again(Number(dialog.dataset.loginLeft) - WARN_MS);
}());

// Phones: fold the menu behind a Menu button. CSS only folds it once this runs,
// so without JavaScript the full menu shows as before.
(function phoneMenu() {
  const button = document.querySelector('.nav-toggle');
  const nav = document.getElementById('main-nav');
  if (!button || !nav) return;
  document.documentElement.classList.add('has-menu-toggle');
  button.hidden = false;
  const set = (open) => {
    button.setAttribute('aria-expanded', String(open));
    nav.classList.toggle('open', open);
    // Only the label changes, so the unread notifications badge beside it stays.
    (button.querySelector('.nav-toggle-label') || button).textContent = open ? 'Close menu' : 'Menu';
  };
  button.addEventListener('click', () => set(button.getAttribute('aria-expanded') !== 'true'));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && nav.classList.contains('open')) {
      set(false);
      button.focus();
    }
  });
}());

// Themes: Auto (follow the device), Dark and Light, picked on My account and
// remembered for public/theme.js to apply before the next page draws.
function setTheme(next) {
  if (next === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = next;
  try {
    if (next === 'auto') window.localStorage.removeItem('theme');
    else window.localStorage.setItem('theme', next);
  } catch (error) {
    // Storage blocked: the choice lasts for this page only.
  }
}

// My account's theme choice applies and saves as soon as it's picked. Without
// JavaScript its Save button posts the form instead.
(function accountTheme() {
  const form = document.querySelector('[data-theme-form]');
  if (!form) return;
  const save = form.querySelector('[data-theme-save]');
  if (save) save.hidden = true;
  form.addEventListener('change', (event) => {
    const next = event.target.value;
    setTheme(next);
    document.documentElement.dataset.accountTheme = next;
    fetch(form.action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: form.elements._csrf.value, theme: next, ajax: '1' }),
    }).then((response) => {
      // Saving failed (for example an expired form): post it the usual way.
      if (!response.ok) form.submit();
    }).catch(() => form.submit());
  });
}());

// The sticky top bar's real height, so jumps to a row (#reg-12) stop below it.
// The bar grows when its menu wraps, so this follows resizes. CSS has a fallback.
(function trackTopbarHeight() {
  const bar = document.querySelector('.topbar');
  if (!bar) return;
  const update = () => document.documentElement.style.setProperty('--topbar-height', `${bar.offsetHeight}px`);
  update();
  if (window.ResizeObserver) new ResizeObserver(update).observe(bar);
  else window.addEventListener('resize', update);
}());

// Court screens: listen for changes and swap in the new content without a
// reload. Without JavaScript the page reloads itself instead. A slow check every
// minute covers any change signal that was missed while reconnecting.
(function liveCourtScreen() {
  const url = document.body && document.body.dataset.liveEvents;
  if (!url || !window.EventSource || !window.fetch) return;
  const status = document.getElementById('screen-status');
  // Translated pages give the words as data-text-live / data-text-reconnecting.
  const show = (text, state) => {
    if (!status) return;
    status.hidden = false;
    status.textContent = (state === 'up' ? status.dataset.textLive : status.dataset.textReconnecting) || text;
    status.dataset.state = state;
  };

  let refreshing = false;
  let again = false;
  async function refresh() {
    if (refreshing) {
      again = true;
      return;
    }
    // A weigh-in step is being sent (stayInPlace below): its answer brings the fresh page,
    // and a fetch now could take its message or land after it with an older copy.
    if (window.gmsStay && window.gmsStay.busy > 0) {
      setTimeout(refresh, 800);
      return;
    }
    refreshing = true;
    const started = Date.now();
    try {
      const response = await fetch(window.location.href, { credentials: 'same-origin', cache: 'no-store', headers: BACKGROUND });
      // Logged out or the court is gone: a full load shows the right page.
      if (!response.ok || response.redirected) {
        window.location.reload();
        return;
      }
      const page = new DOMParser().parseFromString(await response.text(), 'text/html');
      // Someone is typing a score or choosing how a bout was won: try again shortly,
      // rather than wipe what they've entered.
      // A select with no option marked selected starts on its first option, so that isn't a change.
      const changed = (field) => {
        if (field.tagName !== 'SELECT') return field.value !== field.defaultValue;
        const initial = [...field.options].findIndex((option) => option.defaultSelected);
        return field.selectedIndex !== Math.max(0, initial);
      };
      const busy = [...document.querySelectorAll('[data-live-part] input, [data-live-part] select, [data-live-part] textarea')]
        .some((field) => field.type !== 'hidden' && (field === document.activeElement || changed(field)));
      if (busy) {
        setTimeout(refresh, 3000);
        return;
      }
      // A weigh-in step's answer arrived meanwhile and is newer than this copy: keep it.
      if (window.gmsStay && (window.gmsStay.busy > 0 || window.gmsStay.swappedAt > started)) return;
      document.querySelectorAll('[data-live-part]').forEach((part) => {
        const fresh = page.querySelector(`[data-live-part="${part.dataset.livePart}"]`);
        if (fresh) part.innerHTML = fresh.innerHTML;
      });
      // Pages can act on fresh content (the weigh-in's auto-print does).
      document.dispatchEvent(new CustomEvent('live:updated'));
    } catch (error) {
      show('Reconnecting…', 'down');
    } finally {
      refreshing = false;
      if (again) {
        again = false;
        refresh();
      }
    }
  }

  const events = new EventSource(url);
  let wasDown = false;
  events.addEventListener('open', () => {
    show('Live', 'up');
    // Catch up on anything that changed while the connection was down.
    if (wasDown) refresh();
    wasDown = false;
  });
  events.addEventListener('change', refresh);
  events.addEventListener('error', () => {
    wasDown = true;
    show('Reconnecting…', 'down');
  });
  setInterval(refresh, 60000);
}());
document.addEventListener('submit', (event) => {
  const submitter = event.submitter;
  const message = (submitter && submitter.dataset.confirm) || event.target.dataset.confirm;
  if (message && !window.confirm(message)) event.preventDefault();
});

// Enter in a rejection reason must not trigger the form's first button, "Approve ticked".
document.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && event.target.matches('.note-input')) event.preventDefault();
});

document.addEventListener('change', (event) => {
  // Tick all: the boxes named by data-check-all (the review list's "ids" when it's blank).
  if (event.target.matches('[data-check-all]')) {
    const name = event.target.dataset.checkAll || 'ids';
    document.querySelectorAll(`input[name="${name}"]`).forEach((box) => {
      box.checked = event.target.checked;
    });
  }
  // Ticking a fighter moves focus to their weight class, which is required.
  if (event.target.matches('input[name="fighter_ids"]')) {
    const weight = document.querySelector(`select[name="weight_class_${event.target.value}"]`);
    if (weight) {
      weight.required = event.target.checked;
      if (event.target.checked) weight.focus();
    }
  }
});

// A competition's logo: before it's uploaded, how it shows at the competition page's size
// and the cards' size, beside the competition's name, flagging what the server would refuse.
(function logoPreview() {
  let url = null;
  document.addEventListener('change', (event) => {
    const input = event.target;
    if (!input.matches('[data-logo-preview]')) return;
    const box = document.getElementById(input.dataset.logoPreview);
    if (!box) return;
    if (url) URL.revokeObjectURL(url);
    url = null;
    box.replaceChildren();
    const [file] = input.files;
    box.hidden = !file;
    if (!file) return;
    const problem = !/^image\/(jpeg|png|webp)$/.test(file.type) ? 'Not a JPG, PNG or WebP picture: it won\u2019t be accepted.'
      : file.size > 1024 * 1024 ? 'Over the 1 MB limit: it won\u2019t be accepted. Choose a smaller picture.' : '';
    const nameField = input.form && input.form.querySelector('#name');
    const name = (nameField && nameField.value.trim()) || input.dataset.logoName || 'Your competition';
    url = URL.createObjectURL(file);
    const sample = (size, title) => {
      const row = document.createElement('div');
      row.className = 'logo-preview-row';
      const img = document.createElement('img');
      img.className = `comp-logo ${size}`;
      img.src = url;
      img.alt = `Preview of ${file.name}`;
      const text = document.createElement('span');
      const strong = document.createElement('strong');
      strong.textContent = name;
      const hint = document.createElement('span');
      hint.className = 'hint';
      hint.textContent = title;
      text.append(strong, document.createElement('br'), hint);
      row.append(img, text);
      return row;
    };
    box.append(sample('lg', 'On the competition page'), sample('md', 'On cards and lists'));
    const caption = document.createElement('p');
    caption.className = problem ? 'hint logo-preview-problem' : 'hint';
    caption.textContent = problem ? `${file.name}: ${problem}` : `${file.name}. If the edges look cut off or too small, try a squarer picture.`;
    box.append(caption);
  });
}());

// Competition photos: show the chosen pictures before they're uploaded, and
// flag any the server would refuse (too large, or more than there's room for).
(function () {
  const MAX_BYTES = 5 * 1024 * 1024;
  let urls = [];
  document.addEventListener('change', (event) => {
    const input = event.target;
    if (!input.matches('[data-photo-preview]')) return;
    const grid = document.getElementById(input.dataset.photoPreview);
    if (!grid) return;
    urls.forEach((url) => URL.revokeObjectURL(url));
    urls = [];
    grid.replaceChildren();
    const files = [...input.files];
    const room = Number(input.dataset.room);
    files.forEach((file, i) => {
      const tile = document.createElement('figure');
      tile.className = 'photo-tile';
      const img = document.createElement('img');
      const url = URL.createObjectURL(file);
      urls.push(url);
      img.src = url;
      img.alt = `Preview of ${file.name}`;
      const caption = document.createElement('figcaption');
      caption.className = 'hint';
      const problem = file.size > MAX_BYTES ? 'Too large: over 5 MB' : i >= room ? 'No room for this one' : '';
      caption.textContent = problem ? `${file.name} · ${problem}` : file.name;
      if (problem) tile.classList.add('photo-problem');
      tile.append(img, caption);
      grid.append(tile);
    });
    grid.hidden = files.length === 0;
  });
}());

// Athlete photos and cards (inputs with data-shrink-photo="<max bytes>", and for cards a
// bigger data-shrink-side in pixels, so the writing stays readable): a phone photo over
// the limit is redrawn as a smaller JPEG before it's sent, so it isn't refused.
// The form's buttons wait while that happens. Without this, the server's limit applies.
(function () {
  async function shrink(file, maxBytes, longSide) {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    for (let side = longSide; side >= 300; side = Math.round(side * 0.75)) {
      const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bitmap.width * scale);
      canvas.height = Math.round(bitmap.height * scale);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff'; // a PNG's see-through parts, as JPEG has none
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.85, 0.7]) {
        const blob = await new Promise((done) => canvas.toBlob(done, 'image/jpeg', quality));
        if (blob && blob.size <= maxBytes) return new File([blob], file.name.replace(/\.[^.]*$/, '') + '.jpg', { type: 'image/jpeg' });
      }
    }
    return null;
  }
  document.addEventListener('change', async (event) => {
    const input = event.target;
    if (!input.matches('[data-shrink-photo]') || !window.createImageBitmap || !window.DataTransfer) return;
    const maxBytes = Number(input.dataset.shrinkPhoto);
    const file = input.files[0];
    if (!file || file.size <= maxBytes || !/^image\/(jpeg|png|webp)$/.test(file.type)) return;
    const buttons = [...input.form.querySelectorAll('button[type="submit"], button:not([type])')];
    buttons.forEach((b) => { b.disabled = true; });
    try {
      const small = await shrink(file, maxBytes, Number(input.dataset.shrinkSide) || 1200);
      if (small) {
        const transfer = new DataTransfer();
        transfer.items.add(small);
        input.files = transfer.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
    } catch (error) {
      // Not a picture the browser can read: send it as it is, and the server explains.
    } finally {
      buttons.forEach((b) => { b.disabled = false; });
    }
  });
}());

// Entering athletes: choosing a weight class ticks the athlete, a ticked one needs a
// weight class before sending, how many are selected shows beside the button, and a long
// list can be searched. The form works without any of it.
(function () {
  const form = document.querySelector('[data-entry-form]');
  if (!form) return;
  const count = form.querySelector('[data-entry-count]');
  const update = () => {
    const n = form.querySelectorAll('input[type="checkbox"]:checked').length;
    count.textContent = n === 0 ? '' : n === 1 ? form.dataset.textOne : form.dataset.textMany.replace('{n}', n);
    form.querySelectorAll('.weight-select').forEach((select) => { select.required = select.closest('td').querySelector('input').checked; });
  };
  form.addEventListener('change', (event) => {
    if (event.target.matches('.weight-select')) event.target.closest('td').querySelector('input').checked = event.target.value !== '';
    update();
  });
  window.addEventListener('pageshow', update);
  const search = document.querySelector('[data-entry-search]');
  if (!search) return;
  search.hidden = false;
  const filter = () => {
    const words = search.value.toLowerCase().split(/[\s,]+/).filter(Boolean);
    form.querySelectorAll('tbody tr').forEach((row) => { row.hidden = !words.every((word) => row.dataset.name.includes(word)); });
  };
  search.addEventListener('input', filter);
  // A ticked athlete the search hides could be missing a weight class: show everyone, so it can be seen.
  form.addEventListener('invalid', () => { search.value = ''; filter(); }, true);
}());

// Poomsae draw wheel. The server makes the random pick and records it; the wheel
// only shows it, spinning to each poomsae drawn. Without JavaScript (or fetch)
// the form posts normally and the page shows the result.
(function () {
  const SPIN_MS = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 400 : 3200;
  const token = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  function drawWheel(canvas, names, rotation) {
    const ctx = canvas.getContext('2d');
    const size = canvas.width;
    const r = size / 2 - 6;
    const seg = (Math.PI * 2) / names.length;
    // Fill colours made for white text, in both themes; the two greens never touch.
    const colours = ['--chung-fill', '--ok-fill', '--hong-fill', '--ok-fill-hover'].map(token);
    ctx.clearRect(0, 0, size, size);
    ctx.save();
    ctx.translate(size / 2, size / 2);
    names.forEach((name, i) => {
      const start = rotation + i * seg;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, r, start, start + seg);
      ctx.closePath();
      // Neighbours never share a colour, nor do the first and last.
      ctx.fillStyle = colours[(i % colours.length === 0 && i === names.length - 1) ? 1 : i % colours.length];
      ctx.fill();
      ctx.strokeStyle = token('--surface');
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.save();
      ctx.rotate(start + seg / 2);
      ctx.fillStyle = token('--on-photo');
      ctx.font = `600 ${Math.max(10, Math.min(16, 220 / names.length))}px ${token('--font')}`;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(name, r - 10, 0, r - 30);
      ctx.restore();
    });
    ctx.beginPath();
    ctx.arc(0, 0, 18, 0, Math.PI * 2);
    ctx.fillStyle = token('--surface');
    ctx.fill();
    ctx.restore();
    // The pointer, at the top.
    ctx.beginPath();
    ctx.moveTo(size / 2 - 12, 0);
    ctx.lineTo(size / 2 + 12, 0);
    ctx.lineTo(size / 2, 26);
    ctx.closePath();
    ctx.fillStyle = token('--ink');
    ctx.fill();
  }

  // Turns from the current angle to land the chosen slice under the pointer, after a few full turns.
  function spinTo(canvas, names, from, index) {
    const seg = (Math.PI * 2) / names.length;
    let target = -Math.PI / 2 - (index + 0.5) * seg;
    while (target < from + Math.PI * 8) target += Math.PI * 2;
    const started = performance.now();
    return new Promise((resolve) => {
      const frame = (now) => {
        const t = Math.min(1, (now - started) / SPIN_MS);
        const eased = 1 - (1 - t) ** 3;
        drawWheel(canvas, names, from + (target - from) * eased);
        if (t < 1) requestAnimationFrame(frame);
        else resolve(target % (Math.PI * 2));
      };
      requestAnimationFrame(frame);
    });
  }

  function wheelDialog(title, names) {
    const dialog = document.createElement('dialog');
    dialog.className = 'modal';
    const heading = document.createElement('h2');
    heading.textContent = title;
    const canvas = document.createElement('canvas');
    canvas.width = 340;
    canvas.height = 340;
    canvas.className = 'wheel-canvas';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', `A wheel of ${names.length} poomsae: ${names.join(', ')}`);
    const status = document.createElement('p');
    status.className = 'wheel-status';
    status.setAttribute('aria-live', 'polite');
    status.textContent = 'Spinning…';
    const picked = document.createElement('ol');
    picked.className = 'wheel-picked';
    const done = document.createElement('button');
    done.type = 'button';
    done.className = 'btn';
    done.textContent = 'Done';
    done.disabled = true;
    dialog.append(heading, canvas, status, picked, done);
    drawWheel(canvas, names, -Math.PI / 2);
    return { dialog, canvas, status, picked, done };
  }

  document.addEventListener('submit', async (event) => {
    const form = event.target;
    if (event.defaultPrevented || !form.matches('[data-poomsae-wheel]') || !window.fetch || !window.HTMLDialogElement) return;
    let names;
    try { names = JSON.parse(form.dataset.list); } catch (error) { return; }
    event.preventDefault();
    const ui = wheelDialog(form.dataset.title, names);
    document.body.append(ui.dialog);
    ui.dialog.showModal();
    let result;
    try {
      const response = await fetch(form.action, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(new FormData(form)),
      });
      result = await response.json();
    } catch (error) {
      result = { ok: false, error: 'The draw could not be made. Check the connection and try again.' };
    }
    const finish = () => {
      const target = new URL(result.back || window.location.href, window.location.href);
      if (target.pathname + target.search === window.location.pathname + window.location.search) {
        window.location.hash = target.hash;
        window.location.reload();
      } else window.location.assign(target.href);
    };
    ui.done.addEventListener('click', finish);
    ui.dialog.addEventListener('close', finish);
    if (!result.ok) {
      ui.status.textContent = result.error || 'The draw could not be made.';
      ui.done.disabled = false;
      return;
    }
    const wheel = result.list && result.list.length >= 2 ? result.list : names;
    let angle = -Math.PI / 2;
    for (const [i, name] of result.names.entries()) {
      ui.status.textContent = `Spinning for poomsae ${i + 1} of ${result.names.length}…`;
      angle = await spinTo(ui.canvas, wheel, angle, Math.max(0, wheel.indexOf(name)));
      const item = document.createElement('li');
      item.textContent = name;
      ui.picked.append(item);
    }
    ui.status.textContent = `Drawn: ${result.names.join(' and ')}.`;
    ui.done.disabled = false;
    ui.done.focus();
  });
}());

// "More" menus (<details class="menu">): one open at a time, closed by a click
// elsewhere or Escape. Without JavaScript they still open and close on click.
(function () {
  const closeAll = (except) => document.querySelectorAll('details.menu[open]').forEach((menu) => { if (menu !== except) menu.open = false; });
  document.addEventListener('click', (event) => closeAll(event.target.closest('details.menu')));
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeAll(null); });
}());

// Opening a link to a section inside a folded card (<details class="fold">) or fold (division-edit) unfolds it.
(() => {
  const unfold = () => {
    const target = window.location.hash && document.getElementById(decodeURIComponent(window.location.hash.slice(1)));
    for (let fold = target && target.closest('details'); fold; fold = fold.parentElement.closest('details')) {
      if (fold.matches('.fold, .division-edit')) fold.open = true;
    }
  };
  unfold();
  window.addEventListener('hashchange', unfold);
  // The same link again, after folding it by hand, changes no hash.
  document.addEventListener('click', (event) => { if (event.target.closest('a[href^="#"]')) setTimeout(unfold); });
  // A box the browser refuses inside a fold would stop the form without showing why.
  document.addEventListener('invalid', (event) => {
    const fold = event.target.closest('details');
    if (fold) fold.open = true;
  }, true);
})();

// Coaches and admins: keeps the unread notifications count current while a page
// stays open, through the /notifications/events stream. A rise is announced.
(function liveNotificationCount() {
  const link = document.querySelector('#main-nav a[href="/notifications"]');
  if (!link) return;
  const toggle = document.querySelector('.nav-toggle');
  const status = document.createElement('span');
  status.className = 'visually-hidden';
  status.setAttribute('role', 'status');
  document.body.append(status);
  let shown = Number((link.querySelector('.nav-count') || { firstChild: { textContent: '0' } }).firstChild.textContent) || 0;

  const badge = (count, words) => {
    const span = document.createElement('span');
    span.className = 'nav-count';
    span.textContent = count > 99 ? '99+' : String(count);
    const hidden = document.createElement('span');
    hidden.className = 'visually-hidden';
    hidden.textContent = words;
    span.append(hidden);
    return span;
  };
  const place = (element, count, words) => {
    if (!element) return;
    const old = element.querySelector('.nav-count');
    if (old) old.remove();
    if (count > 0) element.append(badge(count, words));
  };
  const show = (unread) => {
    if (!Number.isInteger(unread) || unread === shown) return;
    place(link, unread, ' unread');
    place(toggle, unread, ' unread notifications');
    if (unread > shown) status.textContent = `${unread} unread notification${unread === 1 ? '' : 's'}`;
    shown = unread;
  };

  // The server sends the count when the stream opens (or reopens) and as soon as
  // a notice is added or read. Every supported browser has EventSource.
  if (!window.EventSource) return;
  const events = new EventSource('/notifications/events');
  events.addEventListener('unread', (event) => show(Number(event.data)));
})();

// Weigh-in "Scan card": reads an athlete card's QR code with a phone camera or a
// laptop/USB webcam and opens that athlete's weigh-in row. On the login page
// (data-scan-kind="login") it reads an official station's login QR card and logs in. Uses the browser's
// BarcodeDetector where it has one, else jsQR (loaded only when needed). Without
// a camera the button stays hidden.
(function scanCard() {
  const button = document.querySelector('[data-scan-card]');
  if (!button || !window.HTMLDialogElement || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
  const competitionId = button.dataset.scanCard;
  // On a mat page (courts as they free up) it reads TA sheets instead, and loads the
  // bout onto this court by posting to data-scan-bout.
  const boutTarget = button.dataset.scanBout || '';
  const unitScan = button.dataset.scanKind === 'unit';
  const loginScan = button.dataset.scanKind === 'login';
  const what = unitScan ? 'division sheet' : boutTarget ? 'TA sheet' : 'card';
  // The login page is translated, so it gives its words as data-text-* (English otherwise).
  const say = (name, english) => button.dataset[`text${name}`] || english;
  const CAMERA_KEY = 'gms-scan-camera';
  button.hidden = false;

  const remembered = () => { try { return localStorage.getItem(CAMERA_KEY) || ''; } catch (error) { return ''; } };
  const remember = (id) => { try { localStorage.setItem(CAMERA_KEY, id); } catch (error) { /* private window */ } };

  let jsQRLoaded = null;
  const loadJsQR = () => jsQRLoaded || (jsQRLoaded = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/vendor/jsQR.js';
    script.onload = () => resolve(window.jsQR);
    script.onerror = () => { jsQRLoaded = null; reject(new Error('jsQR')); };
    document.head.append(script);
  }));

  // A reader that takes a video frame and returns the QR text, or null.
  const makeReader = async () => {
    if (window.BarcodeDetector) {
      try {
        const formats = await window.BarcodeDetector.getSupportedFormats();
        if (formats.includes('qr_code')) {
          const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
          return async (video) => ((await detector.detect(video))[0] || {}).rawValue || null;
        }
      } catch (error) { /* fall back to jsQR */ }
    }
    const jsQR = await loadJsQR();
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    let turn = 0;
    // Alternates the whole frame with its middle at full detail: a webcam's card
    // QR is small in the picture, and shrinking the whole frame blurs it away.
    return async (video) => {
      const w = video.videoWidth;
      const h = video.videoHeight;
      const side = Math.min(w, h);
      turn += 1;
      const [sx, sy, sw, sh] = turn % 2 ? [0, 0, w, h] : [(w - side) / 2, (h - side) / 2, side, side];
      const scale = Math.min(1, 960 / Math.max(sw, sh));
      canvas.width = Math.round(sw * scale);
      canvas.height = Math.round(sh * scale);
      context.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
      const found = jsQR(context.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height, { inversionAttempts: 'attemptBoth' });
      return found ? found.data : null;
    };
  };

  // Only athlete cards: /admin/competitions/<id>/athletes/<fighter>, from any host.
  const readCard = (text) => {
    let url;
    try { url = new URL(text); } catch (error) { return null; }
    // A login QR: only its path is followed, on this site, whatever host it names.
    if (loginScan) return /^\/login\/qr\/[A-Za-z0-9_-]+\/?$/.test(url.pathname) ? { login: url.pathname } : null;
    if (unitScan) {
      const sheet = url.pathname.match(/^\/admin\/competitions\/(\d+)\/poomsae\/mat\/unit\/([^/]+)\/?$/);
      if (sheet) return { competitionId: sheet[1], field: 'unit', fighterId: decodeURIComponent(sheet[2]) };
      const athlete = url.pathname.match(/^\/admin\/competitions\/(\d+)\/athletes\/(\d+)\/?$/);
      return athlete ? { competitionId: athlete[1], field: 'fighter', fighterId: athlete[2] } : null;
    }
    const match = boutTarget
      ? url.pathname.match(/^\/admin\/competitions\/(\d+)\/mat\/bout\/(\d+)\/?$/)
      : url.pathname.match(/^\/admin\/competitions\/(\d+)\/athletes\/(\d+)\/?$/);
    return match ? { competitionId: match[1], field: 'bout', fighterId: match[2] } : null;
  };

  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };

  button.addEventListener('click', async () => {
    const dialog = element('dialog', 'modal scan-dialog');
    const heading = element('h2', '', say('Heading', unitScan ? 'Scan a division sheet' : boutTarget ? 'Scan a TA sheet' : 'Scan an athlete card'));
    const video = element('video', 'scan-video');
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('aria-hidden', 'true');
    const status = element('p', 'scan-status', say('Starting', 'Starting the camera…'));
    status.setAttribute('aria-live', 'polite');
    const pickerRow = element('p', 'scan-camera');
    pickerRow.hidden = true;
    const picker = element('select');
    picker.id = 'scan-camera';
    const pickerLabel = element('label', '', say('Camera', 'Camera'));
    pickerLabel.htmlFor = picker.id;
    pickerRow.append(pickerLabel, picker);
    const close = element('button', 'btn secondary', say('Close', 'Close'));
    close.type = 'button';
    dialog.append(heading, video, status, pickerRow, close);
    document.body.append(dialog);
    dialog.showModal();

    let stream = null;
    let running = true;
    const stopStream = () => {
      if (stream) stream.getTracks().forEach((track) => track.stop());
      stream = null;
    };
    close.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => { running = false; stopStream(); dialog.remove(); });

    // Starts the chosen camera, or else the back camera on a phone. A large
    // picture is asked for, since a card held up to a webcam is small in it.
    const size = { width: { ideal: 1920 }, height: { ideal: 1080 } };
    const anyCamera = { facingMode: { ideal: 'environment' }, ...size };
    const start = async (deviceId) => {
      stopStream();
      let next;
      try {
        next = await navigator.mediaDevices.getUserMedia({ video: deviceId ? { deviceId: { exact: deviceId }, ...size } : anyCamera, audio: false });
      } catch (error) {
        // A remembered camera that's since been unplugged: use any camera.
        if (!deviceId || !['OverconstrainedError', 'NotFoundError', 'NotReadableError'].includes(error.name)) throw error;
        next = await navigator.mediaDevices.getUserMedia({ video: anyCamera, audio: false });
      }
      if (!running) {
        next.getTracks().forEach((track) => track.stop());
        return '';
      }
      stream = next;
      const settings = stream.getVideoTracks()[0].getSettings();
      // A webcam faces the official, so it's shown like a mirror; a phone's back camera isn't.
      video.classList.toggle('scan-mirror', settings.facingMode !== 'environment');
      video.srcObject = stream;
      await video.play();
      return settings.deviceId || '';
    };

    let current;
    try {
      current = await start(remembered());
    } catch (error) {
      video.hidden = true;
      status.textContent = error && error.name === 'NotAllowedError'
        ? say('Blocked', 'The camera is blocked. Allow it for this site in the browser, or search by name instead.')
        : say('Nocamera', 'No camera could be started. Check it isn’t in use by another app, or search by name instead.');
      return;
    }
    if (!running) return;

    // Camera names are only given once the camera is allowed, so list them now.
    try {
      const cameras = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
      if (cameras.length > 1) {
        cameras.forEach((camera, i) => {
          const option = element('option', '', camera.label || `Camera ${i + 1}`);
          option.value = camera.deviceId;
          option.selected = camera.deviceId === current;
          picker.append(option);
        });
        pickerRow.hidden = false;
        picker.addEventListener('change', async () => {
          status.textContent = say('Switching', 'Switching camera…');
          try {
            await start(picker.value);
            remember(picker.value);
            status.textContent = say('Hold', `Hold the ${what}’s QR code in front of the camera.`);
          } catch (error) {
            status.textContent = say('Othercamera', 'That camera could not be started. Try another one.');
          }
        });
      }
    } catch (error) { /* no camera list: keep the one that started */ }

    let read;
    try {
      read = await makeReader();
    } catch (error) {
      status.textContent = say('Noscanner', 'The scanner could not load. Check the connection, or search by name instead.');
      return;
    }
    status.textContent = say('Hold', `Hold the ${what}’s QR code in front of the camera.`);

    let lastWrong = '';
    const tick = async () => {
      if (!running) return;
      let text = null;
      if (stream && video.readyState >= 2 && video.videoWidth) {
        try { text = await read(video); } catch (error) { text = null; }
      }
      const card = text && readCard(text);
      if (card && card.login) {
        running = false;
        stopStream();
        status.textContent = say('Found', 'Found. Logging in…');
        window.location.assign(card.login);
        return;
      }
      if (card && card.competitionId === competitionId) {
        running = false;
        stopStream();
        if (boutTarget) {
          status.textContent = unitScan ? 'Found. Loading the division onto this court…' : 'Found. Loading the bout onto this court…';
          const form = document.createElement('form');
          form.method = 'post';
          form.action = boutTarget;
          [['_csrf', document.querySelector('input[name="_csrf"]').value], [card.field, card.fighterId]].forEach(([name, value]) => {
            const input = document.createElement('input');
            input.type = 'hidden';
            input.name = name;
            input.value = value;
            form.append(input);
          });
          document.body.append(form);
          form.submit();
          return;
        }
        status.textContent = 'Found. Opening their weigh-in…';
        window.location.assign(`/admin/competitions/${competitionId}/weigh-in/athlete/${card.fighterId}`);
        return;
      }
      if (text && text !== lastWrong) {
        lastWrong = text;
        status.textContent = card ? `This ${what} is for a different competition.` : say('Wrong', `That QR code isn’t ${unitScan ? 'a division sheet or athlete card' : boutTarget ? 'a TA sheet' : 'an athlete card'}.`);
      }
      setTimeout(tick, 120);
    };
    tick();
  });
})();

// Athletes › Upload documents and photos: many files picked (or dropped) at once go
// into the rows of the athletes whose first and last names are in their file names.
// Nothing is guessed silently: matched files show in their row's own file box, the
// rest wait under "To check" for the coach to choose, and only Save all sends them.
// Without this, each row's file boxes work on their own.
(function batchUpload() {
  const form = document.querySelector('[data-batch-upload]');
  if (!form || !window.DataTransfer) return;
  const pick = form.querySelector('[data-batch-pick]');
  const picker = form.querySelector('[data-batch-files]');
  const count = form.querySelector('[data-batch-count]');
  const unmatchedBox = form.querySelector('[data-batch-unmatched]');
  const unmatchedList = unmatchedBox.querySelector('ul');
  const maxFiles = Number(form.dataset.maxFiles);
  const maxBytes = Number(form.dataset.maxBytes);
  // The page's words in its language (data-text-* on the form), with {name} values.
  const say = (key, values = {}) => String(form.dataset[key] || '').replace(/\{(\w+)\}/g, (all, name) => (name in values ? values[name] : all));
  pick.hidden = false;

  // "José MARTÍNEZ_photo.JPG" → ["jose", "martinez", "photo"]
  const words = (text) => String(text).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const rows = [...form.querySelectorAll('[data-batch-row]')].map((row) => ({
    row,
    id: row.dataset.id,
    name: row.dataset.name,
    names: [...words(row.dataset.first), ...words(row.dataset.last)],
    input: { document: row.querySelector('input[name^="document_"]'), photo: row.querySelector('input[name^="photo_"]') },
  }));
  const PHOTO_WORDS = ['photo', 'picture', 'pic', 'headshot', 'portrait'];
  const DOCUMENT_WORDS = ['card', 'grading', 'certificate', 'cert', 'document', 'doc'];

  const setFile = (input, file) => {
    const transfer = new DataTransfer();
    if (file) transfer.items.add(file);
    input.files = transfer.files;
    if (file) input.dispatchEvent(new Event('change', { bubbles: true })); // so a big photo is shrunk
  };
  const isPdf = (file) => file.type === 'application/pdf' || /\.pdf$/i.test(file.name);

  // Which of the athlete's two file boxes a file belongs in, or null when it doesn't fit.
  function slotFor(row, file, nameWords) {
    const empty = (kind) => row.input[kind] && row.input[kind].files.length === 0;
    if (nameWords.some((w) => PHOTO_WORDS.includes(w))) return !isPdf(file) && empty('photo') ? 'photo' : null;
    if (nameWords.some((w) => DOCUMENT_WORDS.includes(w)) || isPdf(file)) return empty('document') ? 'document' : null;
    // A picture with neither word: the document first, as that's the one entries need.
    if (empty('document')) return 'document';
    return empty('photo') ? 'photo' : null;
  }

  function place(files) {
    files.forEach((file) => {
      const nameWords = words(file.name.replace(/\.[^.]+$/, ''));
      const found = rows.filter((r) => r.names.length > 0 && r.names.every((w) => nameWords.includes(w)));
      const kind = found.length === 1 ? slotFor(found[0], file, nameWords) : null;
      if (kind) setFile(found[0].input[kind], file);
      else addUnmatched(file);
    });
    picker.value = '';
    update();
  }

  // A file that matched no one (or two people, or a full or locked slot): the coach picks.
  function addUnmatched(file) {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = file.name;
    const choose = document.createElement('select');
    choose.setAttribute('aria-label', say('textWho', { file: file.name }));
    const none = document.createElement('option');
    none.value = '';
    none.textContent = say('textChoose');
    choose.append(none);
    rows.forEach((r) => ['document', 'photo'].filter((kind) => r.input[kind]).forEach((kind) => {
      if (kind === 'photo' && isPdf(file)) return;
      const option = document.createElement('option');
      option.value = `${r.id}:${kind}`;
      option.textContent = `${r.name} · ${say(kind === 'photo' ? 'textPhoto' : 'textDocument')}`;
      choose.append(option);
    }));
    const leave = document.createElement('button');
    leave.type = 'button';
    leave.className = 'btn secondary small';
    leave.textContent = say('textLeave');
    choose.addEventListener('change', () => {
      const [id, kind] = choose.value.split(':');
      const row = rows.find((r) => r.id === id);
      if (!row) return;
      setFile(row.input[kind], file);
      item.remove();
      update();
    });
    leave.addEventListener('click', () => { item.remove(); update(); });
    item.append(label, choose, leave);
    unmatchedList.append(item);
  }

  // How many files are ready, how many wait, and whether it's too much for one save.
  function chosenFiles() {
    return rows.flatMap((r) => Object.values(r.input).filter(Boolean).flatMap((input) => [...input.files]));
  }
  function update() {
    const chosen = chosenFiles();
    const bytes = chosen.reduce((sum, file) => sum + file.size, 0);
    const waiting = unmatchedList.children.length;
    const over = chosen.length > maxFiles || bytes > maxBytes;
    rows.forEach((r) => r.row.classList.toggle('batch-filled', Object.values(r.input).some((input) => input && input.files.length > 0)));
    unmatchedBox.hidden = waiting === 0;
    const parts = [chosen.length === 1 ? say('textReadyOne') : say('textReady', { n: chosen.length })];
    if (waiting > 0) parts.push(say('textWaiting', { n: waiting }));
    if (over) parts.push(say('textOver', { n: maxFiles, mb: Math.round(maxBytes / 1024 / 1024) }));
    count.textContent = chosen.length + waiting > 0 ? parts.join(' · ') : '';
    count.classList.toggle('warn-text', over);
    return over;
  }

  picker.addEventListener('change', () => place([...picker.files]));
  const drop = pick.querySelector('.batch-drop');
  ['dragenter', 'dragover'].forEach((type) => drop.addEventListener(type, (event) => { event.preventDefault(); drop.classList.add('dragging'); }));
  ['dragleave', 'drop'].forEach((type) => drop.addEventListener(type, () => drop.classList.remove('dragging')));
  drop.addEventListener('drop', (event) => {
    event.preventDefault();
    place([...event.dataTransfer.files]);
  });
  form.addEventListener('change', (event) => {
    if (event.target.closest('[data-batch-row]')) update();
  });
  form.addEventListener('submit', (event) => {
    if (update()) {
      event.preventDefault();
      count.scrollIntoView({ block: 'center' });
    }
  });
})();

// TA sheets (forms with data-print-pdf): fetch the PDF and print it from a hidden frame,
// so the desk stays on its page. If the answer isn't a PDF (the sheet wasn't ready),
// reload to show why. Without JavaScript the form opens the PDF in a tab.
//
// Auto-print (the weigh-in's switch, remembered per computer): whenever the TA sheets
// list shows sheets not printed yet, on load and after each live update, print them all.
// In Chrome or Edge started with --kiosk-printing they go straight to the default
// printer with no dialog. The server marks each printed, so they print once.
(function printPdfForms() {
  if (!window.fetch || !window.URL || !URL.createObjectURL) return;

  // Prints the PDF a form returns. Returns true once printing started; quiet skips the
  // reload when the answer isn't a PDF (auto-print: another desk may have printed it).
  async function printForm(form, { quiet = false } = {}) {
    const response = await fetch(form.action, { method: 'POST', body: new URLSearchParams(new FormData(form)), credentials: 'same-origin', headers: quiet ? BACKGROUND : {} });
    const blob = await response.blob();
    if (!response.ok || blob.type !== 'application/pdf') {
      if (!quiet) window.location.reload();
      return false;
    }
    const url = URL.createObjectURL(blob);
    let frame = document.getElementById('print-frame');
    if (!frame) {
      frame = document.createElement('iframe');
      frame.id = 'print-frame';
      frame.className = 'print-frame';
      frame.title = 'TA sheet to print';
      document.body.append(frame);
    }
    frame.onload = () => {
      try {
        frame.contentWindow.focus();
        frame.contentWindow.print();
      } catch (error) {
        window.open(url, '_blank');
      }
    };
    frame.src = url;
    return true;
  }

  document.addEventListener('submit', async (event) => {
    const form = event.target;
    if (event.defaultPrevented || !form.matches('[data-print-pdf]')) return;
    event.preventDefault();
    const button = form.querySelector('button');
    if (button) button.disabled = true;
    try {
      await printForm(form);
    } catch (error) {
      form.submit();
    } finally {
      if (button) button.disabled = false;
    }
  });

  const auto = document.querySelector('[data-auto-print]');
  if (!auto) return;
  const key = `gms-auto-print-${auto.dataset.competition}`;
  const toggle = auto.querySelector('input[type="checkbox"]');
  const status = auto.querySelector('[data-auto-print-status]');
  auto.hidden = false;
  try { toggle.checked = localStorage.getItem(key) === '1'; } catch (error) { /* private window: starts off */ }

  let printing = false;
  async function printNew() {
    if (!toggle.checked || printing) return;
    const all = document.querySelector('#ta-sheets form[data-print-pdf] input[name="pending"]');
    if (!all) return;
    const waiting = [...document.querySelectorAll('#ta-sheets tr.ta-to-print')].map((row) => row.dataset.taLabel).filter(Boolean);
    printing = true;
    try {
      if (await printForm(all.closest('form'), { quiet: true })) {
        const time = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
        status.textContent = `Printed ${waiting.join('; ') || 'the waiting sheets'} at ${time}.`;
      }
    } catch (error) {
      status.textContent = 'Couldn’t reach the site to print. It will try again with the next update.';
    } finally {
      printing = false;
    }
  }

  toggle.addEventListener('change', () => {
    try { localStorage.setItem(key, toggle.checked ? '1' : '0'); } catch (error) { /* not remembered */ }
    status.textContent = toggle.checked ? 'On: new sheets print as soon as they’re ready.' : '';
    printNew();
  });
  document.addEventListener('live:updated', printNew);
  if (toggle.checked) status.textContent = 'On: new sheets print as soon as they’re ready.';
  printNew();
})();

// A Print button for pages that print as they are (the login QR card). Hidden without JavaScript.
document.querySelectorAll('[data-print-page]').forEach((button) => {
  button.hidden = false;
  button.addEventListener('click', () => window.print());
});

// Generate buttons beside password fields: fill in a random password and show it, so the
// admin can note it down before saving. Hidden without JavaScript, where they type their own.
document.querySelectorAll('[data-generate-password]').forEach((button) => {
  const input = document.getElementById(button.dataset.generatePassword);
  if (!input || !window.crypto) return;
  button.hidden = false;
  button.addEventListener('click', () => {
    const letters = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no look-alikes (l, 1, O, 0)
    const bytes = crypto.getRandomValues(new Uint8Array(14));
    const raw = Array.from(bytes, (b) => letters[b % letters.length]).join('');
    input.value = `${raw.slice(0, 7)}-${raw.slice(7)}`;
    input.type = 'text';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.select();
  });
});

// Poomsae score sheets on a judge's tablet or phone: −0.3 (left thumb) and −0.1
// (right thumb) count mistakes, the green +0.3 / +0.1 under each take one back,
// − / + step each part by 0.1, and the Accuracy, Presentation and Total tiles follow.
// Without JavaScript the number boxes work on their own.
document.querySelectorAll('[data-score-sheet]').forEach((sheet) => {
  const start = Number(sheet.dataset.start) || 0;
  const counts = [...sheet.querySelectorAll('[data-count]')];
  const parts = [...sheet.querySelectorAll('[data-part]')];
  const fixed = (n) => (Math.round(n * 10) / 10).toFixed(1);
  const sum = (half) => parts.filter((p) => p.dataset.part === half).reduce((s, p) => s + (Number(p.value) || 0), 0);
  const show = (selector, value) => {
    const el = sheet.querySelector(selector);
    if (el) el.textContent = fixed(value);
  };
  function update() {
    const first = start
      ? Math.max(0, start - counts.reduce((s, c) => s + (Number(c.value) || 0) * Number(c.dataset.count), 0))
      : sum('first');
    const second = sum('second');
    show('[data-sheet-first]', first);
    show('[data-sheet-second]', second);
    show('[data-sheet-sum]', first + second);
  }
  sheet.querySelectorAll('[data-sheet-pad]').forEach((pad) => { pad.hidden = false; });
  sheet.querySelectorAll('[data-tap]').forEach((button) => {
    const input = sheet.querySelector(`[name="${button.dataset.tap}"]`);
    button.addEventListener('click', () => {
      input.value = Math.max(0, (Number(input.value) || 0) + Number(button.dataset.step));
      button.classList.remove('tapped');
      void button.offsetWidth; // restart the flash on quick repeated taps
      button.classList.add('tapped');
      update();
    });
  });
  const stepButton = (label, input, delta) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sheet-step-btn';
    b.textContent = label;
    b.setAttribute('aria-label', `${delta > 0 ? 'Raise' : 'Lower'} ${input.closest('label').firstElementChild.textContent.trim()}`);
    b.addEventListener('click', () => {
      const next = Math.round(((Number(input.value) || 0) + delta) * 10) / 10;
      input.value = fixed(Math.min(Number(input.max), Math.max(Number(input.min), next)));
      update();
    });
    return b;
  };
  parts.forEach((input) => {
    input.before(stepButton('−', input, -0.1));
    input.after(stepButton('+', input, 0.1));
  });
  sheet.addEventListener('input', update);
  update();
});

// The footer's language switch: picking a language sends it at once.
(function languagePick() {
  const pick = document.querySelector('[data-language-pick]');
  if (!pick) return;
  const go = pick.form.querySelector('[data-language-go]');
  if (go) go.hidden = true;
  pick.addEventListener('change', () => pick.form.submit());
}());

// Division setup: picking a World Taekwondo category fills its row in; typing in the
// row afterwards makes it Custom, so the server keeps what was typed.
(function agePresets() {
  const fields = { age_name: 'name', age_min: 'min', age_max: 'max', age_male: 'male', age_female: 'female' };
  document.addEventListener('change', (event) => {
    const pick = event.target;
    if (!pick.matches('[data-age-preset]')) return;
    const option = pick.selectedOptions[0];
    if (!option || !option.value) return;
    const row = pick.closest('[data-age-row]');
    Object.entries(fields).forEach(([name, key]) => {
      const input = row.querySelector(`[name="${name}"]`);
      if (input) input.value = option.dataset[key];
    });
  });
  document.addEventListener('input', (event) => {
    const row = event.target.closest('[data-age-row]');
    if (!row || event.target.matches('[data-age-preset]')) return;
    const pick = row.querySelector('[data-age-preset]');
    if (pick) pick.value = '';
  });
}());

// The GMS app (the site installed, or the Android APK): a service worker that shows a
// "No connection" page when a page can't load. It caches nothing else.
(function installableApp() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
})();

// Screens, mats, judges' sheets and the weigh-in keep a phone or tablet awake while open,
// as they're watched or used for long stretches without a touch.
(function keepAwake() {
  if (!('wakeLock' in navigator)) return;
  if (!/^\/screens\/|\/mat\/|\/poomsae\/judge\/|\/weigh-in/.test(window.location.pathname)) return;
  const ask = () => { if (document.visibilityState === 'visible') navigator.wakeLock.request('screen').catch(() => {}); };
  // The lock ends whenever the page is hidden, so take it again on coming back.
  document.addEventListener('visibilitychange', ask);
  ask();
})();

// The weigh-in's forms ([data-stay-forms]: weighing, inspection ticks, decisions, undo) are
// sent in the background: the page's live parts are swapped for the fresh ones and the page
// stays where it was, with any message shown for a moment at the foot of the screen.
// Without JavaScript they post and reload as before.
(function stayInPlace() {
  if (!document.querySelector('[data-stay-forms]') || !window.fetch || !window.DOMParser) return;
  // Shared with the live updates above: they wait while a step is sent, and drop a copy
  // fetched before its answer arrived.
  const stay = { busy: 0, swappedAt: 0 };
  window.gmsStay = stay;
  const toasts = document.createElement('div');
  toasts.className = 'toasts';
  toasts.setAttribute('aria-live', 'polite');
  document.body.append(toasts);
  const say = (notice) => {
    const item = document.createElement('div');
    item.className = notice.className;
    item.textContent = notice.textContent.trim();
    toasts.append(item);
    setTimeout(() => item.remove(), 6000);
  };

  // Optimistic UI: a tick ([data-optimistic-tick], the weigh-in's inspection) shows its new
  // state as soon as it's tapped; the answer's fresh copy of the page then confirms it, or
  // puts the real state back with the server's message. Returns how to undo the flip.
  const flipTick = (form) => {
    const button = form.querySelector('button.tick');
    const input = form.querySelector('input[name="inspected"]');
    if (!button || !input) return () => {};
    const before = { value: input.value, html: button.innerHTML, pressed: button.getAttribute('aria-pressed'), label: button.getAttribute('aria-label') };
    const on = input.value === '1';
    button.classList.toggle('ticked', on);
    button.setAttribute('aria-pressed', String(on));
    button.setAttribute('aria-label', on ? form.dataset.labelOn : form.dataset.labelOff);
    const [box, text] = button.querySelectorAll('span');
    if (box) box.textContent = on ? '✓' : '';
    if (text) text.textContent = on ? form.dataset.textOn : form.dataset.textOff;
    return () => {
      input.value = before.value;
      button.innerHTML = before.html;
      button.classList.toggle('ticked', !on);
      button.setAttribute('aria-pressed', before.pressed);
      button.setAttribute('aria-label', before.label);
    };
  };

  document.addEventListener('submit', async (event) => {
    const form = event.target;
    if (event.defaultPrevented || !form.closest('[data-stay-forms]') || form.method.toLowerCase() !== 'post' || form.target || form.matches('[data-print-pdf]')) return;
    event.preventDefault();
    const body = new URLSearchParams(new FormData(form));
    // The button pressed says what to do (Check, Keep, Move, Disqualify...).
    if (event.submitter && event.submitter.name) body.append(event.submitter.name, event.submitter.value);
    form.querySelectorAll('button').forEach((button) => { button.disabled = true; });
    const undoFlip = form.matches('[data-optimistic-tick]') ? flipTick(form) : null;
    // Any other step greys its row until the answer comes, so a tap is seen at once.
    const row = undoFlip ? null : form.closest('tr, li');
    if (row) row.setAttribute('aria-busy', 'true');
    stay.busy += 1;
    try {
      // The attribute, not form.action: these forms have a button named "action", which hides it.
      const address = new URL(form.getAttribute('action') || window.location.href, window.location.href);
      const response = await fetch(address, { method: 'POST', body, credentials: 'same-origin' });
      // Anywhere but this page (logged out, an error): go there, as the plain form would.
      if (!response.ok || new URL(response.url).pathname !== window.location.pathname) {
        window.location.assign(response.url);
        return;
      }
      const page = new DOMParser().parseFromString(await response.text(), 'text/html');
      document.querySelectorAll('[data-live-part]').forEach((part) => {
        const fresh = page.querySelector(`[data-live-part="${part.dataset.livePart}"]`);
        if (fresh) part.innerHTML = fresh.innerHTML;
      });
      stay.swappedAt = Date.now();
      page.querySelectorAll('main > .notice').forEach(say);
      document.dispatchEvent(new CustomEvent('live:updated'));
    } catch (error) {
      // Sent the plain way instead: with the form as it was, not as the flip left it.
      if (undoFlip) undoFlip();
      form.submit();
    } finally {
      if (row) row.removeAttribute('aria-busy');
      stay.busy -= 1;
      form.querySelectorAll('button').forEach((button) => { button.disabled = false; });
    }
  });
})();

// Event dates on the competition form: a month calendar instead of the date boxes. A click
// adds or removes a day, Shift-click adds every day back to the last one clicked, and the
// chosen days are listed under it. It writes them into hidden event_dates fields, so the
// server reads the same form; without JavaScript the boxes work as before. A first day
// locked by entries (its box disabled) stays chosen and can't be removed.
(function eventDatePicker() {
  const fieldset = document.querySelector('[data-date-picker]');
  if (!fieldset) return;
  const boxes = [...fieldset.querySelectorAll('input[type="date"]')];
  const max = Number(fieldset.dataset.max) || 14;
  const locked = boxes.filter((box) => box.disabled && box.value).map((box) => box.value);
  const chosen = new Set(boxes.map((box) => box.value).filter(Boolean));
  const iso = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  const fromIso = (value) => new Date(`${value}T00:00:00Z`);
  const label = (value, options) => fromIso(value).toLocaleDateString('en-GB', { timeZone: 'UTC', ...options });
  const el = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text) node.textContent = text; return node; };

  // The boxes stay in the page but no longer send anything; the hidden fields below do.
  boxes.forEach((box) => { box.removeAttribute('name'); box.required = false; });
  const grid = fieldset.querySelector('.form-row');
  if (grid) grid.hidden = true;
  const oldHint = fieldset.querySelector('[data-date-boxes-hint]');
  if (oldHint) oldHint.textContent = `Click each competition day; they don't need to be in a row. Shift-click a second day to choose every day in between. Up to ${max} days; ages use the first.`;
  const fields = el('div');
  const picker = el('div', 'date-picker');
  const head = el('div', 'date-picker-head');
  const back = el('button', 'btn secondary small', '‹');
  const next = el('button', 'btn secondary small', '›');
  back.type = 'button';
  next.type = 'button';
  back.setAttribute('aria-label', 'Previous month');
  next.setAttribute('aria-label', 'Next month');
  const title = el('strong', 'date-picker-title');
  title.setAttribute('aria-live', 'polite');
  head.append(back, title, next);
  const days = el('div', 'date-picker-days');
  const list = el('p', 'date-picker-chosen');
  const note = el('p', 'hint');
  note.setAttribute('aria-live', 'polite');
  picker.append(head, days);
  fieldset.append(picker, list, note, fields);

  const first = [...chosen].sort()[0];
  let month = first ? fromIso(first) : new Date(Date.UTC(new Date().getFullYear(), new Date().getMonth(), 1));
  month = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), 1));
  let anchor = null;

  const sync = () => {
    fields.replaceChildren(...[...chosen].filter((d) => !locked.includes(d)).sort().map((value) => {
      const input = el('input');
      input.type = 'hidden';
      input.name = 'event_dates';
      input.value = value;
      return input;
    }));
    const sorted = [...chosen].sort();
    list.replaceChildren(...(sorted.length === 0 ? [el('span', 'hint', 'No days chosen yet.')] : sorted.map((value) => {
      const chip = el('span', 'date-chip', label(value, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }));
      if (!locked.includes(value)) {
        const remove = el('button', 'link-button', '×');
        remove.type = 'button';
        remove.setAttribute('aria-label', `Remove ${label(value, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}`);
        remove.addEventListener('click', () => { chosen.delete(value); draw(); });
        chip.append(remove);
      }
      return chip;
    })));
  };

  const toggle = (value, range) => {
    note.textContent = '';
    if (locked.includes(value)) { note.textContent = 'The first day is fixed now that clubs have entered.'; return; }
    if (range && anchor && anchor !== value) {
      const [a, b] = [anchor, value].sort();
      for (let d = fromIso(a); iso(d) <= b; d.setUTCDate(d.getUTCDate() + 1)) {
        if (chosen.size >= max && !chosen.has(iso(d))) { note.textContent = `At most ${max} days.`; break; }
        chosen.add(iso(d));
      }
    } else if (chosen.has(value)) {
      chosen.delete(value);
    } else if (chosen.size >= max) {
      note.textContent = `At most ${max} days.`;
      return;
    } else {
      chosen.add(value);
    }
    anchor = value;
    draw();
  };

  function draw() {
    title.textContent = month.toLocaleDateString('en-GB', { timeZone: 'UTC', month: 'long', year: 'numeric' });
    const cells = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((name) => el('span', 'date-picker-weekday', name));
    const lead = (month.getUTCDay() + 6) % 7; // Monday first
    for (let i = 0; i < lead; i += 1) cells.push(el('span'));
    for (let d = new Date(month); d.getUTCMonth() === month.getUTCMonth(); d.setUTCDate(d.getUTCDate() + 1)) {
      const value = iso(d);
      const day = el('button', 'date-picker-day', String(d.getUTCDate()));
      day.type = 'button';
      day.setAttribute('aria-pressed', chosen.has(value) ? 'true' : 'false');
      day.setAttribute('aria-label', label(value, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }));
      if (locked.includes(value)) day.classList.add('locked');
      if (value === iso(new Date(Date.UTC(new Date().getFullYear(), new Date().getMonth(), new Date().getDate())))) day.classList.add('today');
      day.addEventListener('click', (event) => toggle(value, event.shiftKey));
      cells.push(day);
    }
    days.replaceChildren(...cells);
    sync();
  }

  back.addEventListener('click', () => { month = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() - 1, 1)); draw(); });
  next.addEventListener('click', () => { month = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1)); draw(); });
  // The boxes said the first day was needed; the calendar says so itself.
  fieldset.closest('form').addEventListener('submit', (event) => {
    if (chosen.size > 0) return;
    event.preventDefault();
    note.textContent = 'Choose at least one competition day.';
    picker.scrollIntoView({ block: 'center' });
  });
  draw();
})();

// Age group tables on Division setup and the Settings defaults ([data-row-list]): Add age
// group above the table puts a blank row at the top, Remove takes a row out, and the blank
// spare rows the page brings for adding go. A removed row simply isn't sent, and the server
// skips blank rows, so saving works the same. Without JavaScript the spare rows stay.
(function rowLists() {
  document.querySelectorAll('[data-row-list]').forEach((list) => {
    const body = list.querySelector('tbody');
    if (!body) return;
    // The server skips a row whose boxes are all empty, whatever its dropdowns say.
    const blank = (row) => [...row.querySelectorAll('input')].every((input) => !input.value.trim());
    const rows = () => [...body.querySelectorAll('tr')];
    // A blank row to copy for Add, its fields reset.
    const spare = rows().find(blank);
    if (!spare) return;
    const template = spare.cloneNode(true);
    template.querySelectorAll('input').forEach((input) => { input.value = ''; input.defaultValue = ''; });
    template.querySelectorAll('select').forEach((select) => { select.selectedIndex = 0; [...select.options].forEach((o, i) => { o.defaultSelected = i === 0; }); });
    // Keep at least one row, blank or not.
    rows().filter(blank).forEach((row) => { if (rows().length > 1) row.remove(); });
    const renumber = () => rows().forEach((row, i) => row.querySelectorAll('[aria-label]').forEach((field) => {
      field.setAttribute('aria-label', field.getAttribute('aria-label').replace(/(group )\d+/, `$1${i + 1}`));
    }));
    const add = list.querySelector('[data-row-add]');
    add.hidden = false;
    add.addEventListener('click', () => {
      const row = template.cloneNode(true);
      row.querySelector('[data-row-remove]').hidden = false;
      body.prepend(row);
      renumber();
      row.querySelector('input, select').focus();
    });
    list.querySelectorAll('[data-row-remove]').forEach((button) => { button.hidden = false; });
    list.addEventListener('click', (event) => {
      const button = event.target.closest('[data-row-remove]');
      if (!button) return;
      const row = button.closest('tr');
      // The table keeps one row, emptied rather than removed.
      if (rows().length === 1) row.querySelectorAll('input').forEach((input) => { input.value = ''; });
      else row.remove();
      renumber();
      add.focus();
    });
    renumber();
  });
}());

// Bout list: changing one division's day turns its event's day in Draw and schedule to
// Custom, as the page shows it once saved ([data-division-day] / [data-event-day]).
document.addEventListener('change', (event) => {
  const division = event.target.closest('[data-division-day]');
  if (!division) return;
  document.querySelectorAll(`[data-event-day="${division.dataset.divisionDay}"]`).forEach((select) => {
    const custom = select.querySelector('option[value="custom"]');
    custom.hidden = false;
    select.value = 'custom';
  });
});

// Phone notifications on the Notifications page ([data-push-toggle]): subscribes this
// browser with the site's VAPID key and sends the subscription to /notifications/push.
(function pushToggle() {
  const card = document.querySelector('[data-push-toggle]');
  if (!card) return;
  const status = card.querySelector('[data-push-status]');
  const on = card.querySelector('[data-push-on]');
  const off = card.querySelector('[data-push-off]');
  const show = (state) => {
    status.textContent = card.dataset[`text${state[0].toUpperCase()}${state.slice(1)}`];
    on.hidden = state !== 'off';
    off.hidden = state !== 'on';
  };
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) { show('unsupported'); return; }
  const post = (path, body) => fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: card.dataset.csrf, ...body }),
  });
  const send = (subscription) => {
    const { endpoint, keys } = subscription.toJSON();
    return post('/notifications/push', { endpoint, p256dh: keys.p256dh, auth: keys.auth });
  };
  navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then((registration) => {
    const refresh = () => registration.pushManager.getSubscription().then((subscription) => {
      if (Notification.permission === 'denied') show('blocked');
      else show(subscription ? 'on' : 'off');
      // Sent again on each visit, so the server keeps it under this account.
      if (subscription) send(subscription).catch(() => {});
    });
    on.addEventListener('click', () => {
      on.disabled = true;
      Notification.requestPermission().then((permission) => {
        if (permission !== 'granted') return refresh();
        const key = Uint8Array.from(atob(card.dataset.key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
        return registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
          .then(send).then(refresh);
      }).catch(refresh).finally(() => { on.disabled = false; });
    });
    off.addEventListener('click', () => {
      off.disabled = true;
      registration.pushManager.getSubscription()
        .then((subscription) => subscription && post('/notifications/push/off', { endpoint: subscription.endpoint }).then(() => subscription.unsubscribe()))
        .catch(() => {}).then(refresh).finally(() => { off.disabled = false; });
    });
    return refresh();
  }).catch(() => show('unsupported'));
}());

// Who can enter (Setup › Details): shows only the part that goes with the choice.
document.querySelectorAll('[data-open-to]').forEach((box) => {
  const choice = box.querySelector('select');
  const show = () => box.querySelectorAll('[data-open-for]').forEach((part) => { part.hidden = part.dataset.openFor !== choice.value; });
  choice.addEventListener('change', show);
  show();
});
