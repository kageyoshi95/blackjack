// Online masa testleri (gerçek zamanlayıcılarla ama çok kısa sürelerle). Çalıştır: node --test
const test = require('node:test');
const assert = require('node:assert');
const BJ = require('../public/js/engine.js');
const { createOnlineManager } = require('../server/table.js');
const { makeBackend } = require('./helpers/backends.js');

const FAST = { betMs: 3000, turnMs: 250, dealMs: 30, dealerStepMs: 15, resultMs: 120, startDelayMs: 15, insuranceMs: 120, graceMs: 40 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, label, timeout = 3000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (fn()) return;
    await sleep(5);
  }
  throw new Error('zaman aşımı: ' + (label || fn.toString()));
}

// Deste: kartlar verilen sırada dağıtılır. Sıra: her oyuncunun 1. kartı, krupiye 1, oyuncuların 2. kartı, krupiye 2, sonra çekilenler
async function setup(ranks, timing) {
  const backend = makeBackend();
  const store = backend.store;
  await store.init();
  let id = 1;
  const cards = ranks.map((r) => ({ rank: r, suit: '♠', id: id++ }));
  const mgr = createOnlineManager({
    store,
    timing: Object.assign({}, FAST, timing || {}),
    shoeFactory: () => BJ.stackedShoe(cards),
    tableCount: 2,
  });
  const users = {};
  const addUser = async (name, chips = 1000) => {
    users[name] = await store.createUser({ username: name, passSalt: 'x', passHash: 'x', chips });
    return users[name];
  };
  const chips = async (name) => (await store.findUserById(users[name])).chips;
  const stats = async (name) => {
    const u = await store.findUserById(users[name]);
    return { played: u.played, won: u.won, lost: u.lost, draw: u.draw };
  };
  // Sahte SSE bağlantısı: yazılanları toplar
  const connect = (name) => {
    const handlers = {};
    const res = {
      writes: [],
      write(s) {
        this.writes.push(s);
        return true;
      },
      end() {},
      on(ev, fn) {
        handlers[ev] = fn;
      },
      close() {
        handlers.close && handlers.close();
      },
    };
    mgr.subscribe(users[name], res);
    return res;
  };
  const join = async (name, table = 't1') => mgr.join(await store.findUserById(users[name]), table);
  // Sunucu çöktü: masalar gider, veritabanı kalır. Sonra başka bir sunucu açılıp ölü emanetleri tarar.
  const crashAndRecover = async () => {
    mgr.shutdown();
    const next = backend.another();
    await sleep(backend.staleMs + 60);
    return next.sweepOrphans(backend.staleMs);
  };
  const finish = async () => {
    mgr.shutdown();
    await backend.close();
  };
  return { mgr, store, backend, addUser, chips, stats, connect, join, users, crashAndRecover, finish };
}

const view = (t, name) => t.mgr.view(t.users[name]);

test('bahis anında jetondan düşer; çifte bahis, kötü bahis, yanlış faz reddedilir', async () => {
  const t = await setup(['10', '10', '9', '7']);
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await assert.rejects(async () => t.mgr.bet(t.users.ali, 5), /Geçersiz bahis/);
  await assert.rejects(async () => t.mgr.bet(t.users.ali, 10.5), /Geçersiz bahis/);
  await assert.rejects(async () => t.mgr.bet(t.users.ali, 5000), /Yeterli jeton/);
  await assert.rejects(async () => t.mgr.act(t.users.ali, 'hit'), /Sıra sende değil/);
  await t.mgr.bet(t.users.ali, 100);
  assert.strictEqual(await t.chips('ali'), 900);
  await assert.rejects(async () => t.mgr.bet(t.users.ali, 100), /zaten bahis/);
  await t.finish();
});

