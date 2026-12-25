/*
 * Bilardo düellosu arayüzü. Vuruşu sunucu hesaplar; burada sadece nişan alma ve kaydı oynatma var.
 *   PoolUI.init({ Api, toast, sound, onUser, show })
 *   PoolUI.openLobby() / closeLobby() / resume(matchView)
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const W = 1000, H = 500, R = 12, PAD = 40, HEAD_X = 250;
  const POCKETS = [[0, 0, 30], [W, 0, 30], [0, H, 30], [W, H, 30], [W / 2, -4, 25], [W / 2, H + 4, 25]];
  const COLORS = ['#f4f1e8', '#f2c230', '#2a6fd6', '#d63b2f', '#7a3fc4', '#f08a24', '#2a9b57', '#8a2a2a', '#151515'];
  const fmt = (n) => Number(n).toLocaleString('tr-TR');

  let deps = null;
  let lobbyTimer = null;
  let es = null;
  let cur = null; // son durum görünümü
  let shown = null; // ekranda gösterilen toplar
  let anim = null;
  let pendingState = null;
  let offset = 0; // sunucu saati - yerel saat
  let aim = { angle: 0, has: false };
  let hand = null; // yerleştirilen beyaz top {x,y}
  let ghost = null;
  let raf = 0;
  let overShown = false;
  let ctx = null;

  function init(d) {
    deps = d;
    const cv = $('pg-canvas');
    ctx = cv.getContext('2d');
    $('pool-cancel').addEventListener('click', async () => {
      try {
        const r = await deps.Api.poolLeave();
        deps.onUser(r.user);
      } catch (e) { deps.toast(e.message); }
      closeStream();
      refreshLobby();
    });
    $('pg-leave').addEventListener('click', async () => {
      if (!cur) return;
      if (cur.status === 'playing' && !confirm('Maçtan çekilirsen bahsini kaybedersin. Emin misin?')) return;
      try {
        const r = await deps.Api.poolLeave();
        deps.onUser(r.user);
      } catch (e) { deps.toast(e.message); }
    });
    $('pg-over-btn').addEventListener('click', backToLobby);
    $('pg-power').addEventListener('input', () => ($('pg-power-v').textContent = $('pg-power').value));
    $('pg-shoot').addEventListener('click', shoot);
    const pt = (ev) => {
      const r = cv.getBoundingClientRect();
      return { x: ((ev.clientX - r.left) / r.width) * cv.width - PAD, y: ((ev.clientY - r.top) / r.height) * cv.height - PAD };
    };
    const move = (ev) => {
      if (!canAct()) return;
      const p = pt(ev);
      if (cur.ballInHand && !hand) {
        ghost = clampHand(p);
        return;
      }
      const c = cueBall();
      if (!c) return;
      aim.angle = Math.atan2(p.y - c.y, p.x - c.x);
      aim.has = true;
    };
    cv.addEventListener('pointermove', move);
    cv.addEventListener('pointerdown', (ev) => {
      if (!canAct()) return;
      cv.setPointerCapture && cv.setPointerCapture(ev.pointerId);
      const p = pt(ev);
      if (cur.ballInHand && !hand) {
        const g = clampHand(p);
        if (validHand(g)) {
          hand = g;
          ghost = null;
          deps.sound('ball');
        } else deps.toast('Beyaz topu buraya koyamazsın.');
        return;
      }
      move(ev);
    });
    cv.addEventListener('dblclick', () => {
      if (canAct() && cur.ballInHand && hand) hand = null;
    });
  }

  // ---------- Lobi ----------
  function openLobby() {
    refreshLobby();
    clearInterval(lobbyTimer);
    lobbyTimer = setInterval(refreshLobby, 3000);
  }
  function closeLobby() {
    clearInterval(lobbyTimer);
    lobbyTimer = null;
  }

  async function refreshLobby() {
    let r;
    try {
      r = await deps.Api.poolInfo();
    } catch (e) {
      return;
    }
    deps.onUser(r.user);
    const chips = r.user.chips;
    const box = $('pool-stakes');
    box.innerHTML = '';
    const mineWaiting = r.challenges.find((c) => c.mine);
    r.stakes.forEach((s) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn';
      b.textContent = fmt(s);
      b.disabled = chips < s || !!r.matchId;
      b.addEventListener('click', async () => {
        b.disabled = true;
        try {
          await deps.Api.poolCreate(s);
          await enterMatch();
        } catch (e) { deps.toast(e.message); }
        refreshLobby();
      });
      box.appendChild(b);
    });
    if (chips < r.stakes[0]) {
      const n = document.createElement('p');
      n.className = 'muted tiny';
      n.textContent = 'En düşük bahis ' + fmt(r.stakes[0]) + ' jeton. Bakiyen: ' + fmt(chips) + '.';
      box.appendChild(n);
    }
    const list = $('pool-list');
    list.innerHTML = '';
    const open = r.challenges.filter((c) => !c.mine);
    if (!open.length) {
      const n = document.createElement('p');
      n.className = 'muted tiny';
      n.textContent = 'Şu an açık meydan okuma yok.';
      list.appendChild(n);
    }
    open.forEach((c) => {
      const row = document.createElement('div');
      row.className = 'pool-row';
      const t = document.createElement('span');
      t.innerHTML = '<strong></strong> · bahis <b>' + fmt(c.stake) + '</b>';
      t.querySelector('strong').textContent = c.host;
      const b = document.createElement('button');
      b.className = 'btn small';
      b.type = 'button';
      b.textContent = 'Katıl';
      b.disabled = chips < c.stake || !!r.matchId;
      b.addEventListener('click', async () => {
        b.disabled = true;
        try {
          const j = await deps.Api.poolJoin(c.id);
          deps.onUser(j.user);
          await enterMatch();
        } catch (e) { deps.toast(e.message); refreshLobby(); }
      });
      row.append(t, b);
      list.appendChild(row);
    });
    $('pool-wait').classList.toggle('hidden', !mineWaiting);
    if (mineWaiting) $('pool-wait-text').textContent = 'Rakip bekleniyor… bahis: ' + fmt(mineWaiting.stake);
    if (r.matchId && !es && !mineWaiting) await enterMatch();
  }

  async function enterMatch() {
    const r = await deps.Api.poolMe();
    deps.onUser(r.user);
    if (r.match) resume(r.match);
  }

  function resume(view) {
    closeLobby();
    cur = view;
    shown = view.balls.map((b) => Object.assign({}, b));
    anim = null;
    pendingState = null;
    hand = null;
    ghost = null;
    overShown = false;
    $('pg-over').classList.add('hidden');
    deps.show('poolgame');
    applyMeta();
    openStream();
    startLoop();
  }

  function backToLobby() {
    closeStream();
    cancelAnimationFrame(raf);
    raf = 0;
    cur = null;
    deps.show('pool');
    openLobby();
  }

  // ---------- Bağlantı ----------
  function openStream() {
    closeStream();
    es = new EventSource('/api/pool/stream');
    es.addEventListener('state', (ev) => {
      const v = JSON.parse(ev.data);
      offset = v.now - Date.now();
      if (anim) pendingState = v;
      else applyState(v);
    });
    es.addEventListener('shot', (ev) => startAnim(JSON.parse(ev.data)));
    es.onerror = () => {
      if (cur && cur.status === 'finished') closeStream();
    };
  }
  function closeStream() {
    if (es) es.close();
    es = null;
  }

  function applyState(v) {
    const turnChanged = !cur || cur.turn !== v.turn || cur.seq !== v.seq;
    cur = v;
    shown = v.balls.map((b) => Object.assign({}, b));
    if (turnChanged) {
      hand = null;
      ghost = null;
      aim.has = false;
      if (v.status === 'playing' && v.turn === v.you) deps.sound('turn');
    }
    if (v.status === 'waiting') {
      // rakip bekleniyor: lobi görünümüne dönmeden bu ekranda beklenmez
    }
    applyMeta();
    if (v.status === 'finished') {
      closeStream();
      finishUI();
    }
  }

  // ---------- Kayıt oynatma ----------
  function startAnim(s) {
    if (!cur) return;
    const track = s.sim.track;
    const base = shown.map((b) => Object.assign({}, b));
    const cb = base.find((b) => b.id === 0);
    if (s.cue) {
      cb.x = s.cue.x;
      cb.y = s.cue.y;
      cb.potted = false;
    }
    anim = { t0: performance.now(), frames: s.sim.frames, track, base, events: s.sim.events.slice(), ei: 0 };
    shown = base;
    $('pg-msg').textContent = '';
  }

  function stepAnim(now) {
    const f = ((now - anim.t0) * 60) / 1000;
    const fi = Math.floor(f);
    for (const b of anim.base) {
      const t = anim.track[b.id];
      if (!t) continue;
      const idx = fi - t.s;
      if (idx < 0) continue;
      const n = t.p.length / 2;
      const k = Math.min(idx, n - 1);
      b.x = t.p[k * 2] / 10;
      b.y = t.p[k * 2 + 1] / 10;
      if (t.pot != null && fi >= t.pot) b.potted = true;
    }
    while (anim.ei < anim.events.length && anim.events[anim.ei][0] <= fi) {
      const e = anim.events[anim.ei++];
      const vol = e[2];
      if (vol > 8) deps.sound(e[1] === 2 ? 'pocket' : e[1] === 1 ? 'rail' : 'ball');
    }
    shown = anim.base;
    if (fi >= anim.frames) {
      anim = null;
      if (pendingState) {
        const v = pendingState;
        pendingState = null;
        applyState(v);
      } else if (cur) shown = cur.balls.map((b) => Object.assign({}, b));
      else shown = [];
    }
  }

  // ---------- Etkileşim ----------
  const cueBall = () => (hand ? { x: hand.x, y: hand.y } : (shown.find((b) => b.id === 0) || null));
  function canAct() {
    return !!cur && cur.status === 'playing' && cur.turn === cur.you && !anim && Date.now() + offset >= cur.readyAt;
  }
  function clampHand(p) {
    return { x: Math.max(R, Math.min(W - R, p.x)), y: Math.max(R, Math.min(H - R, p.y)) };
  }
  function validHand(p) {
    if (cur.ballInHand === 'head' && p.x > HEAD_X) return false;
    return shown.every((b) => b.id === 0 || b.potted || Math.hypot(b.x - p.x, b.y - p.y) >= 2 * R + 0.5);
  }
  async function shoot() {
    if (!canAct()) return;
    if (cur.ballInHand && !hand) {
      deps.toast('Önce beyaz topu masaya koy (dokun/tıkla).');
      return;
    }
    if (!aim.has) {
      deps.toast('Nişan almak için masaya dokun ve sürükle.');
      return;
    }
    const power = Number($('pg-power').value) / 100;
    $('pg-shoot').disabled = true;
    try {
      await deps.Api.poolShoot(aim.angle, power, cur.ballInHand ? hand : undefined);
    } catch (e) {
      deps.toast(e.message);
    }
    $('pg-shoot').disabled = false;
  }

  // ---------- Arayüz metni ----------
  function groupName(g) {
    return g === 'solid' ? 'Düz (1-7)' : g === 'stripe' ? 'Çizgili (9-15)' : 'Henüz belli değil';
  }
  function applyMeta() {
    if (!cur) return;
    $('pg-title').textContent = 'Bilardo · bahis ' + fmt(cur.stake);
    $('pg-pot').textContent = 'Havuz ' + fmt(cur.pot);
    [0, 1].forEach((i) => {
      const p = cur.players[i];
      const el = $('pg-p' + i);
      if (!p) {
        el.textContent = 'Rakip bekleniyor…';
        el.classList.remove('turn');
        return;
      }
      const potted = cur.balls.filter((b) => b.potted && b.id !== 0 && b.id !== 8 && p.group && ((b.id < 8) === (p.group === 'solid')));
      el.classList.toggle('turn', cur.status === 'playing' && cur.turn === i);
      el.classList.toggle('me', cur.you === i);
      el.innerHTML = '';
      const n = document.createElement('strong');
      n.textContent = p.name + (cur.you === i ? ' (sen)' : '') + (p.connected ? '' : ' · bağlantı yok');
      const g = document.createElement('span');
      g.className = 'muted tiny';
      g.textContent = groupName(p.group) + (p.group ? ' · cepte ' + potted.length + '/7' : '');
      el.append(n, g);
    });
    updateMsg();
    $('pg-controls').classList.toggle('hidden', cur.status !== 'playing');
  }
  function updateMsg() {
    if (!cur) return;
    const el = $('pg-msg');
    if (cur.status === 'waiting') {
      el.textContent = 'Rakip bekleniyor…';
      return;
    }
    if (cur.status === 'finished') return;
    const mine = cur.turn === cur.you;
    const left = cur.deadline ? Math.max(0, Math.ceil((cur.deadline - (Date.now() + offset)) / 1000)) : 0;
    let t = cur.message || '';
    if (mine) {
      if (cur.ballInHand && !hand) t = (cur.ballInHand === 'head' ? 'Açılış: beyaz topu çizginin gerisine koy' : 'Beyaz top sende: istediğin yere koy') + ' (dokun). ' + t;
      else t = 'Senin sıran. ' + t;
    }
    el.textContent = t + (cur.deadline ? '  ⏱ ' + left + ' sn' : '');
    el.classList.toggle('mine', mine);
  }
  function finishUI() {
    if (overShown) return;
    overShown = true;
    const won = cur.winner === cur.you;
    $('pg-over').classList.remove('hidden');
    if (cur.winner == null) {
      $('pg-over-text').textContent = cur.endReason || 'Meydan okuma iptal edildi. Bahsin iade edildi.';
      $('pg-over').classList.remove('won');
      deps.Api.poolMe().then((r) => deps.onUser(r.user)).catch(() => {});
      return;
    }
    $('pg-over-text').textContent = (won ? 'Kazandın! +' + fmt(cur.stake) + ' jeton. ' : 'Kaybettin. −' + fmt(cur.stake) + ' jeton. ') + (cur.endReason || '');
    $('pg-over').classList.toggle('won', won);
    deps.sound(won ? 'win' : 'lose');
    $('pg-controls').classList.add('hidden');
    deps.Api.poolMe().then((r) => deps.onUser(r.user)).catch(() => {});
  }

  // ---------- Çizim ----------
  function startLoop() {
    cancelAnimationFrame(raf);
    const loop = (now) => {
      raf = requestAnimationFrame(loop);
      if (anim) stepAnim(now);
      if (cur && Math.floor(now / 500) !== loop.last) {
        loop.last = Math.floor(now / 500);
        updateMsg();
      }
      draw();
    };
    raf = requestAnimationFrame(loop);
  }

  function ballDraw(c, b, x, y, r) {
    const col = COLORS[b.id < 9 ? b.id : b.id - 8];
    c.save();
    c.beginPath();
    c.arc(x + 2, y + 3, r, 0, 7);
    c.fillStyle = 'rgba(0,0,0,.3)';
    c.fill();
    c.beginPath();
    c.arc(x, y, r, 0, 7);
    c.clip();
    c.fillStyle = b.id === 0 ? COLORS[0] : b.id > 8 ? '#f4f1e8' : col;
    c.fillRect(x - r, y - r, 2 * r, 2 * r);
    if (b.id > 8) {
      c.fillStyle = col;
      c.fillRect(x - r, y - r * 0.55, 2 * r, r * 1.1);
    }
    if (b.id > 0) {
      c.beginPath();
      c.arc(x, y, r * 0.48, 0, 7);
      c.fillStyle = '#fff';
      c.fill();
      c.fillStyle = '#111';
      c.font = 'bold ' + Math.round(r * 0.7) + 'px sans-serif';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(String(b.id), x, y + 0.5);
    }
    const g = c.createRadialGradient(x - r * 0.4, y - r * 0.4, 1, x, y, r);
    g.addColorStop(0, 'rgba(255,255,255,.55)');
    g.addColorStop(0.5, 'rgba(255,255,255,0)');
    g.addColorStop(1, 'rgba(0,0,0,.25)');
    c.fillStyle = g;
    c.fillRect(x - r, y - r, 2 * r, 2 * r);
    c.restore();
  }

  function draw() {
    const c = ctx;
    const cw = c.canvas.width, ch = c.canvas.height;
    c.clearRect(0, 0, cw, ch);
    c.fillStyle = '#4a2f1c';
    c.beginPath();
    c.roundRect ? c.roundRect(0, 0, cw, ch, 26) : c.rect(0, 0, cw, ch);
    c.fill();
    c.save();
    c.translate(PAD, PAD);
    c.fillStyle = '#12603a';
    c.fillRect(0, 0, W, H);
    c.strokeStyle = 'rgba(255,255,255,.18)';
    c.lineWidth = 2;
    c.beginPath();
    c.moveTo(HEAD_X, 0);
    c.lineTo(HEAD_X, H);
    c.stroke();
    c.fillStyle = 'rgba(255,255,255,.25)';
    c.beginPath();
    c.arc(750, H / 2, 3, 0, 7);
    c.fill();
    POCKETS.forEach((p) => {
      c.beginPath();
      c.arc(p[0], p[1], p[2] * 0.85, 0, 7);
      c.fillStyle = '#050505';
      c.fill();
    });
    if (!cur) {
      c.restore();
      return;
    }
    const mine = canAct();
    const balls = shown || [];
    const cue = balls.find((b) => b.id === 0);
    for (const b of balls) {
      if (b.potted) continue;
      if (b.id === 0 && mine && cur.ballInHand) continue;
      ballDraw(c, b, b.x, b.y, R);
    }
    if (mine) {
      if (cur.ballInHand) {
        const p = hand || ghost;
        if (p) {
          c.globalAlpha = hand ? 1 : 0.55;
          ballDraw(c, { id: 0 }, p.x, p.y, R);
          c.globalAlpha = 1;
          if (!hand && !validHand(p)) {
            c.strokeStyle = '#ef6461';
            c.lineWidth = 3;
            c.beginPath();
            c.arc(p.x, p.y, R + 4, 0, 7);
            c.stroke();
          }
        }
        if (cur.ballInHand === 'head' && !hand) {
          c.fillStyle = 'rgba(255,255,255,.07)';
          c.fillRect(0, 0, HEAD_X, H);
        }
      }
      const cb = cueBall();
      if (cb && aim.has && (!cur.ballInHand || hand)) drawAim(c, cb, balls);
    }
    c.restore();
  }

  function drawAim(c, cb, balls) {
    const dx = Math.cos(aim.angle), dy = Math.sin(aim.angle);
    // ilk çarpışma noktasını bul (yalnızca çizgi için tahmin)
    let tHit = 1e9, hitBall = null;
    for (const b of balls) {
      if (b.id === 0 || b.potted) continue;
      const fx = b.x - cb.x, fy = b.y - cb.y;
      const proj = fx * dx + fy * dy;
      if (proj <= 0) continue;
      const d2 = fx * fx + fy * fy - proj * proj;
      if (d2 > 4 * R * R) continue;
      const t = proj - Math.sqrt(4 * R * R - d2);
      if (t < tHit) { tHit = t; hitBall = b; }
    }
    let railT = 1e9;
    if (dx > 0) railT = Math.min(railT, (W - R - cb.x) / dx);
    if (dx < 0) railT = Math.min(railT, (R - cb.x) / dx);
    if (dy > 0) railT = Math.min(railT, (H - R - cb.y) / dy);
    if (dy < 0) railT = Math.min(railT, (R - cb.y) / dy);
    const len = Math.min(tHit, railT);
    c.save();
    c.setLineDash([8, 8]);
    c.strokeStyle = 'rgba(255,255,255,.7)';
    c.lineWidth = 2;
    c.beginPath();
    c.moveTo(cb.x, cb.y);
    c.lineTo(cb.x + dx * len, cb.y + dy * len);
    c.stroke();
    c.setLineDash([]);
    c.beginPath();
    c.arc(cb.x + dx * len, cb.y + dy * len, R, 0, 7);
    c.stroke();
    if (hitBall) {
      const gx = cb.x + dx * len, gy = cb.y + dy * len;
      const nx = hitBall.x - gx, ny = hitBall.y - gy;
      const nl = Math.hypot(nx, ny) || 1;
      c.strokeStyle = 'rgba(255,220,120,.7)';
      c.beginPath();
      c.moveTo(hitBall.x, hitBall.y);
      c.lineTo(hitBall.x + (nx / nl) * 60, hitBall.y + (ny / nl) * 60);
      c.stroke();
    }
    // isteka
    const pw = Number($('pg-power').value) / 100;
    const back = R + 8 + pw * 50;
    c.strokeStyle = '#d9b27c';
    c.lineWidth = 6;
    c.lineCap = 'round';
    c.beginPath();
    c.moveTo(cb.x - dx * back, cb.y - dy * back);
    c.lineTo(cb.x - dx * (back + 330), cb.y - dy * (back + 330));
    c.stroke();
    c.restore();
  }

  window.PoolUI = { init, openLobby, closeLobby, resume };
})();
