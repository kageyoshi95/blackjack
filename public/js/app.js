/*
 * Arayüz (ekran) mantığı.
 * Oyun kuralları sunucuda (server/ + js/engine.js), burası sadece gösterir ve hamle isteği yollar.
 */
(function () {
  'use strict';

  const BJ = window.Blackjack; // sadece el toplamı hesabı için
  const Api = window.BJApi;

  const CHIP_VALUES = [10, 25, 50, 100, 500];
  const MIN_BET = 10;
  const VIEWS = ['loading', 'login', 'home', 'stats', 'board', 'theme', 'game', 'lobby', 'table', 'roulette', 'slots', 'jackpot'];

  // Animasyon: her kart arasında bu kadar ms beklenir
  const STEP_MS = 380;
  const ANIM_MS = 350;

  const RESULT_TEXT = {
    blackjack: 'Blackjack!',
    win: 'Kazandın',
    lose: 'Kaybettin',
    push: 'Beraberlik',
    bust: 'Battın',
  };

  const THEME_PRESETS = {
    noir: { name: 'Siyah', felt: '#111112', accent: '#e5483d', back: '#2b2b2f' },
    classic: { name: 'Klasik', felt: '#0f5132', accent: '#f2c14e', back: '#1d4f91' },
    midnight: { name: 'Gece', felt: '#1b2a5c', accent: '#7cc4ff', back: '#8e44ad' },
    burgundy: { name: 'Bordo', felt: '#6b1d2a', accent: '#f2c14e', back: '#2b2b2b' },
    neon: { name: 'Neon', felt: '#2d1b69', accent: '#39ff14', back: '#d6249f' },
    graphite: { name: 'Grafit', felt: '#2b2f36', accent: '#e8e8e8', back: '#b8860b' },
  };

  const state = {
    view: 'loading',
    user: null, // sunucudan gelen { name, chips, stats, theme }
    tableId: null, // oturduğumuz online masa (varsa)
    round: null, // sunucudan gelen tur (kapalı kart gizli)
    bet: 0,
    busy: false, // kartlar dağıtılırken true (animasyon)
    pending: false, // sunucudan cevap beklenirken true
    busyTimer: null,
    anim: null, // { rid, animated, holeUp }
  };

  // Ekranda gösterilmiş kartların id'leri (tekrar animasyon oynamasın diye)
  const seen = new Set();
  let themeTimer = null;
  let toastTimer = null;

  const $ = (id) => document.getElementById(id);

  function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function toast(message) {
    const t = $('toast');
    t.textContent = message;
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
  }

  // ---------- Tema ----------

  function shade(hex, factor) {
    const n = parseInt(hex.slice(1), 16);
    const parts = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) =>
      Math.max(0, Math.min(255, Math.round(v * factor)))
    );
    return '#' + parts.map((v) => v.toString(16).padStart(2, '0')).join('');
  }

  // Vurgu renginin üstüne siyah mı beyaz mı yazı okunur (WCAG kontrastı)
  function onAccent(hex) {
    const n = parseInt(hex.slice(1), 16);
    const lin = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    const L = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    return (L + 0.05) / 0.05 > 1.05 / (L + 0.05) ? '#140403' : '#ffffff';
  }

  function themeFromPreset(key) {
    const p = THEME_PRESETS[key];
    return { preset: key, felt: p.felt, accent: p.accent, back: p.back };
  }

  function getTheme() {
    return (state.user && state.user.theme) || themeFromPreset('noir');
  }

  function applyTheme(t) {
    const s = document.documentElement.style;
    s.setProperty('--felt', t.felt);
    s.setProperty('--felt-dark', shade(t.felt, 0.6));
    s.setProperty('--gold', t.accent);
    s.setProperty('--on-accent', onAccent(t.accent));
    s.setProperty('--back1', t.back);
    s.setProperty('--back2', shade(t.back, 0.75));
  }

  function setTheme(t) {
    state.user.theme = t;
    applyTheme(t);
    renderTheme();
    // Renk seçici sürüklenirken çok istek atmamak için kısa bekleyip kaydet
    clearTimeout(themeTimer);
    themeTimer = setTimeout(() => {
      Api.saveTheme(t).catch((e) => toast('Tema kaydedilemedi: ' + e.message));
    }, 400);
  }

  function renderTheme() {
    const t = getTheme();
    const grid = $('theme-presets');
    grid.replaceChildren();
    Object.keys(THEME_PRESETS).forEach((key) => {
      const p = THEME_PRESETS[key];
      const b = el('button', 'preset-card' + (t.preset === key ? ' active' : ''));
      b.type = 'button';
      const sw = el('div', 'swatches');
      [p.felt, p.accent, p.back].forEach((color) => {
        const s = el('span', 'swatch');
        s.style.background = color;
        sw.appendChild(s);
      });
      b.appendChild(sw);
      b.appendChild(el('span', '', p.name));
      b.addEventListener('click', () => setTheme(themeFromPreset(key)));
      grid.appendChild(b);
    });
    $('th-felt').value = t.felt;
    $('th-accent').value = t.accent;
    $('th-back').value = t.back;
  }

  function onColorInput() {
    setTheme({
      preset: 'custom',
      felt: $('th-felt').value,
      accent: $('th-accent').value,
      back: $('th-back').value,
    });
  }

  // ---------- Kart çizimi ----------

  // delay verilirse kart o kadar ms sonra "dağıtılma" animasyonuyla görünür
  function cardEl(card, hidden, delay) {
    let c;
    if (hidden) {
      c = el('div', 'card back');
    } else {
      const red = card.suit === '♥' || card.suit === '♦';
      c = el('div', 'card' + (red ? ' red' : ''));
      c.appendChild(el('span', 'c-top', card.rank));
      c.appendChild(el('span', 'c-suit', card.suit));
      c.appendChild(el('span', 'c-bottom', card.rank));
    }
    if (delay !== undefined) {
      c.classList.add('dealing');
      c.style.animationDelay = delay + 'ms';
      BJSound.play('card', delay);
    }
    return c;
  }

  // ---------- Ekran değiştirme ----------

  function showView(name) {
    state.view = name;
    render();
  }

  function roundInProgress() {
    return !!state.round && (state.round.phase === 'player' || state.round.phase === 'insurance');
  }

  function inTable() {
    return state.view === 'table' || state.view === 'roulette';
  }

  function isRouletteId(id) {
    return typeof id === 'string' && id.charAt(0) === 'r';
  }

  // Gelen masa durumunu doğru ekrana çiz
  // Jackpot: havuz tutarını güncelle, yeni bir kazanan varsa duyur
  function updateJackpot(j) {
    if (!j) return;
    document.querySelectorAll('.jp-pool').forEach((n) => (n.textContent = j.pool.toLocaleString('tr-TR')));
  }

  // Slot makinesinde jackpot kazanınca büyük bildirim
  function showJackpotWin(text) {
    const box = $('jp-win');
    box.textContent = text;
    box.classList.remove('hidden');
    setTimeout(() => box.classList.add('hidden'), 6000);
  }

  function paintTable() {
    if (!online.view) return;
    updateJackpot(online.view.jackpot);
    if (state.view === 'roulette') RouletteUI.update(online.view);
    else if (state.view === 'table') renderTable();
  }

  function isLocked() {
    // Masadayken önce "Masadan ayrıl" denmeli
    return inTable() || roundInProgress() || state.busy || state.pending;
  }

  function render() {
    VIEWS.forEach((v) => $('view-' + v).classList.toggle('hidden', v !== state.view));
    $('userbar').classList.toggle('hidden', !state.user);
    if (state.view === 'lobby') startLobbyPolling();
    else stopLobbyPolling();

    if (state.user) {
      $('hdr-name').textContent = state.user.name;
      $('hdr-admin').classList.toggle('hidden', !state.user.admin);
      $('admin-grant').classList.toggle('hidden', !(state.user.admin && state.grantOpen));
      document.body.classList.toggle('is-admin', !!state.user.admin);
      $('hdr-chips').textContent = displayChips();
      const locked = isLocked();
      $('btn-stats').disabled = locked;
      $('btn-board').disabled = locked;
      $('btn-theme').disabled = locked;
      $('btn-logout').disabled = locked;
    }
    if (state.view === 'home') renderHome();
    if (state.view === 'stats') renderStats();
    if (state.view === 'board' && !state.boardLoaded) loadBoard();
    if (state.view === 'theme') renderTheme();
    if (state.view === 'game') renderGame();
    if (inTable() && online.view) paintTable();
  }

  // Tur sürerken (ve kartlar dağıtılırken) bahis masada: elimizdeki jeton extraChips
  function displayChips() {
    if (inTable()) return state.user.chips; // online: bahis zaten düşülmüş halde gelir
    const r = state.round;
    return r && (r.phase === 'player' || state.busy) ? r.extraChips : state.user.chips;
  }

  // ---------- Ana sayfa ve istatistik ----------

  function renderHome() {
    const rf = $('btn-refill-home');
    rf.classList.toggle('hidden', !state.user.refillAvailable);
    rf.textContent = '🧾 Çek al: ' + (state.user.refillChips || 500) + ' jeton';
    $('home-title').textContent = 'Hoş geldin, ' + state.user.name + '! Oyun modu seç';
    const d = $('btn-daily');
    d.classList.toggle('hidden', !state.user.dailyAvailable);
    d.textContent = 'Günlük ' + state.user.dailyChips + ' jetonunu al';
  }

  function renderStats() {
    const s = state.user.stats;
    $('st-played').textContent = s.played;
    $('st-won').textContent = s.won;
    $('st-lost').textContent = s.lost;
    $('st-draw').textContent = s.draw;
    const rate = s.played ? (s.won / s.played) * 100 : 0;
    $('st-rate').textContent = rate.toFixed(1) + '%';
    $('st-bar').style.width = rate + '%';
  }

  // ---------- Liderlik tablosu ----------

  async function loadBoard() {
    state.boardLoaded = true;
    const list = $('board-list');
    list.textContent = '';
    list.appendChild(el('li', 'board-empty', 'Yükleniyor...'));
    try {
      const data = await BJApi.leaderboard();
      list.textContent = '';
      data.players.forEach((p) => {
        const li = el('li', 'board-row' + (p.you ? ' you' : ''));
        li.appendChild(el('span', 'board-rank', '#' + p.rank));
        li.appendChild(el('span', 'board-name', p.name + (p.you ? ' (sen)' : '')));
        li.appendChild(el('span', 'board-games', p.played + ' oyun'));
        li.appendChild(el('span', 'board-chips', '● ' + p.chips));
        list.appendChild(li);
      });
    } catch (e) {
      list.textContent = '';
      list.appendChild(el('li', 'board-empty', e.message));
    }
  }

  // ---------- Oyun masası ----------

  function animState(r) {
    if (!state.anim || state.anim.rid !== r.rid) {
      seen.clear();
      state.anim = { rid: r.rid, animated: false, holeUp: false };
    }
    return state.anim;
  }

  function renderGame() {
    const r = state.round;
    const u = state.user;
    const inRound = roundInProgress();
    const an = r ? animState(r) : null;

    // --- 1) Animasyon planı: hangi kart ne zaman gelecek? ---
    const delays = new Map(); // kart id -> gecikme (ms)
    let flipAt = null; // krupiyenin kapalı kartının açılma zamanı
    let holeMode = 'back'; // 'back' kapalı, 'flip' şimdi açılacak, 'face' açık
    let steps = 0;

    if (r) {
      const order = []; // kart id'leri ve 'FLIP'
      const add = (c) => {
        if (!seen.has(c.id) && !order.includes(c.id)) order.push(c.id);
      };
      // Yeni tur: oyuncu, krupiye, oyuncu, krupiye sırasıyla dağıtılır
      if (!an.animated) {
        add(r.hands[0].cards[0]);
        add(r.dealer[0]);
        add(r.hands[0].cards[1]);
        add(r.dealer[1]);
      }
      r.hands.forEach((h) => h.cards.forEach(add));

      if (r.dealerHidden) holeMode = 'back';
      else if (!an.holeUp && seen.has(r.dealer[1].id)) {
        holeMode = 'flip';
        order.push('FLIP');
      } else holeMode = 'face';

      r.dealer.forEach(add);

      order.forEach((id, i) => {
        if (id === 'FLIP') flipAt = i * STEP_MS;
        else delays.set(id, i * STEP_MS);
      });
      steps = order.length;
    }
    // Animasyon varsa bu çizimde toplamlar/sonuçlar henüz gizli kalsın
    if (steps > 0) state.busy = true;

    // --- 2) Krupiye ---
    const dealerBox = $('dealer-cards');
    dealerBox.replaceChildren();
    if (r) {
      r.dealer.forEach((c, i) => {
        if (i === 1 && holeMode === 'back') {
          dealerBox.appendChild(cardEl(c, true, delays.get(c.id)));
        } else if (i === 1 && holeMode === 'flip') {
          const back = cardEl(c, true);
          dealerBox.appendChild(back);
          setTimeout(() => {
            const face = cardEl(c, false);
            face.classList.add('flip');
            BJSound.play('flip');
            back.replaceWith(face);
          }, flipAt);
        } else {
          dealerBox.appendChild(cardEl(c, false, delays.get(c.id)));
        }
      });
      const shown = r.dealerHidden ? [r.dealer[0]] : r.dealer;
      $('dealer-total').textContent = state.busy ? '' : BJ.handValue(shown).total;
    } else {
      $('dealer-total').textContent = '';
    }

    // --- 3) Oyuncu elleri ---
    const handsBox = $('player-hands');
    handsBox.replaceChildren();
    if (r) {
      r.hands.forEach((h, i) => {
        const box = el('div', 'hand' + (inRound && i === r.active ? ' active' : ''));
        const row = el('div', 'cards');
        h.cards.forEach((c) => row.appendChild(cardEl(c, false, delays.get(c.id))));
        box.appendChild(row);

        const meta = el('div', 'hand-meta');
        if (!state.busy) meta.appendChild(el('span', 'total', BJ.handValue(h.cards).total));
        meta.appendChild(el('span', '', 'Bahis: ' + h.bet));
        if (h.result && !state.busy) {
          meta.appendChild(el('span', 'result ' + h.result, RESULT_TEXT[h.result]));
        }
        box.appendChild(meta);
        handsBox.appendChild(box);
      });
    }

    // Gösterilen kartları işaretle, bir sonraki çizimde animasyon oynamasın
    if (r) {
      r.hands.forEach((h) => h.cards.forEach((c) => seen.add(c.id)));
      r.dealer.forEach((c) => seen.add(c.id));
      an.animated = true;
      if (!r.dealerHidden) an.holeUp = true;
    }

    // Animasyon varsa bitene kadar etkileşimi kilitle
    if (steps > 0) {
      clearTimeout(state.busyTimer);
      state.busyTimer = setTimeout(() => {
        state.busy = false;
        render();
      }, (steps - 1) * STEP_MS + ANIM_MS + 150);
    }

    // --- 4) Mesaj ---
    const msg = $('message');
    msg.className = 'message';
    if (state.busy) {
      msg.textContent = ' ';
    } else if (!r) {
      msg.textContent = u.chips < MIN_BET ? 'Jetonun bitti, yenileyebilirsin.' : 'Bahsini seç ve Dağıt\'a bas.';
    } else if (inRound) {
      msg.textContent = r.phase === 'insurance' ? 'Krupiyenin kartı As. Sigorta yapmak ister misin?' : 'Sıra sende.';
    } else {
      const outcome = BJ.roundOutcome(r);
      msg.classList.add(outcome);
      if (state.anim && !state.anim.sounded) {
        state.anim.sounded = true;
        BJSound.play(r.hands.some((h) => h.result === 'blackjack') ? 'blackjack' : outcome === 'push' ? 'push' : outcome);
      }
      const net = r.net > 0 ? '+' + r.net : String(r.net);
      let head;
      if (r.hands.length === 1) head = RESULT_TEXT[r.hands[0].result];
      else head = outcome === 'win' ? 'Kazandın' : outcome === 'lose' ? 'Kaybettin' : 'Beraberlik';
      let extra = '';
      if (r.insurance && r.insurance.bet > 0) extra = r.insurance.payout > 0 ? ' · Sigorta kazandı' : ' · Sigorta kaybetti';
      msg.textContent = head + ' (' + net + ' jeton)' + extra;
    }

    // --- 5) Paneller ---
    $('bet-panel').classList.toggle('hidden', inRound);
    $('action-panel').classList.toggle('hidden', !inRound);

    if (!inRound) renderBetPanel();
    else renderActions();

    const locked = isLocked();
    $('hdr-chips').textContent = displayChips();
    $('btn-stats').disabled = locked;
    $('btn-board').disabled = locked;
    $('btn-theme').disabled = locked;
    $('btn-logout').disabled = locked;
  }

  function renderBetPanel() {
    const u = state.user;
    const frozen = state.busy || state.pending;
    $('bet-amount').textContent = state.bet;

    const row = $('chip-row');
    row.replaceChildren();
    CHIP_VALUES.forEach((v) => {
      const b = el('button', 'chip c' + v, String(v));
      b.type = 'button';
      b.disabled = frozen || v > u.chips - state.bet;
      b.addEventListener('click', () => {
        BJSound.play('chip');
        state.bet += v;
        renderGame();
      });
      row.appendChild(b);
    });

    $('btn-deal').disabled = frozen || state.bet < MIN_BET;
    $('btn-clear').disabled = frozen || state.bet === 0;
    $('btn-refill').classList.toggle('hidden', u.chips >= MIN_BET);
    $('btn-refill').disabled = frozen;
  }

  function renderActions() {
    const a = state.round.actions;
    const frozen = state.busy || state.pending;
    const ins = state.round.phase === 'insurance';
    document.querySelectorAll('[data-act]').forEach((b) => {
      const isInsBtn = b.dataset.act === 'insure' || b.dataset.act === 'decline';
      b.classList.toggle('hidden', isInsBtn !== ins);
      b.disabled = frozen || !a[b.dataset.act];
    });
    if (ins) $('btn-insure').textContent = 'Sigorta yap (' + state.round.insurance.cost + ')';
  }

  // ---------- Oyun akışı ----------

  // Sunucudan gelen yeni durumu uygula
  function applyState(res) {
    state.user = res.user;
    state.round = res.round || null;
    const r = state.round;
    if (r && r.phase === 'finished') {
      // Bir sonraki tur için aynı bahsi hazırla (jeton yetiyorsa)
      const chips = state.user.chips;
      state.bet = chips >= r.bet ? r.bet : chips >= MIN_BET ? Math.floor(chips / MIN_BET) * MIN_BET : 0;
    }
  }

  // Sayfa yenilendiğinde devam eden turu animasyonsuz göster
  function resumeRound(r) {
    seen.clear();
    r.hands.forEach((h) => h.cards.forEach((c) => seen.add(c.id)));
    r.dealer.forEach((c) => seen.add(c.id));
    state.anim = { rid: r.rid, animated: true, holeUp: !r.dealerHidden };
  }

  async function serverCall(fn) {
    if (state.busy || state.pending) return;
    state.pending = true;
    renderGame();
    try {
      applyState(await fn());
    } catch (e) {
      toast(e.message);
      if (e.status === 401) {
        state.user = null;
        state.round = null;
        state.pending = false;
        showView('login');
        return;
      }
    }
    state.pending = false;
    renderGame();
  }

  function startRound() {
    if (state.bet < MIN_BET || state.bet > state.user.chips) return;
    serverCall(() => Api.deal(state.bet));
  }

  function act(kind) {
    const r = state.round;
    if (!r || !r.actions[kind]) return;
    serverCall(() => Api.act(kind));
  }

  // ---------- Online lobi ve masa ----------

  const online = {
    es: null, // canlı bağlantı
    view: null, // sunucudan gelen son masa durumu
    seen: new Set(), // ekranda görünmüş kart id'leri
    face: new Set(), // yüzü açık görünmüş kart id'leri
    first: true, // ilk çizimde animasyon oynatma
    bet: 0,
    deadlineAt: 0,
    delay: 0,
    pending: false,
    lobbyTimer: null,
    tick: null,
  };

  const PHASE_TEXT = { betting: 'Bahis', dealing: 'Dağıtım', playing: 'Oyunda', dealer: 'Krupiye', results: 'Sonuç', insurance: 'Sigorta', spinning: 'Çark dönüyor' };

  function startLobbyPolling() {
    if (online.lobbyTimer) return;
    refreshLobby();
    online.lobbyTimer = setInterval(refreshLobby, 2000);
  }

  function stopLobbyPolling() {
    clearInterval(online.lobbyTimer);
    online.lobbyTimer = null;
  }

  async function refreshLobby() {
    try {
      const res = await Api.tables();
      state.tableId = res.tableId;
      if (state.view === 'lobby') {
        renderLobby(res.tables);
        updateJackpot({ pool: res.jackpot, win: null });
      }
    } catch (e) {
      if (e.status === 401) {
        state.user = null;
        showView('login');
      }
    }
  }

  function renderLobby(tables) {
    const box = $('lobby-list');
    box.replaceChildren();
    tables.forEach((t) => {
      const card = el('div', 'lobby-card');
      card.appendChild(el('div', 'lobby-name', t.name));
      card.appendChild(el('div', 'muted tiny', t.players + '/' + t.max + ' oyuncu · ' + (PHASE_TEXT[t.phase] || '')));
      const full = t.players >= t.max && state.tableId !== t.id && !state.user.admin;
      const b = el('button', 'btn small primary', full ? 'Dolu' : state.tableId === t.id ? 'Geri dön' : t.players >= t.max ? 'Zorla katıl' : 'Katıl');
      b.type = 'button';
      b.disabled = full;
      b.addEventListener('click', () => joinTable(t.id));
      card.appendChild(b);
      box.appendChild(card);
    });
  }

  async function joinTable(id) {
    try {
      const res = await Api.joinTable(id);
      state.tableId = res.tableId;
      openTable();
    } catch (e) {
      toast(e.message);
      refreshLobby();
    }
  }

  function closeStream() {
    if (online.es) online.es.close();
    online.es = null;
    clearInterval(online.tick);
    online.tick = null;
  }

  function openTable() {
    closeStream();
    online.view = null;
    online.seen.clear();
    online.turnKey = null;
    online.soundRound = null;
    online.face.clear();
    online.first = true;
    online.bet = 0;
    const roulette = isRouletteId(state.tableId);
    if (roulette) {
      RouletteUI.reset();
      $('r-chat-slot').appendChild($('chat'));
    } else {
      $('view-table').appendChild($('chat'));
    }
    showView(roulette ? 'roulette' : 'table');
    if (!roulette) $('t-message').textContent = 'Bağlanıyor…';
    else $('r-message').textContent = 'Bağlanıyor…';

    const es = new EventSource('/api/online/stream');
    online.es = es;
    es.addEventListener('state', (e) => {
      let data;
      try {
        data = JSON.parse(e.data);
      } catch (err) {
        return;
      }
      state.user = data.user;
      online.view = data.table;
      online.deadlineAt = data.table.deadlineIn == null ? 0 : Date.now() + data.table.deadlineIn;
      if (!data.table.you) return leaveToLobby('Masadan çıkarıldın.');
      paintTable();
    });
    es.addEventListener('kicked', () => leaveToLobby('Admin seni masadan attı. 2 dakika sonra tekrar girebilirsin.'));
    es.addEventListener('chatlog', (e) => {
      try {
        const log = $('chat-log');
        log.replaceChildren();
        JSON.parse(e.data).forEach((m) => addChatMessage(m, true));
      } catch (err) {
        /* bozuk veri yoksay */
      }
    });
    es.addEventListener('chat', (e) => {
      try {
        addChatMessage(JSON.parse(e.data));
      } catch (err) {
        /* bozuk veri yoksay */
      }
    });
    es.onerror = () => {
      // Bağlantı tamamen kapandıysa (ör. masada değiliz) lobiye dön; geçici kopmalarda tarayıcı kendi yeniden bağlanır
      if (es.readyState === EventSource.CLOSED) leaveToLobby('Masayla bağlantı koptu.');
    };
    online.tick = setInterval(() => {
      if (state.view === 'roulette') RouletteUI.tick(online.deadlineAt);
      else updateTableMessage();
    }, 250);
  }

  // Sohbet mesajı: her zaman textContent ile eklenir (HTML olarak yorumlanmaz)
  function bumpUnread() {
    ['chat-unread', 'r-chat-unread'].forEach((id) => {
      const c = $(id);
      c.textContent = String((Number(c.textContent) || 0) + 1);
      c.classList.remove('hidden');
    });
  }

  function setChatOpen(open) {
    $('chat').classList.toggle('open', open);
    if (open) {
      ['chat-unread', 'r-chat-unread'].forEach((id) => {
        $(id).textContent = '0';
        $(id).classList.add('hidden');
      });
      const log = $('chat-log');
      log.scrollTop = log.scrollHeight;
    }
  }

  function addChatMessage(m, silent) {
    const log = $('chat-log');
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    const row = el('div', 'chat-msg' + (m.system ? ' system' : ''));
    if (!m.system) row.appendChild(el('strong', null, m.name + ': '));
    row.appendChild(document.createTextNode(m.text));
    log.appendChild(row);
    if (!silent && !$('chat').classList.contains('open')) bumpUnread();
    if (!silent && state.user && m.name !== state.user.name) BJSound.play('chat');
    while (log.children.length > 50) log.removeChild(log.firstChild);
    if (atBottom) log.scrollTop = log.scrollHeight;
  }

  // Admin: oyuncuyu masadan at
  function kickButton(name) {
    const b = el('button', 'btn small kick', 'At');
    b.type = 'button';
    b.title = name + ' adlı oyuncuyu masadan at';
    b.addEventListener('click', async () => {
      if (!window.confirm(name + ' masadan atılsın mı? 2 dakika geri giremez.')) return;
      try {
        await Api.adminKick(name);
        toast(name + ' masadan atıldı.');
      } catch (e) {
        toast(e.message);
      }
    });
    return b;
  }

  // Admin: oyuncuyu sohbette 2 dk sustur
  function muteButton(name) {
    const b = el('button', 'btn small kick mute', 'Sustur');
    b.type = 'button';
    b.title = name + ' adlı oyuncuyu 2 dakika sohbette sustur';
    b.addEventListener('click', async () => {
      try {
        await Api.adminMute(name);
        toast(name + ' 2 dakika susturuldu.');
      } catch (e) {
        toast(e.message);
      }
    });
    return b;
  }

  function leaveToLobby(message) {
    setChatOpen(false);
    $('chat-log').replaceChildren();
    closeStream();
    online.view = null;
    state.tableId = null;
    RouletteUI.reset();
    if (message) toast(message);
    if (state.user) showView('lobby');
  }

  async function leaveTable() {
    try {
      await Api.leaveTable();
    } catch (e) {
      toast(e.message);
    }
    leaveToLobby();
  }

  // Kart elemanı: ilk kez görünen karta "dağıtma", yüzü yeni açılan karta "çevirme" animasyonu
  function tableCardEl(c) {
    const node = cardEl(c, !!c.hidden);
    if (!online.first) {
      if (!online.seen.has(c.id)) {
        node.classList.add('dealing');
        node.style.animationDelay = online.delay * 260 + 'ms';
        BJSound.play('card', online.delay * 260);
        online.delay++;
      } else if (!c.hidden && !online.face.has(c.id)) {
        node.classList.add('flip');
        BJSound.play('flip');
      }
    }
    online.seen.add(c.id);
    if (!c.hidden) online.face.add(c.id);
    return node;
  }

  function renderTable() {
    const v = online.view;
    if (!v || !v.you) return;
    online.delay = 0;
    const me = v.seats[v.you.seat];
    if (!v.you.canBet) online.bet = 0;

    $('t-name').textContent = v.name;
    $('hdr-chips').textContent = state.user.chips;

    // Koltuklar (oyuncu kartları önce, krupiye sonra: animasyon sırası böyle daha doğal)
    const seatsBox = $('t-seats');
    seatsBox.replaceChildren();
    v.seats.forEach((s, i) => {
      const turn = v.phase === 'playing' && v.turnSeat === i;
      const box = el('div', 'seat' + (s ? '' : ' empty') + (s && s.you ? ' you' : '') + (turn ? ' turn' : ''));
      if (!s) {
        box.appendChild(el('div', 'seat-name muted', 'Boş koltuk'));
      } else {
        const nameEl = el('div', 'seat-name', s.name + (s.you ? ' (sen)' : '') + (s.connected ? '' : ' ⚠'));
        if (s.admin) nameEl.appendChild(el('span', 'admin-tag', 'ADMIN'));
        box.appendChild(nameEl);
        if (state.user.admin && !s.you && !s.admin) { box.appendChild(muteButton(s.name)); box.appendChild(kickButton(s.name)); }
        if (s.hands.length) {
          const col = el('div', 'hands-col');
          s.hands.forEach((h, hi) => {
            const hb = el('div', 'hand' + (turn && hi === s.active ? ' active' : ''));
            const row = el('div', 'cards small');
            h.cards.forEach((c) => row.appendChild(tableCardEl(c)));
            hb.appendChild(row);
            const meta = el('div', 'hand-meta');
            meta.appendChild(el('span', 'total', BJ.handValue(h.cards).total));
            meta.appendChild(el('span', '', h.bet));
            if (h.result) meta.appendChild(el('span', 'result ' + h.result, RESULT_TEXT[h.result]));
            hb.appendChild(meta);
            col.appendChild(hb);
          });
          box.appendChild(col);
        } else {
          const txt = s.bet > 0 ? 'Bahis: ' + s.bet : v.phase === 'betting' ? 'Bahis bekleniyor' : 'İzliyor';
          box.appendChild(el('div', 'muted tiny', txt));
        }
      }
      seatsBox.appendChild(box);
    });

    const dealerBox = $('t-dealer-cards');
    dealerBox.replaceChildren();
    v.dealer.forEach((c) => dealerBox.appendChild(tableCardEl(c)));
    const visible = v.dealer.filter((c) => !c.hidden);
    $('t-dealer-total').textContent = visible.length ? BJ.handValue(visible).total : '';

    online.first = false;

    // Bahis paneli
    $('t-bet-panel').classList.toggle('hidden', !v.you.canBet);
    if (v.you.canBet) {
      $('t-bet-amount').textContent = online.bet;
      const row = $('t-chip-row');
      row.replaceChildren();
      CHIP_VALUES.forEach((val) => {
        const b = el('button', 'chip c' + val, String(val));
        b.type = 'button';
        b.disabled = online.pending || val > state.user.chips - online.bet;
        b.addEventListener('click', () => {
          BJSound.play('chip');
          online.bet += val;
          renderTable();
        });
        row.appendChild(b);
      });
      $('t-btn-bet').disabled = online.pending || online.bet < MIN_BET;
      $('t-btn-clear').disabled = online.pending || online.bet === 0;
    }

    // Sigorta paneli
    const canInsure = v.phase === 'insurance' && v.you.canInsure;
    $('t-insurance-panel').classList.toggle('hidden', !canInsure);
    if (canInsure) {
      $('t-btn-insure').textContent = 'Sigorta yap (' + v.you.insuranceCost + ')';
      $('t-btn-insure').disabled = online.pending;
      $('t-btn-decline').disabled = online.pending;
    }

    // Hamle paneli
    const myTurn = v.phase === 'playing' && v.turnSeat === v.you.seat;
    $('t-action-panel').classList.toggle('hidden', !myTurn);
    document.querySelectorAll('[data-tact]').forEach((b) => {
      b.disabled = online.pending || !v.you.actions[b.dataset.tact];
    });

    updateTableMessage();
  }

  function updateTableMessage() {
    const v = online.view;
    if (!v || !v.you || state.view !== 'table') return;
    const me = v.seats[v.you.seat];
    const msg = $('t-message');
    msg.className = 'message';
    const secs = online.deadlineAt ? Math.max(0, Math.ceil((online.deadlineAt - Date.now()) / 1000)) : null;
    const t = secs == null ? '' : ' (' + secs + ' sn)';

    if (v.phase === 'betting') {
      if (v.you.canBet) msg.textContent = 'Bahsini seç' + t;
      else if (me.bet > 0) msg.textContent = 'Bahis yapıldı, diğerleri bekleniyor' + t;
      else msg.textContent = 'Jetonun yetersiz, bu turu izliyorsun.';
    } else if (v.phase === 'dealing') {
      msg.textContent = 'Kartlar dağıtılıyor…';
    } else if (v.phase === 'playing') {
      const cur = v.seats[v.turnSeat];
      if (cur && cur.you) {
        msg.textContent = 'Sıra sende' + t;
        const key = v.round + ':' + v.turnSeat;
        if (online.turnKey !== key) {
          online.turnKey = key;
          BJSound.play('turn');
        }
      }
      else msg.textContent = cur ? 'Sıra: ' + cur.name + t : '';
    } else if (v.phase === 'insurance') {
      if (v.you.canInsure) msg.textContent = 'Krupiyenin kartı As. Sigorta yapmak ister misin?' + t;
      else msg.textContent = 'Sigorta kararları bekleniyor…' + t;
    } else if (v.phase === 'dealer') {
      msg.textContent = 'Krupiye oynuyor…';
    } else if (v.phase === 'results') {
      if (me.net == null) {
        msg.textContent = 'Tur bitti.';
      } else {
        const cls = me.net > 0 ? 'win' : me.net < 0 ? 'lose' : 'push';
        msg.classList.add(cls);
        if (online.soundRound !== v.round) {
          online.soundRound = v.round;
          const bj = me.hands.some((h) => h.result === 'blackjack');
          BJSound.play(bj ? 'blackjack' : cls);
        }
        const word = me.net > 0 ? 'Kazandın' : me.net < 0 ? 'Kaybettin' : 'Beraberlik';
        let extra = '';
        if (me.insurance && me.insurance.bet > 0) {
          const dealerBJ = v.dealer.length === 2 && BJ.isBlackjack(v.dealer);
          extra = dealerBJ ? ' · Sigorta kazandı' : ' · Sigorta kaybetti';
        }
        if (me.bonus > 0) extra += ' · Tek kazanan sensin, kaybedenlerin bahisleri sana geçti (+' + me.bonus + ')';
        else if (me.net < 0 && v.seats.some((x) => x && x.bonus > 0)) extra += ' · Tek kazanan masadaki bahisleri aldı';
        msg.textContent = word + ' (' + (me.net > 0 ? '+' : '') + me.net + ' jeton)' + extra;
      }
    }
  }

  async function tableCall(fn) {
    if (online.pending) return;
    online.pending = true;
    renderTable();
    try {
      await fn();
    } catch (e) {
      toast(e.message);
    }
    online.pending = false;
    if (state.view === 'table') renderTable();
  }

  // ---------- Giriş / kayıt ----------

  function enterAfterAuth() {
    applyTheme(getTheme());
    if (state.tableId) {
      openTable(); // sayfa yenilendiyse masaya geri dön
    } else if (roundInProgress()) {
      resumeRound(state.round);
      showView('game');
    } else {
      showView('home');
    }
  }

  async function authSubmit(kind) {
    const name = $('login-name').value.trim();
    const pass = $('login-pass').value;
    $('login-error').textContent = '';
    $('btn-login').disabled = true;
    $('btn-register').disabled = true;
    try {
      const res = await (kind === 'register' ? Api.register(name, pass) : Api.login(name, pass));
      state.user = res.user;
      state.round = res.round || null;
      state.tableId = res.tableId || null;
      $('login-pass').value = '';
      enterAfterAuth();
    } catch (e) {
      $('login-error').textContent = e.message;
    } finally {
      $('btn-login').disabled = false;
      $('btn-register').disabled = false;
    }
  }

  // ---------- Olaylar ----------

  async function setup() {
    $('login-form').addEventListener('submit', (e) => {
      e.preventDefault();
      authSubmit('login');
    });
    $('btn-register').addEventListener('click', () => {
      if ($('login-form').reportValidity()) authSubmit('register');
    });

    $('btn-brand').addEventListener('click', () => {
      if (!state.user || isLocked()) return;
      showView('home');
    });
    $('btn-stats').addEventListener('click', () => {
      if (!isLocked()) showView('stats');
    });
    $('btn-theme').addEventListener('click', () => {
      if (!isLocked()) showView('theme');
    });
    $('btn-board').addEventListener('click', () => {
      if (isLocked()) return;
      state.boardLoaded = false;
      showView('board');
    });
    $('board-back').addEventListener('click', () => {
      state.boardLoaded = false;
      showView('home');
    });
    $('stats-back').addEventListener('click', () => showView('home'));
    $('theme-back').addEventListener('click', () => showView('home'));
    $('theme-reset').addEventListener('click', () => setTheme(themeFromPreset('noir')));
    ['th-felt', 'th-accent', 'th-back'].forEach((id) => $(id).addEventListener('input', onColorInput));

    $('btn-logout').addEventListener('click', async () => {
      if (isLocked()) return;
      closeStream();
      online.view = null;
      state.tableId = null;
      try {
        await Api.logout();
      } catch (e) {
        /* çıkış yapılamasa da arayüzü sıfırla */
      }
      state.user = null;
      state.round = null;
      state.bet = 0;
      applyTheme(themeFromPreset('noir'));
      $('login-name').value = '';
      $('login-pass').value = '';
      showView('login');
    });

    $('transfer-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        const r = await Api.transfer($('tr-name').value, Number($('tr-amount').value));
        state.user = r.user;
        $('hdr-chips').textContent = r.user.chips;
        toast(r.to + ' oyuncusuna gönderildi.');
        $('tr-amount').value = '';
      } catch (e) {
        toast(e.message);
      }
    });
    $('admin-grant').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        const r = await Api.adminGrant($('grant-name').value, Number($('grant-amount').value));
        state.user = r.user;
        $('hdr-chips').textContent = r.user.chips;
        toast(r.name + ' hesabına eklendi. Yeni bakiye: ' + r.chips.toLocaleString('tr-TR'));
        $('grant-amount').value = '';
      } catch (e) {
        toast(e.message);
      }
    });
    $('mode-online').addEventListener('click', () => showView('lobby'));
    $('mode-roulette').addEventListener('click', () => joinTable('r1'));
    $('mode-slots').addEventListener('click', () => {
      showView('jackpot');
      SlotsUI.openLobby();
    });
    $('slot-back').addEventListener('click', () => {
      SlotsUI.stopAuto();
      showView('jackpot');
      SlotsUI.openLobby();
    });
    $('jplobby-back').addEventListener('click', () => showView('home'));
    SlotsUI.init({
      Api,
      toast,
      sound: (n) => BJSound.play(n),
      getUser: () => state.user,
      onUser: (u) => {
        state.user = u;
        $('hdr-chips').textContent = u.chips;
      },
      jackpotWin: showJackpotWin,
      showMachine: () => showView('slots'),
    });
    $('r-leave').addEventListener('click', leaveTable);
    $('r-chat-toggle').addEventListener('click', () => setChatOpen(!$('chat').classList.contains('open')));
    RouletteUI.init({
      Api,
      toast,
      getUser: () => state.user,
      sound: (n) => BJSound.play(n),
      kickButton,
      muteButton,
      isAdmin: () => !!(state.user && state.user.admin),
      deadlineAt: () => online.deadlineAt,
    });
    $('btn-refill-home').addEventListener('click', async () => {
      if (state.busy || state.pending || !state.user.refillAvailable) return;
      state.pending = true;
      try {
        const res = await Api.refill();
        state.user = res.user || state.user;
        toast('+' + (state.user.refillChips || 500) + ' jeton çek olarak hesabına eklendi!');
      } catch (e) {
        toast(e.message);
      }
      state.pending = false;
      render();
    });
    $('lobby-back').addEventListener('click', () => showView('home'));
    $('t-leave').addEventListener('click', leaveTable);
    $('t-btn-clear').addEventListener('click', () => {
      online.bet = 0;
      renderTable();
    });
    $('t-btn-insure').addEventListener('click', () => tableCall(() => Api.tableInsure(true)));
    $('t-btn-decline').addEventListener('click', () => tableCall(() => Api.tableInsure(false)));
    $('t-btn-bet').addEventListener('click', () => {
      const amount = online.bet;
      tableCall(async () => {
        await Api.tableBet(amount);
        online.bet = 0;
      });
    });
    document.querySelectorAll('[data-tact]').forEach((b) => {
      b.addEventListener('click', () => tableCall(() => Api.tableAct(b.dataset.tact)));
    });

    $('mode-bot').addEventListener('click', () => {
      state.round = null;
      state.bet = 0;
      showView('game');
    });

    $('btn-clear').addEventListener('click', () => {
      state.bet = 0;
      renderGame();
    });
    $('btn-deal').addEventListener('click', startRound);
    const soundBtn = $('btn-sound');
    const paintSound = () => (soundBtn.textContent = BJSound.isMuted() ? 'Ses kapalı' : 'Ses açık');
    paintSound();
    soundBtn.addEventListener('click', () => {
      BJSound.setMuted(!BJSound.isMuted());
      paintSound();
      BJSound.play('chip');
      // Admin: jeton ekleme kutusu gizli, ses düğmesine basınca açılır/kapanır
      if (state.user && state.user.admin) {
        state.grantOpen = !state.grantOpen;
        $('admin-grant').classList.toggle('hidden', !state.grantOpen);
      } else state.grantOpen = false;
    });
    $('chat-toggle').addEventListener('click', () => setChatOpen(!$('chat').classList.contains('open')));
    $('chat-close').addEventListener('click', () => setChatOpen(false));
    $('chat-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const input = $('chat-input');
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      try {
        await Api.tableChat(text);
      } catch (e) {
        toast(e.message);
      }
    });
    $('btn-daily').addEventListener('click', async () => {
      if (state.busy || state.pending) return;
      state.pending = true;
      try {
        const bonus = state.user.dailyChips;
        applyState(await Api.daily());
        toast('+' + bonus + ' jeton hesabına eklendi!');
      } catch (e) {
        toast(e.message);
      }
      state.pending = false;
      render();
    });
    $('btn-refill').addEventListener('click', () => {
      if (state.user.chips >= MIN_BET) return;
      state.round = null;
      state.bet = 0;
      serverCall(() => Api.refill());
    });

    document.querySelectorAll('[data-act]').forEach((b) => {
      b.addEventListener('click', () => act(b.dataset.act));
    });

    // Daha önce giriş yapılmışsa (çerez varsa) direkt devam et
    try {
      const res = await Api.me();
      if (res) {
        state.user = res.user;
        state.round = res.round || null;
        state.tableId = res.tableId || null;
        enterAfterAuth();
      } else {
        showView('login');
      }
    } catch (e) {
      showView('login');
      $('login-error').textContent = e.message;
    }
  }

  setup();
})();