test('iki oyuncu: sırayla oynanır, ödemeler ve istatistikler doğru', async () => {
  // ali: 10+9=19, veli: 10+6=16, krupiye: 10+7=17. veli hit -> 10 (bust)
  const t = await setup(['10', '10', '10', '9', '6', '7', '10']);
  await t.addUser('ali');
  await t.addUser('veli');
  await t.join('ali');
  await t.join('veli');
  t.connect('ali');
  t.connect('veli');
  await t.mgr.bet(t.users.ali, 100);
  assert.strictEqual(view(t, 'ali').phase, 'betting', 'veli bahis yapmadan başlamaz');
  await t.mgr.bet(t.users.veli, 50);

  await until(() => view(t, 'ali').phase === 'playing', 'playing');
  let v = view(t, 'ali');
  assert.strictEqual(v.turnSeat, 0);
  assert.deepStrictEqual(v.dealer[1], { id: v.dealer[1].id, hidden: true }, 'kapalı kart gizli');
  assert.strictEqual(v.dealer[1].rank, undefined);
  assert.strictEqual(v.seats[1].hands[0].cards.length, 2, 'diğer oyuncunun kartları görünür');

  // sırası olmayan hamle yapamaz
  await assert.rejects(async () => t.mgr.act(t.users.veli, 'stand'), /Sıra sende değil/);
  await t.mgr.act(t.users.ali, 'stand');
  v = view(t, 'veli');
  assert.strictEqual(v.turnSeat, 1);
  assert.strictEqual(v.you.actions.hit, true);
  assert.strictEqual(view(t, 'ali').you.actions.hit, false);
  await t.mgr.act(t.users.veli, 'hit'); // bust

  await until(() => view(t, 'ali').phase === 'results', 'results');
  v = view(t, 'ali');
  assert.strictEqual(v.dealerHidden, false);
  assert.strictEqual(v.dealer.length, 2, 'krupiye 17 ile durdu');
  assert.strictEqual(v.seats[0].hands[0].result, 'win');
  assert.strictEqual(v.seats[1].hands[0].result, 'bust');
  // tek kazanan (ali) olduğu için veli'nin 50'lik kaybı da ali'ye geçer
  assert.strictEqual(await t.chips('ali'), 1150); // 900 + 200 + 50
  assert.strictEqual(await t.chips('veli'), 950); // 950 + 0
  assert.strictEqual(v.seats[0].bonus, 50);
  assert.strictEqual(v.seats[0].net, 150);
  assert.deepStrictEqual(await t.stats('ali'), { played: 1, won: 1, lost: 0, draw: 0 });
  assert.deepStrictEqual(await t.stats('veli'), { played: 1, won: 0, lost: 1, draw: 0 });

  // sonuç ekranından sonra yeni bahis turu başlar
  await until(() => view(t, 'ali').phase === 'betting' && view(t, 'ali').round === 2, 'yeni tur');
  assert.strictEqual(view(t, 'ali').seats[0].hands.length, 0);
  await t.finish();
});

test('süre dolunca bahis yapmayan tura katılmaz, yapan oynar', async () => {
  const t = await setup(['10', '10', '9', '7'], { betMs: 120 });
  await t.addUser('ali');
  await t.addUser('veli');
  await t.join('ali');
  await t.join('veli');
  t.connect('ali');
  t.connect('veli');
  await t.mgr.bet(t.users.ali, 100);
  await until(() => view(t, 'ali').phase === 'playing', 'playing');
  const v = view(t, 'ali');
  assert.strictEqual(v.seats[0].hands.length, 1);
  assert.strictEqual(v.seats[1].hands.length, 0, 'veli izliyor');
  assert.strictEqual(await t.chips('veli'), 1000);
  await t.finish();
});

test('hamle süresi dolunca otomatik stand', async () => {
  const t = await setup(['10', '10', '9', '7'], { turnMs: 60 });
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.mgr.bet(t.users.ali, 100);
  await until(() => view(t, 'ali').phase === 'results', 'results (otomatik stand)');
  const v = view(t, 'ali');
  assert.strictEqual(v.seats[0].hands[0].result, 'win'); // 19 > 17
  assert.strictEqual(await t.chips('ali'), 1100);
  await t.finish();
});

test('krupiye blackjack: kimse oynamaz, blackjackli oyuncu berabere kalır', async () => {
  // ali: 10+9=19, veli: A+K=BJ, krupiye: A+K=BJ
  const t = await setup(['10', 'A', 'A', '9', 'K', 'K']);
  await t.addUser('ali');
  await t.addUser('veli');
  await t.join('ali');
  await t.join('veli');
  t.connect('ali');
  t.connect('veli');
  await t.mgr.bet(t.users.ali, 100);
  await t.mgr.bet(t.users.veli, 100);
  await until(() => view(t, 'ali').phase === 'results', 'results');
  const v = view(t, 'ali');
  assert.strictEqual(v.seats[0].hands[0].result, 'lose');
  assert.strictEqual(v.seats[1].hands[0].result, 'push');
  assert.strictEqual(await t.chips('ali'), 900);
  assert.strictEqual(await t.chips('veli'), 1000);
  assert.deepStrictEqual(await t.stats('veli'), { played: 1, won: 0, lost: 0, draw: 1 });
  await t.finish();
});

