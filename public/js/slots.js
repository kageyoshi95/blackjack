/*
 * Slot makinesi arayüzü. Sonucu sunucu belirler (POST /api/slots/spin);
 * burada sadece makaraların dönme animasyonu, bahis seçimi ve ödeme tablosu var.
 *   SlotsUI.init({ Api, toast, sound, onUser })
 *   SlotsUI.open()   ekran açılınca (bilgi + havuz yüklenir)
 */
(function () {
  'use strict';

  const SVGNS = 'http://www.w3.org/2000/svg';

  // Çizgi tarzı semboller (64x64)
  const SYMBOLS = {
    cherry:
      '<path d="M20 38 C24 22 34 14 46 10 M43 40 C43 28 44 18 46 10" fill="none" stroke="#9bd47a" stroke-width="2.4" stroke-linecap="round"/>' +
      '<path d="M46 10 C54 8 58 12 60 17 C54 19 49 17 46 10z" fill="#9bd47a33" stroke="#9bd47a" stroke-width="2"/>' +
      '<circle cx="19" cy="47" r="10" fill="#e5483d33" stroke="#e5483d" stroke-width="2.4"/><circle cx="43" cy="49" r="10" fill="#e5483d33" stroke="#e5483d" stroke-width="2.4"/>' +
      '<path d="M14 44 C15 42 17 41 19 41 M38 46 C39 44 41 43 43 43" fill="none" stroke="#e5483d" stroke-width="2" stroke-linecap="round"/>',
    lemon:
      '<g transform="rotate(-18 32 34)"><path d="M6 34 C6 34 10 32 12 30 C16 20 26 14 34 14 C46 14 54 22 54 34 C54 46 46 54 34 54 C26 54 16 48 12 38 C10 36 6 34 6 34z" fill="#f2c14e33" stroke="#f2c14e" stroke-width="2.4" stroke-linejoin="round"/></g>' +
      '<path d="M26 26 C30 22 36 22 40 25" fill="none" stroke="#f2c14e" stroke-width="2" stroke-linecap="round"/>',
    orange:
      '<circle cx="32" cy="37" r="20" fill="#f0883c33" stroke="#f0883c" stroke-width="2.4"/>' +
      '<path d="M32 17 C32 12 34 9 38 8 M32 17 C38 12 46 14 48 18 C42 21 36 20 32 17z" fill="#9bd47a33" stroke="#9bd47a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<path d="M20 36 C20 30 24 25 29 23" fill="none" stroke="#f0883c" stroke-width="2" stroke-linecap="round"/>',
    grape:
      '<path d="M32 17 C32 12 36 9 42 8" fill="none" stroke="#9bd47a" stroke-width="2.4" stroke-linecap="round"/>' +
      '<g fill="#a66cff33" stroke="#a66cff" stroke-width="2.2"><circle cx="21" cy="26" r="7.5"/><circle cx="32" cy="24" r="7.5"/><circle cx="43" cy="26" r="7.5"/><circle cx="26" cy="38" r="7.5"/><circle cx="38" cy="38" r="7.5"/><circle cx="32" cy="50" r="7.5"/></g>',
    bell:
      '<path d="M32 9 C23 9 19 17 19 28 C19 38 14 42 11 48 H53 C50 42 45 38 45 28 C45 17 41 9 32 9z" fill="#f2c14e33" stroke="#f2c14e" stroke-width="2.4" stroke-linejoin="round"/>' +
      '<circle cx="32" cy="54" r="4.5" fill="#f2c14e33" stroke="#f2c14e" stroke-width="2.2"/><path d="M32 9 V5" stroke="#f2c14e" stroke-width="2.4" stroke-linecap="round"/>',
    bar:
      '<rect x="6" y="20" width="52" height="24" rx="4" fill="#ffffff14" stroke="#f2f2f0" stroke-width="2.4"/>' +
      '<text x="32" y="38" text-anchor="middle" font-family="Inter, system-ui, sans-serif" font-size="15" font-weight="800" letter-spacing="1.5" fill="#f2f2f0">BAR</text>',
    seven:
      '<text x="32" y="52" text-anchor="middle" font-family="\'Playfair Display\', Georgia, serif" font-size="58" font-weight="700" fill="#e5483d33" stroke="#e5483d" stroke-width="2">7</text>',
  };
  const ORDER = Object.keys(SYMBOLS);

  function symbolSvg(name, size) {
    const s = document.createElementNS(SVGNS, 'svg');
    s.setAttribute('viewBox', '0 0 64 64');
    s.setAttribute('width', size);
    s.setAttribute('height', size);
    s.setAttribute('aria-hidden', 'true');
    s.innerHTML = SYMBOLS[name];
    return s;
  }

  const $ = (id) => document.getElementById(id);
  const S = { ctx: null, bet: 10, spinning: false, info: null, current: ['seven', 'bell', 'cherry'], user: null };

  function cell(name) {
    const d = document.createElement('div');
    d.className = 'slot-cell';
    d.appendChild(symbolSvg(name, 72));
    return d;
  }

  function resetStrip(i, name) {
    const strip = $('slot-strip-' + i);
    strip.style.transition = 'none';
    strip.style.transform = 'translateY(0)';
    strip.replaceChildren(cell(name));
  }

  function renderBets() {
    const row = $('slot-bets');
    row.replaceChildren();
    const chips = S.ctx.getUser().chips;
    ((S.info && S.info.bets) || [10, 25, 50, 100]).forEach((v) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip c' + v + (v === S.bet ? ' selected' : '');
      b.textContent = String(v);
      b.disabled = S.spinning || v > chips;
      b.addEventListener('click', () => {
        S.bet = v;
        S.ctx.sound && S.ctx.sound('chip');
        renderBets();
      });
      row.appendChild(b);
    });
    const jb = (S.info && S.info.jackpotBet) || 100;
    $('slot-hint').textContent = S.bet === jb ? 'Jackpot için doğru bahis. 7-7-7 gelirse havuzun hepsi senin!' : 'Jackpot için ' + jb + ' jetonla oyna.';
    $('slot-spin').disabled = S.spinning || S.ctx.getUser().chips < S.bet;
    $('slot-lever').disabled = $('slot-spin').disabled;
    // Seçili bahis jetonu artık yetmiyorsa küçüğüne geç
    if (!S.spinning && S.ctx.getUser().chips < S.bet) {
      const ok = ((S.info && S.info.bets) || []).filter((v) => v <= S.ctx.getUser().chips);
      if (ok.length) {
        S.bet = ok[ok.length - 1];
        renderBets();
      }
    }
  }

  function renderPaytable() {
    const box = $('slot-paytable');
    box.replaceChildren();
    if (!S.info) return;
    S.info.rows.forEach((r) => {
      const li = document.createElement('li');
      const syms = document.createElement('span');
      syms.className = 'pt-syms';
      r.symbols.forEach((n) => {
        if (n) syms.appendChild(symbolSvg(n, 26));
        else {
          const any = document.createElement('span');
          any.className = 'pt-any';
          any.textContent = '·';
          syms.appendChild(any);
        }
      });
      li.appendChild(syms);
      const t = document.createElement('span');
      t.textContent = r.text;
      li.appendChild(t);
      box.appendChild(li);
    });
  }

  function setMessage(text, cls) {
    const m = $('slot-message');
    m.textContent = text;
    m.className = 'message' + (cls ? ' ' + cls : '');
  }

  // Bir makarayı sonuca kadar döndür; bitince çözülen söz döner
  function animateReel(i, finalName, ms) {
    return new Promise((resolve) => {
      const strip = $('slot-strip-' + i);
      const cur = S.current[i];
      const names = [cur];
      const count = 14 + i * 6;
      for (let k = 0; k < count; k++) names.push(ORDER[Math.floor(Math.random() * ORDER.length)]);
      names.push(finalName);
      strip.replaceChildren(...names.map(cell));
      strip.style.transition = 'none';
      strip.style.transform = 'translateY(0)';
      void strip.getBoundingClientRect();
      strip.style.transition = 'transform ' + ms + 'ms cubic-bezier(0.2, 0.7, 0.15, 1)';
      strip.style.transform = 'translateY(' + -(names.length - 1) * strip.parentElement.clientHeight + 'px)';
      let done = false;
      const end = () => {
        if (done) return;
        done = true;
        resetStrip(i, finalName);
        resolve();
      };
      strip.addEventListener('transitionend', end, { once: true });
      setTimeout(end, ms + 250);
    });
  }

  async function spin() {
    if (S.spinning) return;
    const ctx = S.ctx;
    if (ctx.getUser().chips < S.bet) return;
    S.spinning = true;
    renderBets();
    setMessage('Makaralar dönüyor…');
    $('slot-lever').classList.add('pulled');
    setTimeout(() => $('slot-lever').classList.remove('pulled'), 700);
    ctx.sound && ctx.sound('chip');
    let res;
    try {
      res = await ctx.Api.slotSpin(S.bet);
    } catch (e) {
      S.spinning = false;
      ctx.toast(e.message);
      setMessage('');
      renderBets();
      return;
    }
    await Promise.all(res.reels.map((n, i) => animateReel(i, n, 1500 + i * 650)));
    S.current = res.reels.slice();
    S.spinning = false;
    S.user = res.user;
    ctx.onUser(res.user);
    $('slot-pool').textContent = res.pool.toLocaleString('tr-TR');
    document.querySelectorAll('.jp-pool').forEach((n) => (n.textContent = res.pool.toLocaleString('tr-TR')));
    if (res.jackpot) {
      setMessage('JACKPOT! +' + res.payout.toLocaleString('tr-TR') + ' jeton', 'win');
      ctx.jackpotWin('JACKPOT! ' + res.payout.toLocaleString('tr-TR') + ' jeton kazandın');
      ctx.sound && ctx.sound('blackjack');
    } else if (res.net > 0) {
      setMessage('Kazandın +' + res.net.toLocaleString('tr-TR') + ' jeton', 'win');
      ctx.sound && ctx.sound('win');
    } else if (res.net === 0 && res.payout > 0) {
      setMessage('Bahsin iade edildi', 'push');
      ctx.sound && ctx.sound('push');
    } else {
      setMessage('Olmadı, tekrar dene', 'lose');
      ctx.sound && ctx.sound('lose');
    }
    renderBets();
  }

  async function open() {
    S.current.forEach((n, i) => resetStrip(i, n));
    setMessage('Bahsini seç, kolu çek.');
    try {
      S.info = await S.ctx.Api.slotsInfo();
      $('slot-pool').textContent = S.info.pool.toLocaleString('tr-TR');
      document.querySelectorAll('.jp-pool').forEach((n) => (n.textContent = S.info.pool.toLocaleString('tr-TR')));
      renderPaytable();
    } catch (e) {
      S.ctx.toast(e.message);
    }
    renderBets();
  }

  function init(ctx) {
    S.ctx = ctx;
    $('slot-spin').addEventListener('click', spin);
    $('slot-lever').addEventListener('click', spin);
  }

  window.SlotsUI = { init, open, refresh: renderBets, SYMBOLS: ORDER, symbolSvg };
})();
