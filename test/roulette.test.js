// Rulet testleri. Çalıştır: node --test   (Postgres için: BJ_TEST_DB=pg node --test)
const test = require('node:test');
const assert = require('node:assert');
const { createOnlineManager } = require('../server/table.js');
const R = require('../server/roulette.js');
const { makeBackend } = require('./helpers/backends.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FAST = { rouletteBetMs: 150, spinMs: 80, rouletteResultMs: 100, graceMs: 40 };

async function until(fn, label, timeout = 3000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (fn()) return;
    await sleep(5);
  }
  throw new Error('zaman aşımı: ' + (label || fn.toString()));
}

async function setup(rng, timing) {
  const backend = makeBackend();
  const store = backend.store;
  await store.init();
  const mgr = createOnlineManager({
    store,
    timing: Object.assign({}, FAST, timing || {}),
    tableCount: 1,
    rouletteCount: 1,
    rng,
  });
  const users = {};
  const addUser = async (name, chips = 1000) => {
    users[name] = await store.createUser({ username: name, passSalt: 'x', passHash: 'x', chips });
  };
  const chips = async (name) => (await store.findUserById(users[name])).chips;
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
    };
    mgr.subscribe(users[name], res);
    return res;
  };
  const join = async (name, table = 'r1') => mgr.join(await store.findUserById(users[name]), table);
  const bet = (name, type, value, amount) => mgr.command(users[name], { action: 'bet', type, value, amount });
  const view = (name) => mgr.view(users[name]);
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
  return { mgr, store, backend, addUser, chips, connect, join, bet, view, users, crashAndRecover, finish };
}

// ---------- Saf kurallar ----------

test('rulet kuralları: renkler, tek/çift, yüksek/düşük, düzine, sütun, sıfır', () => {
  assert.strictEqual(R.colorOf(0), 'green');
  assert.strictEqual(R.colorOf(1), 'red');
  assert.strictEqual(R.colorOf(2), 'black');
  assert.strictEqual(R.colorOf(36), 'red');
  assert.strictEqual([...Array(37).keys()].filter((n) => R.colorOf(n) === 'red').length, 18);
  assert.strictEqual([...Array(37).keys()].filter((n) => R.colorOf(n) === 'black').length, 18);

  // 17 siyah, tek, düşük değil (19+ değil, 1-18 içinde), 2. düzine, 2. sütun (17 % 3 = 2)
  assert.strictEqual(R.payoutFor('straight', 17, 10, 17), 360);
  assert.strictEqual(R.payoutFor('straight', 17, 10, 18), 0);
  assert.strictEqual(R.payoutFor('black', 0, 10, 17), 20);
  assert.strictEqual(R.payoutFor('red', 0, 10, 17), 0);
  assert.strictEqual(R.payoutFor('odd', 0, 10, 17), 20);
  assert.strictEqual(R.payoutFor('even', 0, 10, 17), 0);
  assert.strictEqual(R.payoutFor('low', 0, 10, 17), 20);
  assert.strictEqual(R.payoutFor('high', 0, 10, 17), 0);
  assert.strictEqual(R.payoutFor('dozen', 2, 10, 17), 30);
  assert.strictEqual(R.payoutFor('dozen', 1, 10, 17), 0);
  assert.strictEqual(R.payoutFor('column', 2, 10, 17), 30);
  assert.strictEqual(R.payoutFor('column', 1, 10, 17), 0);

  // sütun sınırları: 3 ve 36 -> 3. sütun, 1 ve 34 -> 1. sütun
  assert.strictEqual(R.spotWins('column', 3, 36), true);
  assert.strictEqual(R.spotWins('column', 3, 3), true);
  assert.strictEqual(R.spotWins('column', 1, 34), true);
  assert.strictEqual(R.spotWins('column', 1, 1), true);
  // düzine sınırları
  assert.strictEqual(R.spotWins('dozen', 1, 12), true);
  assert.strictEqual(R.spotWins('dozen', 2, 13), true);
  assert.strictEqual(R.spotWins('dozen', 3, 36), true);

  // sıfır: yalnız "0" tek sayı bahsi kazanır, dış bahislerin hepsi kaybeder
  for (const [type, value] of [['red', 0], ['black', 0], ['odd', 0], ['even', 0], ['low', 0], ['high', 0], ['dozen', 1], ['column', 3]]) {
    assert.strictEqual(R.payoutFor(type, value, 10, 0), 0, type);
  }
  assert.strictEqual(R.payoutFor('straight', 0, 10, 0), 360);
});

