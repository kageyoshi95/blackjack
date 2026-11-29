/*
 * Online masalar: 5 koltuklu ortak masa, herkes aynı krupiyeye karşı oynar.
 *
 * Tur akışı (hepsi sunucuda, zamanlayıcılarla):
 *   betting  -> oyuncular bahis yapar (herkes bahis yapınca ya da süre dolunca biter)
 *   dealing  -> kartlar dağıtılır
 *   playing  -> koltuk sırasıyla oyuncular hamle yapar (süre dolarsa otomatik "stand")
 *   dealer   -> krupiye kapalı kartı açar, 17'ye kadar çeker
 *   results  -> ödemeler yapılır, kısa süre sonra yeni bahis turu
 *
 * Jetonlar: bahis yapıldığı anda veritabanından düşülür, tur sonunda kazanç eklenir.
 * Böylece aynı jeton iki yerde (bot modu / başka masa) harcanamaz.
 * Tarayıcıya sadece o anda görmesi gereken bilgi gider (krupiyenin kapalı kartı gizli).
 */
'use strict';

const BJ = require('../public/js/engine.js');
const { GameError } = require('./botgame');

const MAX_SEATS = 5;
const MIN_BET = 10;
const MAX_BET = 1000000;
const MAX_HANDS = 4;

const DEFAULT_TIMING = {
  betMs: 15000, // bahis süresi
  turnMs: 20000, // hamle süresi
  dealMs: 2200, // dağıtım animasyonu için bekleme
  dealerStepMs: 800, // krupiyenin her kartı arasında
  resultMs: 6000, // sonuç ekranı süresi
  startDelayMs: 600, // herkes bahis yapınca başlamadan önce kısa bekleme
  graceMs: 15000, // bağlantısı kopan oyuncunun koltuğu ne kadar saklanır
};

const total = (h) => BJ.handValue(h.cards).total;
const isBust = (h) => total(h) > 21;
const isNatural = (h) => !h.fromSplit && BJ.isBlackjack(h.cards);

function newHand(bet) {
  return { cards: [], bet, doubled: false, fromSplit: false, done: false, result: null, payout: 0 };
}

class Table {
  constructor(id, name, deps) {
    this.id = id;
    this.name = name;
    this.deps = deps;
    this.t = deps.timing;
    this.store = deps.store;
    this.shoe = deps.shoeFactory();
    this.seats = new Array(MAX_SEATS).fill(null);
    this.clients = new Set(); // { res, userId }
    this.phase = 'betting';
    this.dealer = [];
    this.dealerHidden = true;
    this.turnSeat = -1;
    this.deadline = 0;
    this.timer = null;
    this.round = 0;
  }

  // ---------- Yardımcılar ----------

  setTimer(fn, ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(fn, ms);
    if (this.timer.unref) this.timer.unref();
  }

  clearTimer() {
    clearTimeout(this.timer);
    this.timer = null;
    this.deadline = 0;
  }

  seatOf(userId) {
    return this.seats.find((s) => s && s.userId === userId) || null;
  }

  playerCount() {
    return this.seats.filter(Boolean).length;
  }

  chipsOf(seat) {
    const u = this.store.findUserById(seat.userId);
    return u ? u.chips : 0;
  }

  // ---------- Oyuncu girişi / çıkışı ----------

  join(userId, name) {
    if (this.seatOf(userId)) return;
    const idx = this.seats.indexOf(null);
    if (idx < 0) throw new GameError('Masa dolu.');
    this.seats[idx] = {
      userId,
      name,
      connected: false,
      disconnectedAt: Date.now(),
      bet: 0,
      hands: [],
      active: 0,
      left: false,
      net: null,
    };
    if (this.phase === 'betting' && !this.timer) this.startBetting();
    else this.broadcast();
  }

  leave(userId) {
    const idx = this.seats.findIndex((s) => s && s.userId === userId);
    if (idx < 0) return;
    const seat = this.seats[idx];

    if (this.phase === 'betting' || !seat.hands.length) {
      // Bahis yapıldıysa ama tur başlamadıysa iade edilir
      if (this.phase === 'betting' && seat.bet > 0) this.store.refundEscrow(userId);
      this.seats[idx] = null;
      this.clients.forEach((c) => {
        if (c.userId === userId) this.dropClient(c);
      });
      if (this.playerCount() === 0) {
        this.clearTimer();
        this.phase = 'betting';
        this.dealer = [];
        this.dealerHidden = true;
        this.turnSeat = -1;
      } else if (this.phase === 'betting') {
        this.checkAllBet();
      }
      this.broadcast();
      return;
    }

    // Tur sürerken ayrılan: eller otomatik "stand" olur, ödeme yine yapılır, koltuk tur sonunda boşalır
    seat.left = true;
    seat.connected = false;
    this.clients.forEach((c) => {
      if (c.userId === userId) this.dropClient(c);
    });
    if (this.phase === 'playing' && this.turnSeat === idx) {
      seat.hands.forEach((h) => (h.done = true));
      this.nextTurn(idx);
    } else {
      this.broadcast();
    }
  }