test('oyuncu blackjack: 3:2 öder, hamle sırası beklemez', async () => {
  // ali: A+K=BJ, veli: 10+8=18, krupiye 10+7=17
  const t = await setup(['A', '10', '10', 'K', '8', '7']);
  await t.addUser('ali');
  await t.addUser('veli');
  await t.join('ali');
  await t.join('veli');
  t.connect('ali');
  t.connect('veli');
  await t.mgr.bet(t.users.ali, 100);
  await t.mgr.bet(t.users.veli, 100);
  await until(() => view(t, 'ali').phase === 'playing', 'playing');
  assert.strictEqual(view(t, 'ali').turnSeat, 1, 'blackjackli oyuncu atlanır');
  await t.mgr.act(t.users.veli, 'stand');
  await until(() => view(t, 'ali').phase === 'results', 'results');
  assert.strictEqual(await t.chips('ali'), 1150); // 900 + 250
  assert.strictEqual(await t.chips('veli'), 1100);
  await t.finish();
});

test('double: bahis katlanır, tek kart, ödeme doğru', async () => {
  // ali: 5+6=11, krupiye 10+7=17, double -> 10 = 21
  const t = await setup(['5', '10', '6', '7', '10']);
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.mgr.bet(t.users.ali, 100);
  await until(() => view(t, 'ali').phase === 'playing', 'playing');
  assert.strictEqual(view(t, 'ali').you.actions.double, true);
  await t.mgr.act(t.users.ali, 'double');
  assert.strictEqual(await t.chips('ali'), 800);
  await until(() => view(t, 'ali').phase === 'results', 'results');
  assert.strictEqual(await t.chips('ali'), 1200); // 800 + 400
  assert.strictEqual(view(t, 'ali').seats[0].net, 200);
  await t.finish();
});

test('jetonu yetmeyen oyuncu double ve split yapamaz', async () => {
  // ali 8+8, krupiye 10+7. ali'nin 120 jetonu var, 100 bahis -> 20 kaldı
  const t = await setup(['8', '10', '8', '7', '5', '5']);
  await t.addUser('ali', 120);
  await t.join('ali');
  t.connect('ali');
  await t.mgr.bet(t.users.ali, 100);
  await until(() => view(t, 'ali').phase === 'playing', 'playing');
  const a = view(t, 'ali').you.actions;
  assert.strictEqual(a.double, false);
  assert.strictEqual(a.split, false);
  await assert.rejects(async () => t.mgr.act(t.users.ali, 'split'), /yapılamaz/);
  await t.finish();
});

test('split: iki el, iki bahis, ikisi de ayrı ödenir', async () => {
  // ali 8+8 -> split: 1. ele 3 (11), 2. ele 2 (10); krupiye 10+7=17
  // hit: 1. el +10 = 21 (otomatik biter), 2. el +10 = 20 (otomatik biter değil: 20 <21) -> stand
  const t = await setup(['8', '10', '8', '7', '3', '2', '10', '10']);
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.mgr.bet(t.users.ali, 100);
  await until(() => view(t, 'ali').phase === 'playing', 'playing');
  await t.mgr.act(t.users.ali, 'split');
  assert.strictEqual(await t.chips('ali'), 800);
  assert.strictEqual(view(t, 'ali').seats[0].hands.length, 2);
  await t.mgr.act(t.users.ali, 'hit'); // 1. el 21, otomatik biter
  await t.mgr.act(t.users.ali, 'hit'); // 2. el 20
  await t.mgr.act(t.users.ali, 'stand');
  await until(() => view(t, 'ali').phase === 'results', 'results');
  const v = view(t, 'ali');
  assert.strictEqual(v.seats[0].hands[0].result, 'win');
  assert.strictEqual(v.seats[0].hands[1].result, 'win');
  assert.strictEqual(await t.chips('ali'), 1200);
  assert.deepStrictEqual(await t.stats('ali'), { played: 1, won: 1, lost: 0, draw: 0 });
  await t.finish();
});

test('bahis sırasında ayrılan bahsini geri alır', async () => {
  const t = await setup(['10', '10', '9', '7']);
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.mgr.bet(t.users.ali, 100);
  assert.strictEqual(await t.chips('ali'), 900);
  await t.mgr.leave(t.users.ali);
  assert.strictEqual(await t.chips('ali'), 1000);
  assert.strictEqual(t.mgr.tableOf(t.users.ali), null);
  assert.strictEqual(t.mgr.list()[0].players, 0);
  await t.finish();
});

test('tur sırasında ayrılan: eller otomatik durur, ödeme yine yapılır, koltuk boşalır', async () => {
  // ali (ayrılacak) 10+9=19, veli 10+8=18, krupiye 10+7=17
  const t = await setup(['10', '10', '10', '9', '8', '7']);
  await t.addUser('ali');
  await t.addUser('veli');
  await t.join('ali');
  await t.join('veli');
  t.connect('ali');
  t.connect('veli');
  await t.mgr.bet(t.users.ali, 100);
  await t.mgr.bet(t.users.veli, 100);
  await until(() => view(t, 'veli').phase === 'playing', 'playing');
  assert.strictEqual(view(t, 'veli').turnSeat, 0);
  await t.mgr.leave(t.users.ali); // sırası geldiğinde ayrıldı
  assert.strictEqual(view(t, 'veli').turnSeat, 1, 'sıra veliye geçti');
  await t.mgr.act(t.users.veli, 'stand');
  await until(() => view(t, 'veli').phase === 'results', 'results');
  assert.strictEqual(await t.chips('ali'), 1100, 'ayrılan oyuncunun kazancı yine de yatar');
  await until(() => view(t, 'veli').phase === 'betting', 'yeni tur');
  assert.strictEqual(view(t, 'veli').seats[0], null, 'koltuk boşaldı');
  await t.finish();
});

