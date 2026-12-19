/*
 * Rulet (Avrupa ruleti: tek sıfır, 0-36). Herkes aynı çarkı izler.
 *
 * Tur akışı (hepsi sunucuda, zamanlayıcılarla):
 *   betting  -> oyuncular bahislerini yerleştirir (bellekte durur, geri alınabilir)
 *   spinning -> süre dolunca her oyuncunun toplam bahsi tek seferde jetondan düşülüp emanete alınır,
 *               sonuç sunucuda rastgele seçilir (crypto), çark döner
 *   results  -> ödemeler yapılır, kısa süre sonra yeni bahis turu
 *
 * Emanet: bahisler ancak "çark dönmeye başlarken" emanete alınır; çark dönerken sunucu çökerse
 * (deploy, hata) emanet sahibine iade edilir, yani kimse jeton kaybetmez.
 *
 * Ödemeler (dönen toplam, yatırılan dahil):
 *   tek sayı (straight) 36x   düzine (dozen) 3x   sütun (column) 3x
 *   kırmızı/siyah, tek/çift, 1-18/19-36  2x       sıfır (0) dış bahislerin hepsini kaybettirir
 */
'use strict';

const crypto = require('node:crypto');
const { Table } = require('./table');
const { GameError } = require('./botgame');

const RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
const MIN_ROULETTE_BET = 10;
const MAX_SPOTS = 40; // bir oyuncunun aynı turdaki farklı bahis alanı sayısı
const MAX_PER_SPOT = 1000000;
const MAX_PLAYERS = 12;
const HISTORY_KEEP = 15;

const colorOf = (n) => (n === 0 ? 'green' : RED.has(n) ? 'red' : 'black');

const OUTSIDE = ['red', 'black', 'odd', 'even', 'low', 'high'];

// Bahis türünü doğrula; geçerliyse { type, value } döndür
function normalizeSpot(type, value) {
  if (type === 'straight') {
    if (!Number.isInteger(value) || value < 0 || value > 36) throw new GameError('Geçersiz sayı.');
    return { type, value };
  }
  if (OUTSIDE.includes(type)) return { type, value: 0 };
  if (type === 'dozen' || type === 'column') {
    if (!Number.isInteger(value) || value < 1 || value > 3) throw new GameError('Geçersiz bahis.');
    return { type, value };
  }
  throw new GameError('Geçersiz bahis türü.');
}

// Bu bahis alanı çıkan sayıda kazanır mı?
function spotWins(type, value, n) {
  switch (type) {
    case 'straight':
      return n === value;
    case 'red':
      return n > 0 && RED.has(n);
    case 'black':
      return n > 0 && !RED.has(n);
    case 'odd':
      return n > 0 && n % 2 === 1;
    case 'even':
      return n > 0 && n % 2 === 0;
    case 'low':
      return n >= 1 && n <= 18;
    case 'high':
      return n >= 19 && n <= 36;
    case 'dozen':
      return n > 0 && Math.ceil(n / 12) === value;
    case 'column':
      return n > 0 && n % 3 === value % 3;
    default:
      return false;
  }
}

const MULTIPLIER = { straight: 36, dozen: 3, column: 3, red: 2, black: 2, odd: 2, even: 2, low: 2, high: 2 };

// Kazanırsa geri dönen toplam (bahis dahil), kaybederse 0
function payoutFor(type, value, amount, n) {
  return spotWins(type, value, n) ? amount * MULTIPLIER[type] : 0;
}

const keyOf = (type, value) => type + ':' + value;
const sumBets = (bets) => bets.reduce((t, b) => t + b.amount, 0);

class RouletteTable extends Table {
  constructor(id, name, deps) {
    super(id, name, Object.assign({}, deps, { shoeFactory: () => null }));
    this.kind = 'roulette';
    this.maxSeats = MAX_PLAYERS;
    this.seats = new Array(MAX_PLAYERS).fill(null);
    this.rng = deps.rng || (() => crypto.randomInt(0, 37));
    this.result = null;
    this.history = [];
  }

  // ---------- Yardımcılar ----------

  // Çark dönerken emanette jeton var (sunucu "hayattayım" sinyali için)
  hasStakes() {
    return this.phase === 'spinning' && this.seats.some((s) => s && s.staked > 0);
  }

  checkAllBet() {} // bahis süresi sabit, erken bitmez

  pendingTotal(seat) {
    return sumBets(seat.bets);
  }

  // ---------- Giriş / çıkış ----------

  join(user) {
    return this.exec(async () => {
      if (this.seatOf(user.id)) return;
      const idx = this.takeSeatIndex(user);
      this.seats[idx] = {
        userId: user.id,
        name: user.display_name,
        admin: !!user.is_admin,
        user,
        connected: false,
        disconnectedAt: Date.now(),
        bets: [],
        log: [],
        lastBets: [],
        staked: 0,
        net: null,
        left: false,
      };
      if (this.phase === 'betting' && !this.timer) this.startBetting();
      else this.broadcast();
    });
  }