  // ---------- Bağlantılar (SSE) ----------

  subscribe(userId, res) {
    const seat = this.seatOf(userId);
    if (!seat) throw new GameError('Bu masada değilsin.');
    const client = { res, userId };
    this.clients.add(client);
    seat.connected = true;
    res.on('close', () => {
      this.clients.delete(client);
      const s = this.seatOf(userId);
      if (s && ![...this.clients].some((c) => c.userId === userId)) {
        s.connected = false;
        s.disconnectedAt = Date.now();
        if (this.phase === 'betting') this.checkAllBet();
        this.broadcast();
      }
    });
    this.broadcast();
  }

  dropClient(client) {
    this.clients.delete(client);
    try {
      client.res.end();
    } catch (e) {}
  }

  broadcast() {
    for (const c of this.clients) {
      try {
        const payload = this.deps.payload(c.userId, this.view(c.userId));
        c.res.write('event: state\ndata: ' + JSON.stringify(payload) + '\n\n');
      } catch (e) {
        this.clients.delete(c);
      }
    }
  }

  heartbeat() {
    for (const c of this.clients) {
      try {
        c.res.write(': hb\n\n');
      } catch (e) {
        this.clients.delete(c);
      }
    }
  }

  // Bir oyuncunun gördüğü masa durumu
  view(userId) {
    const now = Date.now();
    const me = this.seatOf(userId);
    const meIdx = me ? this.seats.indexOf(me) : -1;
    return {
      id: this.id,
      name: this.name,
      phase: this.phase,
      round: this.round,
      turnSeat: this.turnSeat,
      deadlineIn: this.deadline ? Math.max(0, this.deadline - now) : null,
      dealerHidden: this.dealerHidden,
      dealer: this.dealer.map((c, i) => (this.dealerHidden && i === 1 ? { id: c.id, hidden: true } : c)),
      seats: this.seats.map((s, i) =>
        s
          ? {
              index: i,
              name: s.name,
              you: s === me,
              connected: s.connected,
              left: s.left,
              bet: s.bet,
              net: s.net,
              active: s.active,
              hands: s.hands.map((h) => ({
                cards: h.cards,
                bet: h.bet,
                doubled: h.doubled,
                done: h.done,
                result: h.result,
                payout: h.payout,
              })),
            }
          : null
      ),
      you: me
        ? {
            seat: meIdx,
            actions: this.actionsFor(me),
            canBet: this.phase === 'betting' && me.bet === 0 && this.chipsOf(me) >= MIN_BET,
          }
        : null,
    };
  }

  // ---------- Bahis ----------

  bet(userId, amount) {
    const seat = this.seatOf(userId);
    if (!seat) throw new GameError('Bu masada değilsin.');
    if (this.phase !== 'betting') throw new GameError('Şu an bahis yapılamaz.');
    if (seat.bet > 0) throw new GameError('Bu tur için zaten bahis yaptın.');
    if (!Number.isInteger(amount) || amount < MIN_BET || amount > MAX_BET) {
      throw new GameError('Geçersiz bahis (en az ' + MIN_BET + ' jeton).');
    }
    if (!this.store.stake(userId, amount)) throw new GameError('Yeterli jetonun yok.');
    seat.bet = amount;
    this.broadcast();
    this.checkAllBet();
  }

  // Bahis yapabilecek herkes bahis yaptıysa süreyi beklemeden başla
  checkAllBet() {
    if (this.phase !== 'betting') return;
    if (!this.seats.some((s) => s && s.bet > 0)) return;
    const waiting = this.seats.filter(
      (s) => s && s.bet === 0 && s.connected && !s.left && this.chipsOf(s) >= MIN_BET
    );
    if (waiting.length) return;
    this.deadline = 0;
    this.setTimer(() => this.endBetting(), this.t.startDelayMs);
    this.broadcast();
  }

  startBetting() {
    this.clearTimer();
    const now = Date.now();
    this.seats.forEach((s, i) => {
      if (s && (s.left || (!s.connected && now - s.disconnectedAt > this.t.graceMs))) this.seats[i] = null;
    });
    this.phase = 'betting';
    this.dealer = [];
    this.dealerHidden = true;
    this.turnSeat = -1;
    this.round++;
    for (const s of this.seats) {
      if (!s) continue;
      s.bet = 0;
      s.hands = [];
      s.active = 0;
      s.net = null;
    }
    if (this.playerCount() === 0) {
      this.broadcast();
      return;
    }
    this.deadline = now + this.t.betMs;
    this.setTimer(() => this.endBetting(), this.t.betMs);
    this.broadcast();
    this.checkAllBet();
  }