test('masa 5 kişiyle dolar, 6. kişi giremez; başka masaya geçince eskisinden çıkar', async () => {
  const t = await setup(['10', '10', '9', '7']);
  for (let i = 1; i <= 6; i++) await t.addUser('p' + i);
  for (let i = 1; i <= 5; i++) await t.join('p' + i);
  await assert.rejects(async () => t.join('p6'), /Masa dolu/);
  assert.strictEqual(t.mgr.list()[0].players, 5);
  await t.mgr.join(await t.store.findUserById(t.users.p1), 't2');
  assert.strictEqual(t.mgr.tableOf(t.users.p1), 't2');
  assert.strictEqual(t.mgr.list()[0].players, 4);
  await t.join('p6');
  assert.strictEqual(t.mgr.list()[0].players, 5);
  await t.finish();
});

test('yayın (SSE) olayları gelir ve başkasının kapalı kartını sızdırmaz', async () => {
  const t = await setup(['10', '10', '9', '7']);
  await t.addUser('ali');
  await t.join('ali');
  const res = t.connect('ali');
  await t.mgr.bet(t.users.ali, 100);
  await until(() => view(t, 'ali').phase === 'playing', 'playing');
  const all = res.writes.join('');
  assert.match(all, /event: state/);
  const states = res.writes
    .filter((w) => w.startsWith('event: state'))
    .map((w) => JSON.parse(w.split('data: ')[1]));
  const last = states[states.length - 1];
  assert.strictEqual(last.table.dealerHidden, true);
  assert.strictEqual(last.table.dealer[1].rank, undefined);
  // dealing/playing sırasında hiçbir yayında kapalı kartın değeri yok
  for (const s of states) {
    if (s.table.dealerHidden) assert.strictEqual(s.table.dealer[1] && s.table.dealer[1].rank, undefined);
  }
  await t.finish();
});

// ---------- Bahis emaneti (sunucu yeniden başlarsa iade) ----------

test('emanet: tur ortasında sunucu kapanırsa bahisler (double dahil) iade edilir, iki kez iade edilmez', async () => {
  // ali 5+6=11 (double yapacak), veli 10+8, krupiye 10+7
  const t = await setup(['5', '10', '10', '6', '8', '7', '10']);
  await t.addUser('ali');
  await t.addUser('veli');
  await t.join('ali');
  await t.join('veli');
  t.connect('ali');
  t.connect('veli');
  await t.mgr.bet(t.users.ali, 100);
  await t.mgr.bet(t.users.veli, 50);
  await until(() => view(t, 'ali').phase === 'playing', 'playing');
  await t.mgr.act(t.users.ali, 'double');
  assert.strictEqual(await t.chips('ali'), 800, 'bahis + double düşüldü');
  assert.strictEqual(await t.chips('veli'), 950);

  // "Sunucu çöktü": masalar bellekten gitti, veritabanı kaldı; başka bir sunucu açılınca iade eder
  const r = await t.crashAndRecover();
  assert.strictEqual(r.refunded, 2);
  assert.strictEqual(await t.chips('ali'), 1000);
  assert.strictEqual(await t.chips('veli'), 1000);
  const again = await t.backend.another().sweepOrphans(t.backend.staleMs);
  assert.strictEqual(again.refunded, 0, 'ikinci açılışta tekrar iade yok');
  assert.strictEqual(await t.chips('ali'), 1000);
  assert.deepStrictEqual(await t.stats('ali'), { played: 0, won: 0, lost: 0, draw: 0 }, 'yarım tur istatistiğe yazılmaz');
  await t.backend.close();
});

test('emanet: sonuçlanan turdan sonra emanet kalmaz, kazanç bir kez yatar', async () => {
  const t = await setup(['10', '10', '9', '7']);
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.mgr.bet(t.users.ali, 100);
  await until(() => view(t, 'ali').phase === 'playing', 'playing');
  await t.mgr.act(t.users.ali, 'stand');
  await until(() => view(t, 'ali').phase === 'results', 'results');
  assert.strictEqual(await t.chips('ali'), 1100);
  const r = await t.crashAndRecover();
  assert.strictEqual(r.refunded, 0);
  assert.strictEqual(await t.chips('ali'), 1100, 'tamamlanmış tur yüzünden fazladan iade olmaz');
  await t.backend.close();
});