  leave(userId) {
    return this.exec(async () => {
      const idx = this.seats.findIndex((s) => s && s.userId === userId);
      if (idx < 0) return;
      const seat = this.seats[idx];
      this.clients.forEach((c) => {
        if (c.userId === userId) this.dropClient(c);
      });
      if (this.phase === 'spinning' && seat.staked > 0) {
        // Çark dönüyor ve bahsi emanette: ödeme yine yapılır, koltuk tur sonunda boşalır
        seat.left = true;
        seat.connected = false;
        this.broadcast();
        return;
      }
      // Bahisler bellekte durduğu için jeton iadesi gerekmez
      this.seats[idx] = null;
      this.trimSeats();
      if (this.playerCount() === 0) {
        this.chat = [];
        this.clearTimer();
        this.phase = 'betting';
        this.result = null;
      }
      this.broadcast();
    });
  }

  // ---------- Tur akışı ----------

  startBetting() {
    this.clearTimer();
    const now = Date.now();
    this.seats.forEach((s, i) => {
      if (s && (s.left || (!s.connected && now - s.disconnectedAt > this.t.graceMs))) this.seats[i] = null;
    });
    this.trimSeats();
    this.phase = 'betting';
    this.round++;
    this.result = null;
    for (const s of this.seats) {
      if (!s) continue;
      s.bets = [];
      s.log = [];
      s.staked = 0;
      s.net = null;
    }
    if (this.playerCount() === 0) {
      this.chat = [];
      this.broadcast();
      return;
    }
    this.deadline = now + this.t.rouletteBetMs;
    this.setTimer(() => this.endBetting(), this.t.rouletteBetMs);
    this.broadcast();
  }

  async endBetting() {
    this.clearTimer();
    if (this.phase !== 'betting') return;

    // Her oyuncunun toplam bahsini tek seferde emanete al
    const staked = [];
    for (const s of this.seats) {
      if (!s || s.left || !s.bets.length) continue;
      const total = sumBets(s.bets);
      try {
        const row = await this.store.stake(s.userId, total);
        if (!row) {
          s.bets = []; // jetonu yetmedi (olmamalı): bahis iptal
          continue;
        }
        s.user = row;
        s.staked = total;
        staked.push(s);
      } catch (e) {
        console.error('Rulet bahsi alınamadı (kullanıcı ' + s.userId + '):', e);
        s.bets = [];
      }
    }
    if (!staked.length) {
      this.startBetting();
      return;
    }

    this.result = this.rng();
    this.phase = 'spinning';
    this.deadline = Date.now() + this.t.spinMs;
    this.broadcast();
    this.setTimer(() => this.finishSpin(), this.t.spinMs);
  }

  async finishSpin() {
    this.clearTimer();
    const n = this.result;
    let houseNet = 0;
    for (const s of this.seats) {
      if (!s || s.staked <= 0) continue;
      let payout = 0;
      for (const b of s.bets) {
        b.win = spotWins(b.type, b.value, n);
        b.payout = payoutFor(b.type, b.value, b.amount, n);
        payout += b.payout;
      }
      s.net = payout - s.staked;
      houseNet -= s.net;
      s.lastBets = s.bets.map((b) => ({ type: b.type, value: b.value, amount: b.amount }));
      try {
        s.user = await this.store.settle(s.userId, payout, s.net > 0 ? 'win' : s.net < 0 ? 'lose' : 'push');
      } catch (e) {
        // Ödeme yazılamadı: emanet duruyor, sunucu yeniden başlarsa iade edilir. Diğerlerini aksatma.
        console.error('Rulet ödemesi yazılamadı (kullanıcı ' + s.userId + '):', e);
      }
    }
    // Evin kazancının bir kısmı jackpot havuzuna girer
    await this.feedJackpot(houseNet);
    this.history.unshift(n);
    if (this.history.length > HISTORY_KEEP) this.history.pop();
    this.phase = 'results';
    this.deadline = Date.now() + this.t.rouletteResultMs;
    this.broadcast();
    this.setTimer(() => this.startBetting(), this.t.rouletteResultMs);
  }

  // ---------- Oyuncu komutları ----------