test('rulet: kasa avantajı doğru (sıfır yüzünden kırmızı+siyah -2, 37 sayıya birer jeton 36 geri döner)', () => {
  // Her sayıda 1 jeton "kırmızı" + 1 jeton "siyah" bahsi: sıfırda 2 kaybedilir, diğerlerinde net 0
  let net = 0;
  for (let n = 0; n <= 36; n++) net += R.payoutFor('red', 0, 1, n) + R.payoutFor('black', 0, 1, n) - 2;
  assert.strictEqual(net, -2);
  // 37 sayının hepsine 1 jeton: her turda 36 geri döner, yani 37 yatırıp 36 alırsın
  for (let n = 0; n <= 36; n++) {
    let ret = 0;
    for (let k = 0; k <= 36; k++) ret += R.payoutFor('straight', k, 1, n);
    assert.strictEqual(ret, 36);
  }
});

test('rulet: geçersiz bahis alanları reddedilir', () => {
  for (const [t, v] of [['straight', 37], ['straight', -1], ['straight', 1.5], ['straight', '5'], ['dozen', 0], ['dozen', 4], ['column', 9], ['foo', 1], [null, 1], [undefined, 0]]) {
    assert.throws(() => R.normalizeSpot(t, v), /Geçersiz/, JSON.stringify([t, v]));
  }
  assert.deepStrictEqual(R.normalizeSpot('red', 99), { type: 'red', value: 0 });
});

// ---------- Masa akışı ----------

test('rulet: bahis tur sırasında bellekte durur, çark dönerken düşülür, kazanç tek seferde yatar', async () => {
  const t = await setup(() => 17, { spinMs: 300 });
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.bet('ali', 'straight', 17, 10); // kazanır: 360
  await t.bet('ali', 'red', 0, 50); // kaybeder
  assert.strictEqual(await t.chips('ali'), 1000, 'bahis süresinde jeton düşmez');
  assert.strictEqual(t.view('ali').you.total, 60);
  assert.strictEqual(t.view('ali').you.available, 940);

  await until(() => t.view('ali').phase === 'spinning', 'spinning');
  assert.strictEqual(t.view('ali').result, 17);
  assert.strictEqual(await t.chips('ali'), 940, 'çark dönerken bahis emanette');
  await until(() => t.view('ali').phase === 'results', 'results');
  assert.strictEqual(await t.chips('ali'), 1000 - 60 + 360);
  const v = t.view('ali');
  assert.strictEqual(v.you.net, 300);
  assert.deepStrictEqual(v.history, [17]);
  assert.deepStrictEqual(v.you.bets.map((b) => b.win), [true, false]);
  const u = await t.store.findUserById(t.users.ali);
  assert.deepStrictEqual([u.played, u.won, u.lost], [1, 1, 0]);

  // sonuçtan sonra yeni bahis turu başlar
  await until(() => t.view('ali').phase === 'betting' && t.view('ali').round === 2, 'yeni tur');
  assert.strictEqual(t.view('ali').you.bets.length, 0);
  assert.strictEqual(t.view('ali').result, null);
  await t.finish();
});

test('rulet: sıfır çıkınca dış bahisler kaybeder', async () => {
  const t = await setup(() => 0);
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.bet('ali', 'red', 0, 100);
  await t.bet('ali', 'even', 0, 100);
  await t.bet('ali', 'dozen', 1, 100);
  await until(() => t.view('ali').phase === 'results', 'results');
  assert.strictEqual(await t.chips('ali'), 700);
  assert.strictEqual(t.view('ali').you.net, -300);
  await t.finish();
});