test('emanet: bahis aşamasında masadan ayrılan bahsini geri alır, emanet temizlenir', async () => {
  const t = await setup(['10', '10', '9', '7']);
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.mgr.bet(t.users.ali, 100);
  assert.strictEqual(await t.chips('ali'), 900);
  await t.mgr.leave(t.users.ali);
  assert.strictEqual(await t.chips('ali'), 1000);
  const r = await t.crashAndRecover();
  assert.strictEqual(r.refunded, 0, 'emanet zaten temizlendi, çifte iade yok');
  assert.strictEqual(await t.chips('ali'), 1000);
  await t.backend.close();
});

test('emanet: bahis aşamasında (tur başlamadan) sunucu kapanırsa da iade edilir', async () => {
  const t = await setup(['10', '10', '9', '7']);
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.mgr.bet(t.users.ali, 100);
  const r = await t.crashAndRecover();
  assert.strictEqual(r.refunded, 1);
  assert.strictEqual(await t.chips('ali'), 1000);
  await t.backend.close();
});

test('düzgün kapanış: refundOwn bahisleri hemen iade eder (bekleme gerekmez)', async () => {
  const t = await setup(['10', '10', '9', '7']);
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.mgr.bet(t.users.ali, 100);
  t.mgr.shutdown();
  assert.strictEqual(await t.store.refundOwn(), 1);
  assert.strictEqual(await t.chips('ali'), 1000);
  await t.backend.close();
});

test('sohbet: masadakilere gider, geçmiş yeni gelene verilir, sınırlar uygulanır', async () => {
  const t = await setup(['10', '10', '9', '7']);
  await t.addUser('ali');
  await t.addUser('veli');
  await t.addUser('disarida');
  await t.join('ali');
  const resA = t.connect('ali');
  await t.join('veli');
  const resV = t.connect('veli');

  t.mgr.chat(t.users.ali, '  merhaba   herkese ');
  const last = (res) => {
    const w = res.writes.filter((x) => x.startsWith('event: chat\n'));
    return JSON.parse(w[w.length - 1].split('data: ')[1]);
  };
  assert.deepStrictEqual([last(resA).name, last(resA).text], ['ali', 'merhaba herkese']);
  assert.strictEqual(last(resV).text, 'merhaba herkese');

  // geçmiş: sonradan bağlanan görür
  const late = t.connect('veli');
  const hist = JSON.parse(late.writes.find((x) => x.startsWith('event: chatlog')).split('data: ')[1]);
  assert.strictEqual(hist.length, 1);

  await assert.rejects(async () => t.mgr.chat(t.users.ali, 'hemen'), /hızlı/);
  await assert.rejects(async () => t.mgr.chat(t.users.veli, '   '), /boş/);
  await assert.rejects(async () => t.mgr.chat(t.users.veli, 'x'.repeat(201)), /en fazla/);
  await assert.rejects(async () => t.mgr.chat(t.users.veli, 42), /Geçersiz/);
  await assert.rejects(async () => t.mgr.chat(t.users.disarida, 'selam'), /masada değilsin/);
  await t.finish();
});

test('sohbet: masa boşalınca sıfırlanır, yeni gelen eski mesajları görmez', async () => {
  const t = await setup(['10', '10', '9', '7']);
  await t.addUser('ali');
  await t.addUser('veli');
  await t.join('ali');
  t.connect('ali');
  t.mgr.chat(t.users.ali, 'eski mesaj');
  await t.mgr.leave(t.users.ali); // masa boşaldı

  await t.join('veli');
  const res = t.connect('veli');
  const hist = JSON.parse(res.writes.find((x) => x.startsWith('event: chatlog')).split('data: ')[1]);
  assert.strictEqual(hist.length, 0);
  await t.finish();
});