  // body: { action: 'bet' | 'undo' | 'clear' | 'repeat', type, value, amount }
  command(userId, body) {
    return this.exec(async () => {
      const seat = this.seatOf(userId);
      if (!seat) throw new GameError('Bu masada değilsin.');
      if (this.phase !== 'betting') throw new GameError('Şu an bahis zamanı değil.');
      const action = body && body.action;
      const available = () => seat.user.chips - this.pendingTotal(seat);

      if (action === 'bet') {
        const spot = normalizeSpot(body.type, body.value === undefined ? 0 : body.value);
        const amount = body.amount;
        if (!Number.isInteger(amount) || amount < MIN_ROULETTE_BET) {
          throw new GameError('Bahis en az ' + MIN_ROULETTE_BET + ' jeton olmalı.');
        }
        if (amount > available()) throw new GameError('Jetonun yetmiyor.');
        const key = keyOf(spot.type, spot.value);
        let entry = seat.bets.find((b) => keyOf(b.type, b.value) === key);
        if (entry && entry.amount + amount > MAX_PER_SPOT) throw new GameError('Bu alana daha fazla bahis konamaz.');
        if (!entry) {
          if (seat.bets.length >= MAX_SPOTS) throw new GameError('En fazla ' + MAX_SPOTS + ' farklı alana bahis yapabilirsin.');
          entry = { type: spot.type, value: spot.value, amount: 0 };
          seat.bets.push(entry);
        }
        entry.amount += amount;
        seat.log.push({ key, amount });
      } else if (action === 'undo') {
        const last = seat.log.pop();
        if (last) {
          const entry = seat.bets.find((b) => keyOf(b.type, b.value) === last.key);
          if (entry) {
            entry.amount -= last.amount;
            if (entry.amount <= 0) seat.bets.splice(seat.bets.indexOf(entry), 1);
          }
        }
      } else if (action === 'clear') {
        seat.bets = [];
        seat.log = [];
      } else if (action === 'repeat') {
        if (!seat.lastBets.length) throw new GameError('Tekrarlanacak bir önceki bahis yok.');
        if (sumBets(seat.lastBets) > seat.user.chips) throw new GameError('Önceki bahislerini tekrarlamaya jetonun yetmiyor.');
        seat.bets = seat.lastBets.map((b) => ({ type: b.type, value: b.value, amount: b.amount }));
        seat.log = seat.bets.map((b) => ({ key: keyOf(b.type, b.value), amount: b.amount }));
      } else {
        throw new GameError('Geçersiz işlem.');
      }
      this.broadcast();
    });
  }

  // Blackjack komutları bu masada geçersiz
  bet() {
    throw new GameError('Bu bir rulet masası.');
  }
  act() {
    throw new GameError('Bu bir rulet masası.');
  }
  insure() {
    throw new GameError('Bu bir rulet masası.');
  }

  // ---------- Görünüm ----------

  // Masadaki herkesin bahisleri (alan -> oyuncu başına tutar). Herkese açık.
  spotsView() {
    const map = new Map();
    for (const s of this.seats) {
      if (!s) continue;
      for (const b of s.bets) {
        const key = keyOf(b.type, b.value);
        let e = map.get(key);
        if (!e) map.set(key, (e = { type: b.type, value: b.value, by: [] }));
        e.by.push({ name: s.name, amount: b.amount });
      }
    }
    return [...map.values()];
  }

  view(userId) {
    const now = Date.now();
    const me = this.seatOf(userId);
    const showResult = this.phase === 'spinning' || this.phase === 'results';
    return {
      kind: 'roulette',
      id: this.id,
      name: this.name,
      phase: this.phase,
      round: this.round,
      jackpot: this.jackpotView(),
      deadlineIn: this.deadline ? Math.max(0, this.deadline - now) : null,
      spinMs: this.t.spinMs,
      result: showResult ? this.result : null,
      history: this.history.slice(),
      spots: this.spotsView(),
      me: me ? me.name : null,
      players: this.seats
        .filter(Boolean)
        .map((s) => ({
          name: s.name,
          admin: !!s.admin,
          you: s === me,
          connected: s.connected,
          total: this.phase === 'betting' ? this.pendingTotal(s) : s.staked,
          net: this.phase === 'results' ? s.net : null,
        })),
      you: me
        ? {
            bets: me.bets.map((b) => ({
              type: b.type,
              value: b.value,
              amount: b.amount,
              win: this.phase === 'results' && me.staked > 0 ? !!b.win : null,
              payout: this.phase === 'results' && me.staked > 0 ? b.payout || 0 : null,
            })),
            total: this.phase === 'betting' ? this.pendingTotal(me) : me.staked,
            net: this.phase === 'results' ? me.net : null,
            available: this.phase === 'betting' ? me.user.chips - this.pendingTotal(me) : me.user.chips,
            canBet: this.phase === 'betting',
            canRepeat: this.phase === 'betting' && me.lastBets.length > 0,
          }
        : null,
    };
  }
}

module.exports = {
  RouletteTable,
  RED,
  colorOf,
  normalizeSpot,
  spotWins,
  payoutFor,
  MIN_ROULETTE_BET,
  MAX_PLAYERS,
};