test('rulet: iki oyuncu aynı çarkta, ödemeler bağımsız', async () => {
  const t = await setup(() => 8); // 8 siyah, çift, düşük, 1. düzine, 2. sütun
  await t.addUser('ali');
  await t.addUser('veli');
  await t.join('ali');
  await t.join('veli');
  t.connect('ali');
  t.connect('veli');
  await t.bet('ali', 'black', 0, 100); // +100
  await t.bet('veli', 'straight', 5, 10); // -10
  await t.bet('veli', 'column', 2, 20); // 8 % 3 = 2 -> +40
  await until(() => t.view('ali').phase === 'results', 'results');
  assert.strictEqual(await t.chips('ali'), 1100);
  assert.strictEqual(await t.chips('veli'), 1000 - 30 + 60);
  assert.strictEqual(t.view('veli').players.length, 2);
  await t.finish();
});

test('rulet: geri al, temizle, tekrarla; yetmeyen bahis ve bahis dışı zaman reddedilir', async () => {
  const t = await setup(() => 17);
  await t.addUser('ali', 100);
  await t.join('ali');
  t.connect('ali');
  await t.bet('ali', 'red', 0, 50);
  await t.bet('ali', 'red', 0, 30); // aynı alana eklenir
  assert.deepStrictEqual(t.view('ali').you.bets.map((b) => b.amount), [80]);
  await assert.rejects(() => t.bet('ali', 'black', 0, 30), /yetmiyor/);
  await assert.rejects(() => t.bet('ali', 'black', 0, 5), /en az/);
  await assert.rejects(() => t.bet('ali', 'black', 0, 10.5), /en az/);
  await assert.rejects(() => t.bet('ali', 'straight', 99, 10), /Geçersiz/);
  await t.mgr.command(t.users.ali, { action: 'undo' });
  assert.deepStrictEqual(t.view('ali').you.bets.map((b) => b.amount), [50]);
  await t.mgr.command(t.users.ali, { action: 'undo' });
  assert.strictEqual(t.view('ali').you.bets.length, 0);
  await t.bet('ali', 'odd', 0, 20);
  await t.mgr.command(t.users.ali, { action: 'clear' });
  assert.strictEqual(t.view('ali').you.total, 0);
  await assert.rejects(() => t.mgr.command(t.users.ali, { action: 'repeat' }), /önceki bahis yok/);
  await assert.rejects(() => t.mgr.command(t.users.ali, { action: 'hack' }), /Geçersiz/);

  // tur: 17 siyah, tek -> "odd" 20 kazanır
  await t.bet('ali', 'odd', 0, 20);
  await until(() => t.view('ali').phase === 'results', 'results');
  assert.strictEqual(await t.chips('ali'), 120);
  await assert.rejects(() => t.bet('ali', 'odd', 0, 10), /bahis zamanı değil/);

  // yeni tur: önceki bahsi tekrarla
  await until(() => t.view('ali').phase === 'betting', 'betting');
  assert.strictEqual(t.view('ali').you.canRepeat, true);
  await t.mgr.command(t.users.ali, { action: 'repeat' });
  assert.deepStrictEqual(t.view('ali').you.bets.map((b) => [b.type, b.amount]), [['odd', 20]]);
  await t.finish();
});

test('rulet: kimse bahis yapmazsa çark dönmez, tur yenilenir', async () => {
  const t = await setup(() => 17);
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await until(() => t.view('ali').round >= 3, 'tur yenileme');
  assert.strictEqual(t.view('ali').history.length, 0);
  assert.strictEqual(await t.chips('ali'), 1000);
  await t.finish();
});

test('rulet: bahis süresinde masadan ayrılan hiçbir şey kaybetmez', async () => {
  const t = await setup(() => 17, { rouletteBetMs: 2000 });
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.bet('ali', 'red', 0, 500);
  await t.mgr.leave(t.users.ali);
  assert.strictEqual(await t.chips('ali'), 1000);
  assert.strictEqual(t.mgr.tableOf(t.users.ali), null);
  await t.finish();
});

test('rulet: çark dönerken ayrılan oyuncunun ödemesi yine yapılır', async () => {
  const t = await setup(() => 17, { spinMs: 300 });
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.bet('ali', 'straight', 17, 10);
  await until(() => t.view('ali').phase === 'spinning', 'spinning');
  await t.mgr.leave(t.users.ali);
  await sleep(500);
  assert.strictEqual(await t.chips('ali'), 1000 - 10 + 360);
  await t.finish();
});