// ---- Sigorta ----
// Sıra: ali1, krupiye(açık), ali2, krupiye(kapalı), sonra çekilenler
test('sigorta: As açıkken sorulur; alan oyuncu krupiye blackjack yapınca 2:1 kazanır, almayan kaybeder', async () => {
  // ali: 9+8, veli: 10+9, krupiye: A+K (blackjack)
  const t = await setup(['9', '10', 'A', '8', '9', 'K']);
  await t.addUser('ali');
  await t.addUser('veli');
  await t.join('ali');
  await t.join('veli');
  t.connect('ali');
  t.connect('veli');
  await t.mgr.bet(t.users.ali, 100);
  await t.mgr.bet(t.users.veli, 100);
  await until(() => view(t, 'ali').phase === 'insurance', 'insurance');
  const v = view(t, 'ali');
  assert.strictEqual(v.you.canInsure, true);
  assert.strictEqual(v.you.insuranceCost, 50);
  assert.strictEqual(v.dealer[1].hidden, true, 'kapalı kart sigorta sırasında gizli');
  await assert.rejects(async () => t.mgr.act(t.users.ali, 'hit'), /Sıra sende değil/);

  await t.mgr.insure(t.users.ali, true);
  assert.strictEqual(await t.chips('ali'), 850, 'sigorta anında düşer');
  await assert.rejects(async () => t.mgr.insure(t.users.ali, false), /zaten/);
  await t.mgr.insure(t.users.veli, false); // herkes karar verdi, süre beklenmez

  await until(() => view(t, 'ali').phase === 'results', 'results');
  assert.strictEqual(await t.chips('ali'), 1000); // -100 el, +100 sigorta
  assert.strictEqual(await t.chips('veli'), 900);
  assert.deepStrictEqual(await t.stats('ali'), { played: 1, won: 0, lost: 0, draw: 1 });
  assert.deepStrictEqual(await t.stats('veli'), { played: 1, won: 0, lost: 1, draw: 0 });
  await t.finish();
});

test('sigorta: krupiyede blackjack yoksa sigorta kaybolur ve tur normal devam eder', async () => {
  // ali: K+Q = 20, krupiye: A+6 = 17
  const t = await setup(['K', 'A', 'Q', '6']);
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.mgr.bet(t.users.ali, 100);
  await until(() => view(t, 'ali').phase === 'insurance', 'insurance');
  await t.mgr.insure(t.users.ali, true);
  await until(() => view(t, 'ali').phase === 'playing', 'playing');
  await t.mgr.act(t.users.ali, 'stand');
  await until(() => view(t, 'ali').phase === 'results', 'results');
  assert.strictEqual(await t.chips('ali'), 1050); // 1000 - 100 - 50 + 200
  assert.strictEqual(view(t, 'ali').seats[0].net, 50);
  await t.finish();
});

test('sigorta: süre dolunca karar verilmeyenler "hayır" sayılır', async () => {
  const t = await setup(['K', 'A', 'Q', '6']);
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.mgr.bet(t.users.ali, 100);
  await until(() => view(t, 'ali').phase === 'insurance', 'insurance');
  await until(() => view(t, 'ali').phase === 'playing', 'playing');
  assert.strictEqual(await t.chips('ali'), 900);
  await t.finish();
});

test('sigorta: jetonu yetmeyen oyuncuya sorulmaz; masadan ayrılan sigortada beklenmez', async () => {
  const t = await setup(['K', '9', 'A', 'Q', '9', '6']);
  await t.addUser('ali', 120); // bahis 100 -> 20 kalır, sigorta 50
  await t.addUser('veli');
  await t.join('ali');
  await t.join('veli');
  t.connect('ali');
  t.connect('veli');
  await t.mgr.bet(t.users.ali, 100);
  await t.mgr.bet(t.users.veli, 100);
  await until(() => view(t, 'ali').phase === 'insurance', 'insurance');
  assert.strictEqual(view(t, 'ali').you.canInsure, false);
  await assert.rejects(async () => t.mgr.insure(t.users.ali, true), /zaten/);
  await t.mgr.leave(t.users.veli); // ayrılınca onun kararı "hayır" sayılır
  await until(() => view(t, 'ali').phase !== 'insurance', 'insurance bitti');
  await t.finish();
});

test('sigorta: As yoksa sigorta fazı hiç olmaz', async () => {
  const t = await setup(['10', '10', '9', '7']);
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.mgr.bet(t.users.ali, 100);
  await until(() => view(t, 'ali').phase === 'playing', 'playing');
  await assert.rejects(async () => t.mgr.insure(t.users.ali, true), /yapılamaz/);
  await t.finish();
});

test('sigorta: tur ortasında sunucu çökerse bahis ve sigorta jetonu iade edilir', async () => {
  const t = await setup(['K', 'A', 'Q', '6']);
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.mgr.bet(t.users.ali, 100);
  await until(() => view(t, 'ali').phase === 'insurance', 'insurance');
  await t.mgr.insure(t.users.ali, true);
  await until(() => view(t, 'ali').phase === 'playing', 'playing');
  assert.strictEqual(await t.chips('ali'), 850);
  const r = await t.crashAndRecover();
  assert.strictEqual(r.refunded, 1);
  assert.strictEqual(await t.chips('ali'), 1000);
  await t.backend.close();
});

