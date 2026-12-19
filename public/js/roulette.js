/*
 * Rulet arayüzü: çark (SVG), bahis masası, jeton seçimi, geçmiş.
 * Oyun mantığı sunucuda (server/roulette.js); burası sadece sunucudan gelen durumu gösterir
 * ve bahis isteği yollar. app.js bu dosyayı şöyle kullanır:
 *   RouletteUI.init({ Api, toast, getUser, sound })   bir kez
 *   RouletteUI.update(view)                           her yeni masa durumunda
 *   RouletteUI.tick(deadlineAt)                       ~4 kez/sn (geri sayım)
 *   RouletteUI.reset()                                masadan ayrılınca
 */
(function () {
  'use strict';

  // Avrupa ruleti çark dizilişi (saat yönünde, 0'dan başlayarak)
  const ORDER = [0, 32, 15, 19, 4, 21, 2, 25, 17, 34, 6, 27, 13, 36, 11, 30, 8, 23, 10, 5, 24, 16, 33, 1, 20, 14, 31, 9, 22, 18, 29, 7, 28, 12, 35, 3, 26];
  const RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
  const ANG = 360 / ORDER.length;
  const CHIPS = [10, 25, 50, 100, 500];
  const COLOR_TR = { red: 'kırmızı', black: 'siyah', green: 'yeşil' };
  const SVGNS = 'http://www.w3.org/2000/svg';

  const colorOf = (n) => (n === 0 ? 'green' : RED.has(n) ? 'red' : 'black');
  const $ = (id) => document.getElementById(id);
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function svg(tag, attrs) {
    const e = document.createElementNS(SVGNS, tag);
    for (const k in attrs || {}) e.setAttribute(k, attrs[k]);
    return e;
  }
  const pt = (r, deg) => {
    const a = (deg * Math.PI) / 180;
    return [+(r * Math.sin(a)).toFixed(3), +(-r * Math.cos(a)).toFixed(3)];
  };

  let ctx = null;
  let built = false;
  const S = {
    chip: 10,
    wheelDeg: 0,
    animRound: null, // çarkı hangi tur için döndürdük
    soundRound: null,
    view: null,
    cells: new Map(), // "type:value" -> { btn, badge }
    ballTimer: null,
  };

  // ---------- Çark ----------

  let w3d = null;

  function buildWheel() {
    const cv = $('r-wheel3d');
    if (cv && window.Wheel3D && cv.getContext) {
      $('r-wheel').style.display = 'none';
      cv.style.display = 'block';
      w3d = window.Wheel3D.create(cv, { order: ORDER, red: RED });
      w3d.rest(S.wheelDeg, null);
      built = true;
      return;
    }
    w3d = null;
    const root = $('r-wheel');
    root.replaceChildren();
    root.setAttribute('viewBox', '-124 -128 248 252');

    root.appendChild(svg('circle', { r: 120, fill: '#2a1b10', stroke: '#c9a24a', 'stroke-width': 2 }));

    const rot = svg('g', { id: 'r-wheel-rot' });
    rot.style.transformOrigin = '0px 0px';
    ORDER.forEach((n, i) => {
      const a0 = i * ANG - ANG / 2;
      const a1 = i * ANG + ANG / 2;
      const [x0, y0] = pt(106, a0);
      const [x1, y1] = pt(106, a1);
      const [x2, y2] = pt(72, a1);
      const [x3, y3] = pt(72, a0);
      const color = colorOf(n);
      const d = 'M' + x0 + ' ' + y0 + ' A106 106 0 0 1 ' + x1 + ' ' + y1 + ' L' + x2 + ' ' + y2 + ' A72 72 0 0 0 ' + x3 + ' ' + y3 + ' Z';
      rot.appendChild(svg('path', { d, fill: color === 'red' ? '#b3261e' : color === 'black' ? '#1b1b1b' : '#1a7a42', stroke: '#c9a24a', 'stroke-width': 0.6 }));
      const [tx, ty] = pt(90, i * ANG);
      const t = svg('text', {
        transform: 'translate(' + tx + ' ' + ty + ') rotate(' + i * ANG + ')',
        'text-anchor': 'middle',
        'dominant-baseline': 'central',
        'font-size': 9,
        'font-weight': 700,
        fill: '#fff',
      });
      t.textContent = String(n);
      rot.appendChild(t);
    });
    rot.appendChild(svg('circle', { r: 70, fill: '#3a2616', stroke: '#c9a24a', 'stroke-width': 1.5 }));
    rot.appendChild(svg('circle', { r: 44, fill: '#241609', stroke: '#c9a24a', 'stroke-width': 1 }));
    // çarkın göbeğindeki dekoratif kollar
    for (let k = 0; k < 4; k++) {
      const [bx, by] = pt(40, k * 90);
      rot.appendChild(svg('line', { x1: 0, y1: 0, x2: bx, y2: by, stroke: '#c9a24a', 'stroke-width': 2, 'stroke-linecap': 'round' }));
    }
    rot.appendChild(svg('circle', { r: 7, fill: '#c9a24a' }));
    root.appendChild(rot);

    // Top: dış yörüngede döner, sonunda cebe düşer
    const ballRot = svg('g', { id: 'r-ball-rot' });
    ballRot.style.transformOrigin = '0px 0px';
    const ballY = svg('g', { id: 'r-ball-y' });
    ballY.style.transform = 'translateY(-113px)';
    ballY.appendChild(svg('circle', { r: 4.6, fill: '#f4f4f4', stroke: '#999', 'stroke-width': 0.6 }));
    ballRot.appendChild(ballY);
    root.appendChild(ballRot);

    // Sabit gösterge (üstte)
    root.appendChild(svg('path', { d: 'M-7 -127 L7 -127 L0 -112 Z', fill: '#f2c14e', stroke: '#6b4e00', 'stroke-width': 0.8 }));
    built = true;
  }

  function setWheel(deg, ms) {
    const rot = $('r-wheel-rot');
    rot.style.transition = ms ? 'transform ' + ms + 'ms cubic-bezier(0.12, 0.55, 0.2, 1)' : 'none';
    rot.style.transform = 'rotate(' + deg + 'deg)';
  }

  // Çarkı çıkan sayıya götür. animate=false ise anında (sayfa yenilenince/geç katılınca).
  function spinTo(number, ms, animate) {
    const idx = ORDER.indexOf(number);
    const jitter = (Math.random() - 0.5) * ANG * 0.5; // cebin içinde rastgele bir nokta
    const target = -(idx * ANG + jitter);
    const delta = (((target - S.wheelDeg) % 360) + 360) % 360;
    const prevDeg = S.wheelDeg;
    S.wheelDeg += (animate ? 360 * 5 : 0) + delta;

    if (w3d) {
      clearTimeout(S.ballTimer);
      if (animate) w3d.spin({ from: prevDeg, to: S.wheelDeg, idx, ms });
      else w3d.rest(S.wheelDeg, idx);
      return;
    }

    const ballRot = $('r-ball-rot');
    const ballY = $('r-ball-y');
    clearTimeout(S.ballTimer);
    if (animate) {
      ballRot.style.transition = 'none';
      ballRot.style.transform = 'rotate(0deg)';
      ballY.style.transition = 'none';
      ballY.style.transform = 'translateY(-113px)';
      void ballRot.getBoundingClientRect(); // başlangıç durumunu uygula
      setWheel(S.wheelDeg, ms);
      ballRot.style.transition = 'transform ' + ms + 'ms cubic-bezier(0.2, 0.5, 0.3, 1)';
      ballRot.style.transform = 'rotate(-2520deg)'; // 7 tur ters yönde, sonunda yine tepede
      S.ballTimer = setTimeout(() => {
        ballY.style.transition = 'transform 0.6s ease-in';
        ballY.style.transform = 'translateY(-90px)'; // cebe düş
      }, Math.max(0, ms - 700));
    } else {
      setWheel(S.wheelDeg, 0);
      ballRot.style.transition = 'none';
      ballRot.style.transform = 'rotate(0deg)';
      ballY.style.transition = 'none';
      ballY.style.transform = 'translateY(-90px)';
    }
  }

  function idleBall() {
    if (w3d) { if (!S.view || S.view.phase !== 'results') w3d.rest(S.wheelDeg, null); return; }
    const ballY = $('r-ball-y');
    const ballRot = $('r-ball-rot');
    clearTimeout(S.ballTimer);
    ballRot.style.transition = 'none';
    ballRot.style.transform = 'rotate(0deg)';
    ballY.style.transition = 'none';
    ballY.style.transform = 'translateY(-113px)';
  }

  // ---------- Bahis masası ----------

  function cellDef(type, value, label, cls, h, v) {
    return { type, value, label, cls, h, v };
  }

  function boardCells() {
    const cells = [];
    // Sıfır
    cells.push(cellDef('straight', 0, '0', 'green', { c: '1 / span 1', r: '1 / span 3' }, { c: '1 / span 3', r: '1 / span 1' }));
    // 1-36
    for (let n = 1; n <= 36; n++) {
      const hc = 2 + Math.floor((n - 1) / 3);
      const hr = 3 - ((n - 1) % 3);
      const vr = 2 + Math.floor((n - 1) / 3);
      const vc = ((n - 1) % 3) + 1;
      cells.push(cellDef('straight', n, String(n), colorOf(n), { c: hc + ' / span 1', r: hr + ' / span 1' }, { c: vc + ' / span 1', r: vr + ' / span 1' }));
    }
    // Sütunlar (2'ye 1): 3. sütun üst satır, 1. sütun alt satır
    [3, 2, 1].forEach((val, i) => {
      cells.push(cellDef('column', val, '2:1', 'outside', { c: '14 / span 1', r: i + 1 + ' / span 1' }, { c: val === 1 ? '1 / span 1' : val === 2 ? '2 / span 1' : '3 / span 1', r: '14 / span 1' }));
    });
    // Düzineler
    [1, 2, 3].forEach((val) => {
      cells.push(cellDef('dozen', val, val + '. düzine', 'outside', { c: 2 + (val - 1) * 4 + ' / span 4', r: '4 / span 1' }, { c: '1 / span 3', r: 14 + val + ' / span 1' }));
    });
    // Dış bahisler (1:1)
    const outside = [
      ['low', '1-18', 'outside'],
      ['even', 'ÇİFT', 'outside'],
      ['red', 'KIRMIZI', 'red'],
      ['black', 'SİYAH', 'black'],
      ['odd', 'TEK', 'outside'],
      ['high', '19-36', 'outside'],
    ];
    outside.forEach(([type, label, cls], i) => {
      cells.push(cellDef(type, 0, label, cls, { c: 2 + i * 2 + ' / span 2', r: '5 / span 1' }, { c: (i % 3) + 1 + ' / span 1', r: 18 + Math.floor(i / 3) + ' / span 1' }));
    });
    return cells;
  }

  function buildBoard() {
    const board = $('r-board');
    board.replaceChildren();
    S.cells.clear();
    boardCells().forEach((c) => {
      const b = el('button', 'r-cell ' + c.cls);
      b.type = 'button';
      b.style.setProperty('--hc', c.h.c);
      b.style.setProperty('--hr', c.h.r);
      b.style.setProperty('--vc', c.v.c);
      b.style.setProperty('--vr', c.v.r);
      b.appendChild(el('span', 'r-label', c.label));
      const badge = el('span', 'r-bet hidden', '');
      b.appendChild(badge);
      b.addEventListener('click', () => place(c.type, c.value));
      board.appendChild(b);
      const stacks = el('span', 'r-stacks');
      b.appendChild(stacks);
      S.cells.set(c.type + ':' + c.value, { btn: b, badge, stacks });
    });
  }

  async function place(type, value) {
    const v = S.view;
    if (!v || !v.you || !v.you.canBet) return;
    ctx.sound && ctx.sound('chip');
    try {
      await ctx.Api.rouletteCommand({ action: 'bet', type, value, amount: S.chip });
    } catch (e) {
      ctx.toast(e.message);
    }
  }

  async function command(action) {
    try {
      await ctx.Api.rouletteCommand({ action });
    } catch (e) {
      ctx.toast(e.message);
    }
  }

  // ---------- Çizim ----------

  function fmt(n) {
    return n >= 10000 ? Math.round(n / 1000) + 'k' : String(n);
  }

  function renderChips(v) {
    const row = $('r-chip-row');
    row.replaceChildren();
    const avail = v.you.available;
    // Seçili jeton artık yetmiyorsa yetecek en büyüğüne geç
    if (S.chip > avail) {
      const ok = CHIPS.filter((c) => c <= avail);
      S.chip = ok.length ? ok[ok.length - 1] : CHIPS[0];
    }
    CHIPS.forEach((val) => {
      const b = el('button', 'chip c' + val + (val === S.chip ? ' selected' : ''), String(val));
      b.type = 'button';
      b.disabled = !v.you.canBet || val > avail;
      b.addEventListener('click', () => {
        S.chip = val;
        ctx.sound && ctx.sound('chip');
        renderChips(S.view);
      });
      row.appendChild(b);
    });
  }

  // Tutarı jetonlara böl (500'lük, 100'lük...). Örn 1500 -> [500, 500, 500]
  function chipsFor(amount) {
    const out = [];
    let left = amount;
    for (let i = CHIPS.length - 1; i >= 0; i--) {
      while (left >= CHIPS[i]) {
        out.push(CHIPS[i]);
        left -= CHIPS[i];
      }
    }
    return out;
  }

  function stackEl(p, mine) {
    const st = el('span', 'r-stack' + (mine ? ' mine' : ''));
    st.title = p.name + ': ' + p.amount + ' jeton';
    const list = chipsFor(p.amount);
    const MAXV = 5;
    // En değerli jetonlar görünsün; çok fazlaysa üstteki yeterli
    const shown = list.length > MAXV ? list.slice(0, MAXV) : list;
    shown.forEach((val, i) => {
      const c = el('i', 'mchip m' + val);
      c.style.bottom = i * 4 + 'px';
      st.appendChild(c);
    });
    const lab = el('b', 'r-stack-n', fmt(p.amount));
    st.appendChild(lab);
    return st;
  }

  function renderStacks(v) {
    const by = new Map();
    (v.spots || []).forEach((sp) => by.set(sp.type + ':' + sp.value, sp.by));
    S.cells.forEach((c, key) => {
      c.stacks.replaceChildren();
      const list = by.get(key);
      if (!list) return;
      // Aynı oyuncunun toplamı tek yığın; benimki en önde
      const sorted = list.slice().sort((a, b) => (b.name === v.me ? 1 : 0) - (a.name === v.me ? 1 : 0) || b.amount - a.amount);
      const shown = sorted.slice(0, 3);
      shown.forEach((p, i) => {
        const st = stackEl(p, p.name === v.me);
        st.style.setProperty('--i', i);
        st.style.setProperty('--n', shown.length);
        c.stacks.appendChild(st);
      });
      if (sorted.length > 3) c.stacks.appendChild(el('b', 'r-stack-more', '+' + (sorted.length - 3)));
      c.stacks.title = sorted.map((p) => p.name + ': ' + p.amount).join('\n');
    });
  }

  function renderBoard(v) {
    const mine = new Map();
    v.you.bets.forEach((b) => mine.set(b.type + ':' + b.value, b));
    const result = v.phase === 'results' ? v.result : null;
    S.cells.forEach((c, key) => {
      const bet = mine.get(key);
      c.btn.disabled = !v.you.canBet;
      c.badge.classList.add('hidden'); // tutar artık jeton yığınında yazıyor
      c.btn.classList.toggle('mine', !!bet);
      c.btn.classList.toggle('won', !!bet && bet.win === true);
      c.btn.classList.toggle('lost', !!bet && bet.win === false);
      c.btn.classList.toggle('hit', result !== null && key === 'straight:' + result);
    });
    renderStacks(v);
  }

  function renderHistory(v) {
    const box = $('r-history');
    box.replaceChildren();
    if (!v.history.length) {
      box.appendChild(el('span', 'muted tiny', 'Henüz çıkan sayı yok'));
      return;
    }
    v.history.forEach((n, i) => {
      box.appendChild(el('span', 'r-hist ' + colorOf(n) + (i === 0 ? ' latest' : ''), String(n)));
    });
  }

  function renderPlayers(v) {
    const ul = $('r-players');
    ul.replaceChildren();
    v.players.forEach((p) => {
      const li = el('li', p.you ? 'you' : '');
      const nm = el('span', 'r-pname', p.name + (p.connected ? '' : ' (bağlantı yok)'));
      if (p.admin) nm.appendChild(el('span', 'admin-tag', 'ADMIN'));
      li.appendChild(nm);
      if (ctx.isAdmin && ctx.isAdmin() && !p.you && !p.admin) { li.appendChild(ctx.muteButton(p.name)); li.appendChild(ctx.kickButton(p.name)); }
      let right = p.total > 0 ? p.total + ' jeton' : '—';
      let cls = 'r-ptotal';
      if (p.net != null && p.total > 0) {
        right = (p.net > 0 ? '+' : '') + p.net;
        cls += p.net > 0 ? ' win' : p.net < 0 ? ' lose' : '';
      }
      li.appendChild(el('span', cls, right));
      ul.appendChild(li);
    });
  }

  function badge(v) {
    const b = $('r-result-badge');
    if (v.phase === 'results' && v.result != null) {
      b.className = 'r-result-badge ' + colorOf(v.result);
      b.textContent = String(v.result);
    } else {
      b.className = 'r-result-badge hidden';
    }
  }

  function update(view) {
    if (!view || view.kind !== 'roulette' || !view.you) return;
    if (!built) {
      buildWheel();
      buildBoard();
    }
    const prev = S.view;
    S.view = view;
    $('r-name').textContent = view.name;
    $('hdr-chips').textContent = ctx.getUser().chips;

    // Çark: yeni tur başladıysa döndür
    if (view.phase === 'spinning' && view.result != null) {
      if (S.animRound !== view.round) {
        S.animRound = view.round;
        const remaining = view.deadlineIn == null ? view.spinMs : view.deadlineIn;
        const fresh = remaining > view.spinMs - 400; // dönüşün başındayız
        const ms = Math.max(1200, remaining - 300);
        spinTo(view.result, ms, fresh);
      }
    } else if (view.phase === 'results' && view.result != null) {
      if (S.animRound !== view.round) {
        S.animRound = view.round; // sayfa sonuç ekranında açıldı: animasyonsuz göster
        spinTo(view.result, 0, false);
      }
    } else if (view.phase === 'betting' && (!prev || prev.phase !== 'betting')) {
      idleBall();
    }

    renderChips(view);
    renderBoard(view);
    renderHistory(view);
    renderPlayers(view);
    badge(view);

    $('r-total').textContent = view.you.total;
    $('r-avail').textContent = view.you.available;
    $('r-btn-undo').disabled = !view.you.canBet || !view.you.bets.length;
    $('r-btn-clear').disabled = !view.you.canBet || !view.you.bets.length;
    $('r-btn-repeat').disabled = !view.you.canBet || !view.you.canRepeat;
    $('r-panel').classList.toggle('dim', !view.you.canBet);

    // Sonuç sesi (tur başına bir kez)
    if (view.phase === 'results' && S.soundRound !== view.round) {
      S.soundRound = view.round;
      if (view.you.total > 0 && view.you.net != null && ctx.sound) ctx.sound(view.you.net > 0 ? 'win' : view.you.net < 0 ? 'lose' : 'push');
    }
    tick(ctx.deadlineAt ? ctx.deadlineAt() : 0);
  }

  function tick(deadlineAt) {
    const v = S.view;
    if (!v || !v.you) return;
    const msg = $('r-message');
    msg.className = 'message';
    const secs = deadlineAt ? Math.max(0, Math.ceil((deadlineAt - Date.now()) / 1000)) : null;
    if (v.phase === 'betting') {
      if (!v.you.total) msg.textContent = 'Bahis için bir jeton seç, sonra tabloya dokun' + (secs != null ? ' (' + secs + ' sn)' : '');
      else msg.textContent = 'Bahislerin hazır, çark ' + (secs != null ? secs + ' sn sonra' : 'birazdan') + ' dönecek';
    } else if (v.phase === 'spinning') {
      msg.textContent = v.you.total > 0 ? 'Çark dönüyor… bol şans!' : 'Çark dönüyor…';
    } else if (v.phase === 'results') {
      const n = v.result;
      const what = n + ' ' + COLOR_TR[colorOf(n)];
      if (v.you.total > 0 && v.you.net != null) {
        const net = v.you.net;
        msg.classList.add(net > 0 ? 'win' : net < 0 ? 'lose' : 'push');
        msg.textContent = what + ' · ' + (net > 0 ? 'Kazandın (+' + net + ' jeton)' : net < 0 ? 'Kaybettin (' + net + ' jeton)' : 'Başa baş');
      } else {
        msg.textContent = what + ' · Bu tur bahis yapmadın';
      }
    }
  }

  function reset() {
    S.view = null;
    S.animRound = null;
    S.soundRound = null;
    S.wheelDeg = 0;
    built = false;
    if (w3d) w3d.stop();
    w3d = null;
    clearTimeout(S.ballTimer);
  }

  function init(c) {
    ctx = c;
    $('r-btn-undo').addEventListener('click', () => command('undo'));
    $('r-btn-clear').addEventListener('click', () => command('clear'));
    $('r-btn-repeat').addEventListener('click', () => command('repeat'));
  }

  window.RouletteUI = { init, update, tick, reset, ORDER, colorOf };
})();
