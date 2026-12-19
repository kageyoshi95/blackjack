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
 * Jetonlar: bahis yapıldığı anda veritabanından düşülür ve "emanete" alınır, tur sonunda kazanç eklenir.
 * Böylece aynı jeton iki yerde (bot modu / başka masa) harcanamaz.
 *
 * Veritabanı işlemleri beklemeyi gerektirdiği için (async), bir masadaki tüm işlemler
 * (oyuncu hamleleri VE zamanlayıcılar) tek bir sıraya (exec) dizilir. Böylece iki işlem
 * aynı anda masanın durumunu değiştiremez.
 */
'use strict';

const { createJackpot } = require('./jackpot');

const BJ = require('../public/js/engine.js');
const { GameError } = require('./botgame');

const MAX_SEATS = 5;
const ADMIN_EXTRA_SEATS = 3; // adminler dolu masaya da girebilir: en çok bu kadar fazladan koltuk
const CHAT_MAX = 200; // mesaj uzunluğu
const CHAT_KEEP = 30; // hatırlanan mesaj sayısı
const CHAT_GAP_MS = 800; // iki mesaj arası en az süre
const CHAT_TTL_MS = 30 * 60 * 1000; // bundan eski mesajlar yeni gelene gösterilmez
const MIN_BET = 10;
const MAX_BET = 1000000;
const MAX_HANDS = 4;