  endBetting() {
    this.clearTimer();
    if (this.phase !== 'betting') return;
    const bettors = this.seats.filter((s) => s && s.bet > 0);
    if (!bettors.length) {
      this.startBetting();
      return;
    }
    this.dealRound(bettors);
  }

  // ---------- Dağıtım ve sıra ----------

  dealRound(bettors) {
    this.phase = 'dealing';
    this.dealerHidden = true;
    this.dealer = [];
    if (this.shoe.needsShuffle()) this.shoe.shuffle();

    for (const s of bettors) s.hands = [newHand(s.bet)];
    for (const s of bettors) s.hands[0].cards.push(this.shoe.draw());
    this.dealer.push(this.shoe.draw());
    for (const s of bettors) s.hands[0].cards.push(this.shoe.draw());
    this.dealer.push(this.shoe.draw());
    for (const s of bettors) s.hands[0].done = isNatural(s.hands[0]);

    this.deadline = 0;
    this.broadcast();
    this.setTimer(() => this.beginTurns(), this.t.dealMs);
  }

  beginTurns() {
    if (this.phase !== 'dealing') return;
    if (BJ.isBlackjack(this.dealer)) {
      this.dealerPlay(); // krupiye blackjack: kimse hamle yapmaz
      return;
    }
    this.phase = 'playing';
    this.nextTurn(-1);
  }

  // Ele sıradaki oynanabilir eli bul. Oynanacak el varsa true.
  advance(seat) {
    while (seat.active < seat.hands.length) {
      const h = seat.hands[seat.active];
      if (h.done || total(h) >= 21) {
        h.done = true;
        seat.active++;
      } else {
        return true;
      }
    }
    return false;
  }

  nextTurn(from) {
    for (let i = from + 1; i < this.seats.length; i++) {
      const s = this.seats[i];
      if (!s || !s.hands.length) continue;
      if (s.left) {
        s.hands.forEach((h) => (h.done = true));
        continue;
      }
      s.active = 0;
      if (this.advance(s)) {
        this.turnSeat = i;
        this.startTurnTimer();
        this.broadcast();
        return;
      }
    }
    this.dealerPlay();
  }

  startTurnTimer() {
    this.deadline = Date.now() + this.t.turnMs;
    this.setTimer(() => {
      const s = this.seats[this.turnSeat];
      if (this.phase === 'playing' && s) this.apply(s, 'stand');
    }, this.t.turnMs);
  }

  // ---------- Hamleler ----------

  actionsFor(seat) {
    const none = { hit: false, stand: false, double: false, split: false };
    if (this.phase !== 'playing' || this.seats[this.turnSeat] !== seat) return none;
    const h = seat.hands[seat.active];
    if (!h) return none;
    const two = h.cards.length === 2;
    const afford = this.chipsOf(seat) >= h.bet;
    return {
      hit: true,
      stand: true,
      double: two && afford,
      split:
        two &&
        afford &&
        seat.hands.length < MAX_HANDS &&
        BJ.cardValue(h.cards[0].rank) === BJ.cardValue(h.cards[1].rank),
    };
  }

  act(userId, kind) {
    const seat = this.seatOf(userId);
    if (!seat) throw new GameError('Bu masada değilsin.');
    if (this.phase !== 'playing' || this.seats[this.turnSeat] !== seat) throw new GameError('Sıra sende değil.');
    if (!this.actionsFor(seat)[kind]) throw new GameError('Bu hamle şu an yapılamaz.');
    this.apply(seat, kind);
  }

  apply(seat, kind) {
    const h = seat.hands[seat.active];
    if (kind === 'hit') {
      h.cards.push(this.shoe.draw());
    } else if (kind === 'stand') {
      h.done = true;
    } else if (kind === 'double') {
      if (!this.store.stake(seat.userId, h.bet)) throw new GameError('Yeterli jetonun yok.');
      h.bet *= 2;
      h.doubled = true;
      h.cards.push(this.shoe.draw());
      h.done = true;
    } else if (kind === 'split') {
      if (!this.store.stake(seat.userId, h.bet)) throw new GameError('Yeterli jetonun yok.');
      const second = newHand(h.bet);
      second.cards.push(h.cards.pop());
      h.fromSplit = true;
      second.fromSplit = true;
      h.cards.push(this.shoe.draw());
      second.cards.push(this.shoe.draw());
      seat.hands.splice(seat.active + 1, 0, second);
      if (h.cards[0].rank === 'A') {
        h.done = true;
        second.done = true; // as ayrılırsa her ele tek kart
      }
    }
    if (this.advance(seat)) {
      this.startTurnTimer();
      this.broadcast();
    } else {
      this.nextTurn(this.turnSeat);
    }
  }