test('tek kazanan: kaybedenlerin bahisleri kazanana geçer', async () => {
  // ali 10+9=19 (stand), veli 10+6=16 (stand), krupiye 10+7=17 -> yalnız ali kazanır
  const t = await setup(['10', '10', '10', '9', '6', '7']);
  await t.addUser('ali');
  await t.addUser('veli');
  await t.join('ali');
  await t.join('veli');
  t.connect('ali');
  t.connect('veli');
  await t.mgr.bet(t.users.ali, 100);
  await t.mgr.bet(t.users.veli, 50);
  await until(() => view(t, 'ali').phase === 'playing', 'playing');
  await t.mgr.act(t.users.ali, 'stand');
  await t.mgr.act(t.users.veli, 'stand');
  await until(() => view(t, 'ali').phase === 'results', 'results');
  const v = view(t, 'ali');
  assert.strictEqual(v.seats[0].bonus, 50);
  assert.strictEqual(v.seats[1].bonus, 0);
  assert.strictEqual(await t.chips('ali'), 1150);
  assert.strictEqual(await t.chips('veli'), 950);
  await t.finish();
});

test('iki kazanan varsa herkes kendi payını alır (bonus yok)', async () => {
  // ali 10+9=19, veli 10+8=18, krupiye 10+7=17 -> ikisi de kazanır
  const t = await setup(['10', '10', '10', '9', '8', '7']);
  await t.addUser('ali');
  await t.addUser('veli');
  await t.join('ali');
  await t.join('veli');
  t.connect('ali');
  t.connect('veli');
  await t.mgr.bet(t.users.ali, 100);
  await t.mgr.bet(t.users.veli, 50);
  await until(() => view(t, 'ali').phase === 'playing', 'playing');
  await t.mgr.act(t.users.ali, 'stand');
  await t.mgr.act(t.users.veli, 'stand');
  await until(() => view(t, 'ali').phase === 'results', 'results');
  assert.strictEqual(view(t, 'ali').seats[0].bonus, 0);
  assert.strictEqual(await t.chips('ali'), 1100);
  assert.strictEqual(await t.chips('veli'), 1050);
  await t.finish();
});

// ---------- Admin ----------