const DEFAULT_TIMING = {
  betMs: 15000, // bahis süresi
  turnMs: 20000, // hamle süresi
  insuranceMs: 10000, // sigorta karar süresi
  dealMs: 2200, // dağıtım animasyonu için bekleme
  dealerStepMs: 800, // krupiyenin her kartı arasında
  resultMs: 6000, // sonuç ekranı süresi
  startDelayMs: 600, // herkes bahis yapınca başlamadan önce kısa bekleme
  graceMs: 15000, // bağlantısı kopan oyuncunun koltuğu ne kadar saklanır
  rouletteBetMs: 25000, // rulet: bahis süresi
  spinMs: 7000, // rulet: çarkın dönme süresi
  rouletteResultMs: 6000, // rulet: sonuç ekranı süresi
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
    this.token = 0; // her zamanlayıcı değişiminde artar; eski zamanlayıcılar işlem yapmaz
    this.queue = Promise.resolve();
    this.round = 0;
    this.chat = []; // son mesajlar (bellekte; sunucu yeniden başlarsa sıfırlanır)
    this.chatSeq = 0;
    this.kind = 'blackjack';
    this.maxSeats = MAX_SEATS;
    this.jackpot = deps.jackpot || null; // tüm masaların paylaştığı havuz
  }

  // Masa durumuna eklenen jackpot bilgisi (havuz slot makinesinde kazanılır)
  jackpotView() {
    return { pool: this.jackpot ? this.jackpot.pool : 0 };
  }

  // Evin tur kazancının bir kısmı havuza girer
  async feedJackpot(houseNet) {
    if (!this.jackpot) return;
    try {
      await this.jackpot.rake(houseNet);
    } catch (e) {
      console.error('Jackpot havuzu güncellenemedi:', e);
    }
  }

  // Rulet komutları blackjack masasında geçersiz (RouletteTable bunu değiştirir)
  command() {
    throw new GameError('Bu masada geçersiz işlem.');
  }

  // ---------- Sıralı işlem kuyruğu ----------

  // İşlemleri sırayla çalıştırır. Hata, işlemi isteyene iletilir; kuyruk devam eder.
  exec(fn) {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  setTimer(fn, ms) {
    clearTimeout(this.timer);
    const tok = ++this.token;
    this.timer = setTimeout(() => {
      if (tok !== this.token) return;
      this.exec(async () => {
        if (tok !== this.token) return; // beklerken başka bir şey oldu
        await fn();
      }).catch((err) => console.error('Masa hatası (' + this.name + '):', err));
    }, ms);
    if (this.timer.unref) this.timer.unref();
  }

  clearTimer() {
    clearTimeout(this.timer);
    this.timer = null;
    this.token++;
    this.deadline = 0;
  }

  // ---------- Yardımcılar ----------

  seatOf(userId) {
    return this.seats.find((s) => s && s.userId === userId) || null;
  }

  playerCount() {
    return this.seats.filter(Boolean).length;
  }

  // Oyuncunun bilinen jetonu (veritabanından en son dönen satır)
  chipsOf(seat) {
    return seat.user.chips;
  }

  // Bahse konmuş, henüz sonuçlanmamış jeton var mı? (sunucu "hayattayım" sinyali için)
  hasStakes() {
    return this.phase !== 'results' && this.seats.some((s) => s && s.bet > 0);
  }

  refreshUser(userId, row) {
    const seat = this.seatOf(userId);
    if (seat && row) seat.user = row;
  }

  // ---------- Oyuncu girişi / çıkışı ----------

  // Boş koltuk bul. Normal oyuncu ilk maxSeats koltuğa bakar; admin masa doluysa fazladan koltuk açar.
  takeSeatIndex(user) {
    let idx = this.seats.slice(0, this.maxSeats).indexOf(null);
    if (idx >= 0) return idx;
    if (!user.is_admin) throw new GameError('Masa dolu.');
    idx = this.seats.findIndex((s, i) => i >= this.maxSeats && !s);
    if (idx >= 0) return idx;
    if (this.seats.length >= this.maxSeats + ADMIN_EXTRA_SEATS) throw new GameError('Masa dolu.');
    this.seats.push(null);
    return this.seats.length - 1;
  }

  // Fazladan açılan koltuklar admin çıkınca kapanır
  trimSeats() {
    while (this.seats.length > this.maxSeats && !this.seats[this.seats.length - 1]) this.seats.pop();
  }

  // Admin atınca oyuncuya haber ver (arayüz mesajı göstersin)
  notifyKicked(userId) {
    for (const c of [...this.clients]) {
      if (c.userId !== userId) continue;
      try {
        c.res.write('event: kicked\ndata: {}\n\n');
      } catch (e) {
        this.clients.delete(c);
      }
    }
  }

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
        bet: 0,
        hands: [],
        active: 0,
        left: false,
        net: null,
        bonus: 0,
        insurance: null,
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

      if (this.phase === 'betting' || !seat.hands.length) {
        // Bahis yapıldıysa ama tur başlamadıysa iade edilir
        if (this.phase === 'betting' && seat.bet > 0) await this.store.refundEscrow(userId);
        this.seats[idx] = null;
        this.trimSeats();
        if (this.playerCount() === 0) {
          this.chat = []; // masa boşaldı: sohbet sıfırlanır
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
      if (this.phase === 'playing' && this.turnSeat === idx) {
        seat.hands.forEach((h) => (h.done = true));
        this.nextTurn(idx);
      } else if (this.phase === 'insurance' && seat.insurance) {
        seat.insurance.decided = true;
        if (this.insuranceDone()) this.afterInsurance();
        else this.broadcast();
      } else {
        this.broadcast();
      }
    });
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
        this.exec(async () => {
          if (this.phase === 'betting') this.checkAllBet();
          this.broadcast();
        }).catch(() => {});
      }
    });
    // Yeni bağlanana önceki mesajları gönder
    try {
      res.write('event: chatlog\ndata: ' + JSON.stringify(this.recentChat()) + '\n\n');
    } catch (e) {
      this.clients.delete(client);
    }
    this.broadcast();
  }

  recentChat() {
    const limit = Date.now() - CHAT_TTL_MS;
    return this.chat.filter((m) => m.at > limit);
  }

  // Masa sohbeti: veritabanına yazılmaz, sadece masadakilere yayınlanır
  sendChat(userId, text) {
    const seat = this.seatOf(userId);
    if (!seat) throw new GameError('Bu masada değilsin.');
    if (typeof text !== 'string') throw new GameError('Geçersiz mesaj.');
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) throw new GameError('Mesaj boş olamaz.');
    if (clean.length > CHAT_MAX) throw new GameError('Mesaj en fazla ' + CHAT_MAX + ' karakter olabilir.');
    const now = Date.now();
    if (seat.lastChat && now - seat.lastChat < CHAT_GAP_MS) throw new GameError('Çok hızlı yazıyorsun, biraz bekle.');
    seat.lastChat = now;
    const msg = { id: ++this.chatSeq, name: seat.name, text: clean, at: now };
    this.chat.push(msg);
    if (this.chat.length > CHAT_KEEP) this.chat.shift();
    for (const c of [...this.clients]) {
      try {
        c.res.write('event: chat\ndata: ' + JSON.stringify(msg) + '\n\n');
      } catch (e) {
        this.clients.delete(c);
      }
    }
    return msg;
  }

  // Sistem mesajı (ör. susturma bildirimi): masadaki herkese gider
  systemChat(text) {
    const msg = { id: ++this.chatSeq, name: 'Sistem', system: true, text, at: Date.now() };
    this.chat.push(msg);
    if (this.chat.length > CHAT_KEEP) this.chat.shift();
    for (const c of [...this.clients]) {
      try {
        c.res.write('event: chat\ndata: ' + JSON.stringify(msg) + '\n\n');
      } catch (e) {
        this.clients.delete(c);
      }
    }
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
        const seat = this.seatOf(c.userId);
        const payload = this.deps.payload(c.userId, this.view(c.userId), seat ? seat.user : null);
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
      jackpot: this.jackpotView(),
      turnSeat: this.turnSeat,
      deadlineIn: this.deadline ? Math.max(0, this.deadline - now) : null,
      dealerHidden: this.dealerHidden,
      dealer: this.dealer.map((c, i) => (this.dealerHidden && i === 1 ? { id: c.id, hidden: true } : c)),
      seats: this.seats.map((s, i) =>
        s
          ? {
              index: i,
              name: s.name,
              admin: !!s.admin,
              you: s === me,
              connected: s.connected,
              left: s.left,
              bet: s.bet,
              net: s.net,
              bonus: s.bonus || 0,
              insurance: s.insurance ? { bet: s.insurance.bet, decided: s.insurance.decided } : null,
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
            canInsure: this.phase === 'insurance' && !!me.insurance && !me.insurance.decided,
            insuranceCost: me.insurance ? me.insurance.cost : 0,
            canBet: this.phase === 'betting' && me.bet === 0 && this.chipsOf(me) >= MIN_BET,
          }
        : null,
    };
  }

  // ---------- Bahis ----------

  bet(userId, amount) {
    return this.exec(async () => {
      const seat = this.seatOf(userId);
      if (!seat) throw new GameError('Bu masada değilsin.');
      if (this.phase !== 'betting') throw new GameError('Şu an bahis yapılamaz.');
      if (seat.bet > 0) throw new GameError('Bu tur için zaten bahis yaptın.');
      if (!Number.isInteger(amount) || amount < MIN_BET || amount > MAX_BET) {
        throw new GameError('Geçersiz bahis (en az ' + MIN_BET + ' jeton).');
      }
      const row = await this.store.stake(userId, amount);
      if (!row) throw new GameError('Yeterli jetonun yok.');
      seat.user = row;
      seat.bet = amount;
      this.broadcast();
      this.checkAllBet();
    });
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
    this.trimSeats();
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
      s.bonus = 0;
      s.insurance = null;
    }
    if (this.playerCount() === 0) {
      this.chat = [];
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
    if (this.dealer[0].rank === 'A') {
      this.startInsurance(); // krupiyenin açık kartı As: önce sigorta sorulur
      return;
    }
    this.afterInsurance();
  }

  startInsurance() {
    this.phase = 'insurance';
    for (const s of this.seats) {
      if (!s || !s.hands.length) continue;
      const cost = Math.floor(s.bet / 2);
      // Ayrılmış ya da jetonu yetmeyen oyuncu için karar baştan "hayır"
      s.insurance = { cost, bet: 0, decided: s.left || this.chipsOf(s) < cost };
    }
    if (this.insuranceDone()) {
      this.afterInsurance();
      return;
    }
    this.deadline = Date.now() + this.t.insuranceMs;
    this.setTimer(() => this.afterInsurance(), this.t.insuranceMs);
    this.broadcast();
  }

  insuranceDone() {
    return this.seats.every((s) => !s || !s.insurance || s.insurance.decided);
  }

  // Sigorta kararları bitti (ya da süre doldu): krupiye blackjack kontrolü, sonra oyun
  afterInsurance() {
    if (this.phase !== 'dealing' && this.phase !== 'insurance') return;
    this.clearTimer();
    if (BJ.isBlackjack(this.dealer)) {
      this.dealerPlay(); // krupiye blackjack: kimse hamle yapmaz
      return;
    }
    this.phase = 'playing';
    this.nextTurn(-1);
  }

  insure(userId, take) {
    return this.exec(async () => {
      const seat = this.seatOf(userId);
      if (!seat) throw new GameError('Bu masada değilsin.');
      if (this.phase !== 'insurance' || !seat.insurance) throw new GameError('Şu an sigorta yapılamaz.');
      const ins = seat.insurance;
      if (ins.decided) throw new GameError('Sigorta kararını zaten verdin.');
      if (take) {
        const row = await this.store.stake(userId, ins.cost);
        if (!row) throw new GameError('Sigorta için yeterli jetonun yok.');
        seat.user = row;
        ins.bet = ins.cost;
      }
      ins.decided = true;
      if (this.insuranceDone()) this.afterInsurance();
      else this.broadcast();
    });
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
    this.setTimer(async () => {
      const s = this.seats[this.turnSeat];
      if (this.phase === 'playing' && s) await this.apply(s, 'stand');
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
    return this.exec(async () => {
      const seat = this.seatOf(userId);
      if (!seat) throw new GameError('Bu masada değilsin.');
      if (this.phase !== 'playing' || this.seats[this.turnSeat] !== seat) throw new GameError('Sıra sende değil.');
      if (!this.actionsFor(seat)[kind]) throw new GameError('Bu hamle şu an yapılamaz.');
      await this.apply(seat, kind);
    });
  }

  async apply(seat, kind) {
    const h = seat.hands[seat.active];
    if (kind === 'hit') {
      h.cards.push(this.shoe.draw());
    } else if (kind === 'stand') {
      h.done = true;
    } else if (kind === 'double') {
      const row = await this.store.stake(seat.userId, h.bet);
      if (!row) throw new GameError('Yeterli jetonun yok.');
      seat.user = row;
      h.bet *= 2;
      h.doubled = true;
      h.cards.push(this.shoe.draw());
      h.done = true;
    } else if (kind === 'split') {
      const row = await this.store.stake(seat.userId, h.bet);
      if (!row) throw new GameError('Yeterli jetonun yok.');
      seat.user = row;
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

    const step = async () => {
      if (needsDraw && BJ.handValue(this.dealer).total < 17) {
        this.dealer.push(this.shoe.draw());
        this.broadcast();
        this.setTimer(step, this.t.dealerStepMs);
      } else {
        await this.finishRound();
      }
    };
    this.setTimer(step, this.t.dealerStepMs);
  }

  async finishRound() {
    this.clearTimer();
    const dealerTotal = BJ.handValue(this.dealer).total;
    const dealerBJ = BJ.isBlackjack(this.dealer);

    const results = []; // { s, payout, staked }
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
      if (s.insurance && s.insurance.bet > 0) {
        staked += s.insurance.bet;
        if (dealerBJ) payout += s.insurance.bet * 3; // yatırılan + 2:1
      }
      s.net = payout - staked;
      s.bonus = 0;
      results.push({ s, payout, staked });
    }

    // "Tek kazanan hepsini alır": masada tam 1 oyuncu kazandıysa (net > 0),
    // kaybedenlerin kaybettiği jetonlar o oyuncuya geçer. 2+ kazanan varsa değişmez.
    const winners = results.filter((r) => r.s.net > 0);
    if (winners.length === 1) {
      const pool = results.filter((r) => r.s.net < 0).reduce((t, r) => t + (r.staked - r.payout), 0);
      if (pool > 0) {
        winners[0].payout += pool;
        winners[0].s.bonus = pool;
        winners[0].s.net += pool;
      }
    }

    for (const { s, payout } of results) {
      try {
        s.user = await this.store.settle(s.userId, payout, s.net > 0 ? 'win' : s.net < 0 ? 'lose' : 'push');
      } catch (e) {
        // Bu oyuncunun ödemesi yazılamadı: emanet duruyor, sunucu yeniden başlarsa iade edilir. Diğerlerini aksatma.
        console.error('Ödeme yazılamadı (kullanıcı ' + s.userId + '):', e);
      }
    }

    // Evin bu turdaki kazancının bir kısmı jackpot havuzuna girer
    await this.feedJackpot(results.reduce((t, r) => t + r.staked - r.payout, 0));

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

  const jackpot = options.jackpot || createJackpot(store);
  const tables = new Map();
  const userTable = new Map(); // kullanıcı id -> masa
  const muted = new Map(); // userId -> sohbet yasağı bitişi
  const kicked = new Map(); // userId -> yeniden girebileceği zaman (admin attıysa)

  for (let i = 1; i <= tableCount; i++) {
    tables.set('t' + i, new Table('t' + i, 'Masa ' + i, { store, timing, shoeFactory, payload, jackpot }));
  }
  // Rulet masaları (herkes aynı çarkı izler). Döngüsel içe aktarma olmasın diye burada yüklenir.
  const { RouletteTable } = require('./roulette');
  const rouletteCount = options.rouletteCount === undefined ? 1 : options.rouletteCount;
  for (let i = 1; i <= rouletteCount; i++) {
    tables.set('r' + i, new RouletteTable('r' + i, 'Rulet ' + i, { store, timing, payload, rng: options.rng, jackpot }));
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
        kind: t.kind,
        players: t.playerCount(),
        max: t.maxSeats,
        phase: t.phase,
      }));
    },
    init: () => jackpot.load(),
    jackpotPool: () => jackpot.pool,
    jackpotRake: (n) => jackpot.rake(n),
    jackpotPay: (ids) => jackpot.pay(ids),
    tableOf: (userId) => (userTable.get(userId) ? userTable.get(userId).id : null),
    get: (id) => tables.get(id),
    hasStakes: () => [...tables.values()].some((t) => t.hasStakes()),
    refreshUser(userId, row) {
      const t = userTable.get(userId);
      if (t) t.refreshUser(userId, row);
    },
    // user: veritabanındaki kullanıcı satırı (id, display_name, chips ...)
    async join(user, tableId) {
      const t = tables.get(tableId);
      if (!t) throw new GameError('Böyle bir masa yok.');
      const ban = kicked.get(user.id);
      if (ban && !user.is_admin) {
        if (ban > Date.now()) throw new GameError('Admin seni masadan attı. ' + Math.ceil((ban - Date.now()) / 1000) + ' sn sonra tekrar girebilirsin.');
        kicked.delete(user.id);
      }
      const current = userTable.get(user.id);
      if (current === t) return t.id;
      await t.join(user); // masa doluysa burada hata verir, eski masadan çıkmayız
      userTable.set(user.id, t);
      if (current) await current.leave(user.id);
      return t.id;
    },
    async leave(userId) {
      const t = userTable.get(userId);
      if (!t) return;
      userTable.delete(userId);
      await t.leave(userId);
    },
    // Admin: ada göre oyuncuyu masasından at, kısa süre geri girmesini engelle. Atılan kişi yoksa null.
    async kickByName(adminId, name, banMs) {
      const want = String(name || '').toLowerCase();
      for (const t of tables.values()) {
        const seat = t.seats.find((s) => s && s.name.toLowerCase() === want);
        if (!seat) continue;
        if (seat.userId === adminId) throw new GameError('Kendini atamazsın.');
        if (seat.admin) throw new GameError('Başka bir admini atamazsın.');
        kicked.set(seat.userId, Date.now() + banMs);
        t.notifyKicked(seat.userId);
        userTable.delete(seat.userId);
        await t.leave(seat.userId);
        return { name: seat.name, table: t.id };
      }
      return null;
    },
    // Admin: oyuncuyu sohbette susturur (masada kalır). off=true susturmayı kaldırır.
    muteByName(adminId, name, ms, off) {
      const want = String(name || '').toLowerCase();
      for (const t of tables.values()) {
        const seat = t.seats.find((s) => s && s.name.toLowerCase() === want);
        if (!seat) continue;
        if (seat.userId === adminId) throw new GameError('Kendini susturamazsın.');
        if (seat.admin) throw new GameError('Bir admini susturamazsın.');
        if (off) {
          muted.delete(seat.userId);
          t.systemChat(seat.name + ' adlı oyuncunun susturması kaldırıldı.');
        } else {
          muted.set(seat.userId, Date.now() + ms);
          t.systemChat(seat.name + ' sohbette ' + Math.round(ms / 60000) + ' dakika susturuldu.');
        }
        return { name: seat.name, table: t.id };
      }
      return null;
    },
    bet: (userId, amount) => tableFor(userId).bet(userId, amount),
    act: (userId, kind) => tableFor(userId).act(userId, kind),
    insure: (userId, take) => tableFor(userId).insure(userId, take),
    command: (userId, body) => tableFor(userId).command(userId, body),
    chat: (userId, text) => {
      const until = muted.get(userId);
      if (until && until > Date.now()) {
        throw new GameError('Sohbette susturuldun. ' + Math.ceil((until - Date.now()) / 1000) + ' sn sonra yazabilirsin.');
      }
      muted.delete(userId);
      return tableFor(userId).sendChat(userId, text);
    },
    subscribe: (userId, res) => tableFor(userId).subscribe(userId, res),
    view: (userId) => tableFor(userId).view(userId),
    shutdown() {
      clearInterval(hb);
      tables.forEach((t) => t.shutdown());
    },
  };
}

module.exports = { createOnlineManager, Table, DEFAULT_TIMING, MAX_SEATS };