  // ---------- Krupiye ve ödeme ----------

  dealerPlay() {
    this.clearTimer();
    this.phase = 'dealer';
    this.dealerHidden = false;
    this.turnSeat = -1;
    const needsDraw = this.seats.some((s) => s && s.hands.some((h) => !isBust(h) && !isNatural(h)));
    this.broadcast();

    const step = () => {
      if (needsDraw && BJ.handValue(this.dealer).total < 17) {
        this.dealer.push(this.shoe.draw());
        this.broadcast();
        this.setTimer(step, this.t.dealerStepMs);
      } else {
        this.finishRound();
      }
    };
    this.setTimer(step, this.t.dealerStepMs);
  }

  finishRound() {
    this.clearTimer();
    const dealerTotal = BJ.handValue(this.dealer).total;
    const dealerBJ = BJ.isBlackjack(this.dealer);

    for (const s of this.seats) {
      if (!s || !s.hands.length) continue;
      let payout = 0;
      let staked = 0;
      for (const h of s.hands) {
        const pv = total(h);
        staked += h.bet;
        if (pv > 21) {
          h.result = 'bust';
          h.payout = 0;
        } else if (isNatural(h)) {
          if (dealerBJ) {
            h.result = 'push';
            h.payout = h.bet;
          } else {
            h.result = 'blackjack';
            h.payout = h.bet + Math.floor(h.bet * 1.5);
          }
        } else if (dealerBJ) {
          h.result = 'lose';
          h.payout = 0;
        } else if (dealerTotal > 21 || pv > dealerTotal) {
          h.result = 'win';
          h.payout = h.bet * 2;
        } else if (pv < dealerTotal) {
          h.result = 'lose';
          h.payout = 0;
        } else {
          h.result = 'push';
          h.payout = h.bet;
        }
        payout += h.payout;
      }
      s.net = payout - staked;
      this.store.settle(s.userId, payout, s.net > 0 ? 'win' : s.net < 0 ? 'lose' : 'push');
    }

    this.phase = 'results';
    this.deadline = Date.now() + this.t.resultMs;
    this.broadcast();
    this.setTimer(() => this.startBetting(), this.t.resultMs);
  }

  shutdown() {
    this.clearTimer();
    for (const c of [...this.clients]) this.dropClient(c);
  }
}

// ---------- Masa yöneticisi ----------

function createOnlineManager(options) {
  const store = options.store;
  const timing = Object.assign({}, DEFAULT_TIMING, options.timing || {});
  const shoeFactory = options.shoeFactory || (() => BJ.createShoe(6));
  const payload = options.payload || ((userId, view) => ({ table: view }));
  const tableCount = options.tableCount || 4;

  const tables = new Map();
  const userTable = new Map(); // kullanıcı id -> masa

  for (let i = 1; i <= tableCount; i++) {
    tables.set('t' + i, new Table('t' + i, 'Masa ' + i, { store, timing, shoeFactory, payload }));
  }

  const hb = setInterval(() => tables.forEach((t) => t.heartbeat()), 15000);
  if (hb.unref) hb.unref();

  function tableFor(userId) {
    const t = userTable.get(userId);
    if (!t) throw new GameError('Bir masada değilsin.');
    return t;
  }

  return {
    list() {
      return [...tables.values()].map((t) => ({
        id: t.id,
        name: t.name,
        players: t.playerCount(),
        max: MAX_SEATS,
        phase: t.phase,
      }));
    },
    tableOf: (userId) => (userTable.get(userId) ? userTable.get(userId).id : null),
    get: (id) => tables.get(id),
    join(userId, name, tableId) {
      const t = tables.get(tableId);
      if (!t) throw new GameError('Böyle bir masa yok.');
      const current = userTable.get(userId);
      if (current === t) return t.id;
      if (t.playerCount() >= MAX_SEATS) throw new GameError('Masa dolu.');
      if (current) {
        current.leave(userId);
        userTable.delete(userId);
      }
      t.join(userId, name);
      userTable.set(userId, t);
      return t.id;
    },
    leave(userId) {
      const t = userTable.get(userId);
      if (!t) return;
      userTable.delete(userId);
      t.leave(userId);
    },
    bet: (userId, amount) => tableFor(userId).bet(userId, amount),
    act: (userId, kind) => tableFor(userId).act(userId, kind),
    subscribe: (userId, res) => tableFor(userId).subscribe(userId, res),
    view: (userId) => tableFor(userId).view(userId),
    shutdown() {
      clearInterval(hb);
      tables.forEach((t) => t.shutdown());
    },
  };
}

module.exports = { createOnlineManager, DEFAULT_TIMING, MAX_SEATS };