test('rulet: çark dönerken sunucu çökerse bahis emanetten iade edilir', async () => {
  const t = await setup(() => 17, { spinMs: 5000 });
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.bet('ali', 'straight', 17, 100);
  await t.bet('ali', 'red', 0, 100);
  await until(() => t.view('ali').phase === 'spinning', 'spinning');
  assert.strictEqual(await t.chips('ali'), 800);
  const r = await t.crashAndRecover();
  assert.strictEqual(r.refunded, 1);
  assert.strictEqual(await t.chips('ali'), 1000);
  await t.backend.close();
});

test('rulet: blackjack komutları rulet masasında, rulet komutları blackjack masasında geçersiz', async () => {
  const t = await setup(() => 17);
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await assert.rejects(async () => t.mgr.bet(t.users.ali, 10), /rulet/);
  await assert.rejects(async () => t.mgr.act(t.users.ali, 'hit'), /rulet/);
  await t.mgr.leave(t.users.ali);
  await t.join('ali', 't1');
  t.connect('ali');
  await assert.rejects(async () => t.mgr.command(t.users.ali, { action: 'bet', type: 'red', amount: 10 }), /geçersiz/);
  const lobby = t.mgr.list();
  assert.deepStrictEqual(lobby.map((x) => [x.id, x.kind]), [['t1', 'blackjack'], ['r1', 'roulette']]);
  await t.finish();
});

test('rulet: aynı oyuncu iki masada olamaz (rulete geçince blackjack masasından çıkar)', async () => {
  const t = await setup(() => 17);
  await t.addUser('ali');
  await t.join('ali', 't1');
  assert.strictEqual(t.mgr.tableOf(t.users.ali), 't1');
  await t.join('ali', 'r1');
  assert.strictEqual(t.mgr.tableOf(t.users.ali), 'r1');
  assert.strictEqual(t.mgr.get('t1').playerCount(), 0);
  await t.finish();
});

test('rulet: gerçek rastgelelik 0-36 aralığında kalır ve her sayı çıkabilir', async () => {
  const t = await setup(); // varsayılan crypto rng
  const table = t.mgr.get('r1');
  const seen = new Set();
  for (let i = 0; i < 4000; i++) {
    const n = table.rng();
    assert.ok(Number.isInteger(n) && n >= 0 && n <= 36);
    seen.add(n);
  }
  assert.strictEqual(seen.size, 37);
  await t.finish();
});

// ---------- Jackpot ----------

test('jackpot (rulet): kaybeden bahisler havuzu besler', async () => {
  const t = await setup(() => 17);
  await t.addUser('ali');
  await t.join('ali');
  t.connect('ali');
  await t.mgr.init();
  await t.bet('ali', 'red', 0, 100); // 17 siyah: ev 100 kazanır -> havuza 3
  await until(() => t.view('ali').phase === 'results', 'results');
  assert.strictEqual(t.mgr.jackpotPool(), 1003);
  await t.finish();
});

// ---------- Herkesin bahsi görünür ----------

test('rulet: masadaki herkesin bahsi (alan başına oyuncu tutarları) tüm oyunculara görünür', async () => {
  const t = await setup(() => 0, { rouletteBetMs: 5000 });
  await t.addUser('ali', 5000);
  await t.addUser('veli');
  await t.join('ali');
  await t.join('veli');
  await t.bet('ali', 'red', 0, 500);
  await t.bet('ali', 'red', 0, 500);
  await t.bet('ali', 'red', 0, 500);
  await t.bet('veli', 'red', 0, 100);
  await t.bet('veli', 'straight', 7, 10);
  const v = t.view('veli');
  assert.strictEqual(v.me, 'veli');
  const red = v.spots.find((s) => s.type === 'red');
  assert.deepStrictEqual(
    red.by.slice().sort((a, b) => b.amount - a.amount),
    [{ name: 'ali', amount: 1500 }, { name: 'veli', amount: 100 }]
  );
  assert.strictEqual(v.spots.length, 2);
  assert.deepStrictEqual(t.view('ali').spots, v.spots, 'iki oyuncu aynı tabloyu görür');
  await t.finish();
});