test('admin dolu masaya girer (fazladan koltuk), çıkınca koltuk kapanır; normal oyuncu giremez', async () => {
  const t = await setup(['10', '10', '9', '7']);
  for (const n of ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']) await t.addUser(n);
  await t.addUser('boss');
  await t.store.setAdmin(t.users.boss, true);
  for (const n of ['u1', 'u2', 'u3', 'u4', 'u5']) await t.join(n);
  await assert.rejects(t.join('u6'), /Masa dolu/);

  await t.join('boss');
  t.connect('boss');
  let v = view(t, 'boss');
  assert.strictEqual(v.seats.length, 6, 'admin için 6. koltuk açıldı');
  assert.strictEqual(v.seats[5].admin, true);
  assert.strictEqual(v.seats[5].you, true);
  assert.strictEqual(v.seats[0].admin, false);
  assert.strictEqual(t.mgr.list().find((x) => x.id === 't1').players, 6);
  await assert.rejects(t.join('u6'), /Masa dolu/, 'admin varken de normal oyuncu giremez');

  await t.mgr.leave(t.users.boss);
  assert.strictEqual(t.mgr.get('t1').seats.length, 5, 'fazladan koltuk kapandı');
  await t.join('u6').then(
    () => assert.fail('masa hâlâ dolu olmalı'),
    (e) => assert.match(e.message, /Masa dolu/)
  );
  await t.finish();
});

test('admin oyuncuyu atar: koltuk boşalır, 2 dk geri giremez; admin atılamaz, kendini atamaz', async () => {
  const t = await setup(['10', '10', '9', '7']);
  await t.addUser('ali');
  await t.addUser('boss');
  await t.addUser('boss2');
  await t.store.setAdmin(t.users.boss, true);
  await t.store.setAdmin(t.users.boss2, true);
  await t.join('ali');
  const res = t.connect('ali');
  await t.join('boss');
  await t.join('boss2');

  await assert.rejects(t.mgr.kickByName(t.users.boss, 'boss', 1000), /Kendini/);
  await assert.rejects(t.mgr.kickByName(t.users.boss, 'BOSS2', 1000), /admin/);
  assert.strictEqual(await t.mgr.kickByName(t.users.boss, 'yok', 1000), null);

  const r = await t.mgr.kickByName(t.users.boss, 'ALI', 150);
  assert.deepStrictEqual(r, { name: 'ali', table: 't1' });
  assert.strictEqual(t.mgr.tableOf(t.users.ali), null);
  assert.ok(res.writes.some((w) => w.startsWith('event: kicked')), 'atılana haber gitti');
  await assert.rejects(t.join('ali'), /Admin seni masadan attı/);
  await sleep(180);
  await t.join('ali'); // süre doldu
  assert.strictEqual(t.mgr.tableOf(t.users.ali), 't1');
  await t.finish();
});

test('rulet masasına da admin dolu olsa girer', async () => {
  const t = await setup(['10', '10', '9', '7']);
  await t.addUser('boss');
  await t.store.setAdmin(t.users.boss, true);
  for (let i = 0; i < 12; i++) {
    await t.addUser('p' + i);
    await t.join('p' + i, 'r1');
  }
  await t.addUser('extra');
  await assert.rejects(t.join('extra', 'r1'), /Masa dolu/);
  await t.join('boss', 'r1');
  assert.strictEqual(t.mgr.tableOf(t.users.boss), 'r1');
  assert.strictEqual(t.mgr.get('r1').playerCount(), 13);
  await t.mgr.leave(t.users.boss);
  assert.strictEqual(t.mgr.get('r1').seats.length, 12);
  await t.finish();
});

// ---------- Jackpot ----------

test('jackpot: kaybeden bahislerden %3 havuza girer, küsurat kaybolmaz; kazanan yoksa havuz büyür', async () => {
  // ali 10+8=18 stand, krupiye 10+9=19: ali 100 kaybeder -> ev kazancı 100 -> havuza 3
  const t = await setup(['10', '10', '8', '9']);
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.mgr.bet(t.users.ali, 100);
  await until(() => view(t, 'ali').phase === 'playing', 'playing');
  await t.mgr.act(t.users.ali, 'stand');
  await until(() => view(t, 'ali').phase === 'results', 'results');
  assert.strictEqual(t.mgr.jackpotPool(), 1003);
  assert.strictEqual(view(t, 'ali').jackpot.pool, 1003, 'havuz masa durumunda da görünür');
  // küsurat: 10 jetonluk ev kazancı 0.3 eder; art arda biriktirilince toplanır
  const { createJackpot } = require('../server/jackpot.js');
  const jp = createJackpot(t.store);
  await jp.load();
  const before = jp.pool;
  let added = 0;
  for (let i = 0; i < 10; i++) added += await jp.rake(10);
  assert.strictEqual(added, 3, '10 kez 10 jetonun %3 = 3 jeton');
  assert.strictEqual(jp.pool, before + 3);
  await t.finish();
});

test('jackpot: birden fazla kazanan havuzu eşit böler, kalan ilk kazanana gider (tek işlemde)', async () => {
  const t = await setup(['10']);
  await t.addUser('a', 0);
  await t.addUser('b', 0);
  await t.addUser('c', 0);
  await t.store.jackpotGet(1000);
  await t.store.jackpotAdd(1, 1000); // havuz 1001
  const r = await t.store.jackpotPay([t.users.a, t.users.b, t.users.c], 1000);
  assert.deepStrictEqual(r, { amount: 1001, each: 333, pool: 1000 });
  assert.strictEqual(await t.chips('a'), 335, '333 + kalan 2');
  assert.strictEqual(await t.chips('b'), 333);
  assert.strictEqual(await t.chips('c'), 333);
  assert.strictEqual(await t.store.jackpotGet(1000), 1000);
  await t.finish();
});

test('admin sohbette susturur: yazamaz, masada kalır, 2 dk sonra/kaldırınca yazar; admin ve kendini susturamaz', async () => {
  const t = await setup(['10', '10', '9', '7']);
  await t.addUser('ali');
  await t.addUser('boss');
  await t.addUser('boss2');
  await t.store.setAdmin(t.users.boss, true);
  await t.store.setAdmin(t.users.boss2, true);
  await t.join('ali');
  await t.join('boss');
  await t.join('boss2');
  const ali = t.connect('ali');
  assert.ok(await t.mgr.chat(t.users.ali, 'selam'));

  const r = t.mgr.muteByName(t.users.boss, 'ALI', 120000, false);
  assert.strictEqual(r.name, 'ali');
  await assert.rejects(async () => t.mgr.chat(t.users.ali, 'tekrar'), /susturuldun/i);
  assert.ok(t.mgr.get('t1').seats.some((s) => s && s.name === 'ali'), 'masada kalır');
  assert.ok(ali.writes.some((w) => w.includes('susturuldu')), 'sistem mesajı yayınlandı');
  assert.throws(() => t.mgr.muteByName(t.users.boss, 'boss', 1000, false), /Kendini/);
  assert.throws(() => t.mgr.muteByName(t.users.boss, 'boss2', 1000, false), /admin/i);
  assert.strictEqual(t.mgr.muteByName(t.users.boss, 'yok', 1000, false), null);

  t.mgr.muteByName(t.users.boss, 'ali', 0, true);
  await new Promise((r) => setTimeout(r, 900));
  assert.ok(await t.mgr.chat(t.users.ali, 'geri geldim'));
  await t.finish();
});
