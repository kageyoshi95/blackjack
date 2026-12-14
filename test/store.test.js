// Veritabanı katmanı testleri. Varsayılan SQLite; gerçek Postgres için:  BJ_TEST_DB=pg node --test
const test = require('node:test');
const assert = require('node:assert');
const { makeBackend } = require('./helpers/backends.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withStore(fn) {
  const b = makeBackend();
  await b.store.init();
  try {
    await fn(b);
  } finally {
    await b.close();
  }
}
const mk = (store, name, chips = 1000) => store.createUser({ username: name, passSalt: 's', passHash: 'h', chips });

test('kullanıcı: büyük/küçük harf duyarsız benzersiz, sayılar sayı olarak döner', () =>
  withStore(async ({ store }) => {
    const id = await mk(store, 'Ahmet');
    assert.strictEqual(typeof id, 'number');
    await assert.rejects(mk(store, 'ahmet'));
    const u = await store.findUserByName('AHMET');
    assert.strictEqual(u.id, id);
    assert.strictEqual(u.display_name, 'Ahmet');
    assert.strictEqual(typeof u.chips, 'number');
    assert.strictEqual(u.chips, 1000);
    assert.strictEqual(await store.findUserByName('yok'), undefined);
  }));

test('oturum: oluştur, bul, sil, süresi dolanı bulma', () =>
  withStore(async ({ store }) => {
    const id = await mk(store, 'ali');
    await store.createSession(id, 'tok1', Date.now() + 100000);
    await store.createSession(id, 'tok2', Date.now() - 1);
    assert.strictEqual((await store.findUserBySession('tok1')).id, id);
    assert.ok(!(await store.findUserBySession('tok2')));
    await store.purgeExpiredSessions();
    await store.deleteSession('tok1');
    assert.ok(!(await store.findUserBySession('tok1')));
  }));

test('jeton: addChips eksiye düşmez; applyRound istatistik yazar', () =>
  withStore(async ({ store }) => {
    const id = await mk(store, 'ali', 100);
    assert.strictEqual(await store.addChips(id, -101), false);
    assert.strictEqual(await store.addChips(id, -100), true);
    assert.strictEqual((await store.findUserById(id)).chips, 0);
    await store.setChips(id, 500);
    await store.applyRound(id, 700, 'win');
    await store.applyRound(id, 600, 'lose');
    await store.applyRound(id, 600, 'push');
    const u = await store.findUserById(id);
    assert.deepStrictEqual([u.chips, u.played, u.won, u.lost, u.draw], [600, 3, 1, 1, 1]);
    await store.setTheme(id, '{"a":1}');
    assert.strictEqual((await store.findUserById(id)).theme, '{"a":1}');
  }));

test('emanet: stake düşer, settle öder ve kapatır, refund geri verir', () =>
  withStore(async ({ store }) => {
    const id = await mk(store, 'ali');
    let row = await store.stake(id, 300);
    assert.strictEqual(row.chips, 700);
    row = await store.stake(id, 200); // double / split
    assert.strictEqual(row.chips, 500);
    row = await store.settle(id, 1000, 'win'); // 500 + 1000
    assert.strictEqual(row.chips, 1500);
    assert.strictEqual(row.won, 1);
    // emanet kapandı: iade edilecek bir şey yok
    row = await store.refundEscrow(id);
    assert.strictEqual(row.chips, 1500);

    await store.stake(id, 400);
    row = await store.refundEscrow(id);
    assert.strictEqual(row.chips, 1500);
    assert.strictEqual(row.played, 1, 'iade istatistiğe yazılmaz');
  }));

test('emanet: jeton yetmezse null; iki eşzamanlı bahisten yalnız biri geçer', () =>
  withStore(async ({ store }) => {
    const id = await mk(store, 'ali', 100);
    assert.strictEqual(await store.stake(id, 101), null);
    const [a, b] = await Promise.all([store.stake(id, 80), store.stake(id, 80)]);
    assert.strictEqual([a, b].filter(Boolean).length, 1);
    assert.strictEqual((await store.findUserById(id)).chips, 20);
  }));

test('sweepOrphans: ölü sunucunun emaneti iade edilir, yaşayanınki edilmez', () =>
  withStore(async ({ store, another, staleMs }) => {
    const a = await mk(store, 'ali');
    const b = await mk(store, 'veli');
    const dead = another();
    const alive = another();
    await dead.stake(a, 100);
    await alive.stake(b, 200);
    await sleep(staleMs + 50);
    await alive.beat(); // yaşayan sunucu sinyal vermeye devam ediyor

    let r = await store.sweepOrphans(staleMs);
    assert.strictEqual(r.refunded, 1);
    assert.strictEqual(r.pending, 1, 'yaşayan sunucunun emaneti bekliyor');
    assert.strictEqual((await store.findUserById(a)).chips, 1000);
    assert.strictEqual((await store.findUserById(b)).chips, 800);

    await sleep(staleMs + 50); // o da susarsa ölü sayılır
    r = await store.sweepOrphans(staleMs);
    assert.strictEqual(r.refunded, 1);
    assert.strictEqual(r.pending, 0);
    assert.strictEqual((await store.findUserById(b)).chips, 1000);
    r = await store.sweepOrphans(staleMs);
    assert.strictEqual(r.refunded, 0, 'ikinci taramada çifte iade yok');
  }));

test('refundOwn: yalnız kendi emanetlerini iade eder', () =>
  withStore(async ({ store, another }) => {
    const a = await mk(store, 'ali');
    const b = await mk(store, 'veli');
    const other = another();
    await store.stake(a, 100);
    await other.stake(b, 100);
    assert.strictEqual(await store.refundOwn(), 1);
    assert.strictEqual((await store.findUserById(a)).chips, 1000);
    assert.strictEqual((await store.findUserById(b)).chips, 900);
    assert.strictEqual(await store.refundOwn(), 0);
  }));

test('liderlik: jetona göre azalan sıralanır ve sınırlanır', () =>
  withStore(async ({ store }) => {
    await mk(store, 'a', 100);
    await mk(store, 'b', 900);
    await mk(store, 'c', 500);
    const top = await store.topPlayers(2);
    assert.deepStrictEqual(top.map((p) => p.display_name), ['b', 'c']);
    assert.strictEqual(typeof top[0].chips, 'number');
  }));

test('günlük jeton: günde bir kez eklenir, ertesi gün tekrar', () =>
  withStore(async ({ store }) => {
    const id = await mk(store, 'ali', 100);
    const row = await store.claimDaily(id, 20000, 1000);
    assert.strictEqual(row.chips, 1100);
    assert.strictEqual(await store.claimDaily(id, 20000, 1000), null, 'aynı gün ikinci kez yok');
    const [a, b] = await Promise.all([store.claimDaily(id, 20001, 1000), store.claimDaily(id, 20001, 1000)]);
    assert.strictEqual([a, b].filter(Boolean).length, 1, 'eşzamanlı isteklerden yalnız biri geçer');
    assert.strictEqual((await store.findUserById(id)).chips, 2100);
  }));

test('çek (claimRefill): yalnız bakiye eşiğin altındayken eklenir, eşzamanlı iki istekten biri geçer', () =>
  withStore(async ({ store }) => {
    const rich = await mk(store, 'zengin', 500);
    assert.strictEqual(await store.claimRefill(rich, 10, 500), null, 'jetonu olana verilmez');
    assert.strictEqual((await store.findUserById(rich)).chips, 500);

    const poor = await mk(store, 'fakir', 3);
    const [a, b] = await Promise.all([store.claimRefill(poor, 10, 500), store.claimRefill(poor, 10, 500)]);
    assert.strictEqual([a, b].filter(Boolean).length, 1);
    assert.strictEqual((await store.findUserById(poor)).chips, 503);
    assert.strictEqual(await store.claimRefill(poor, 10, 500), null, '503 jetonu olana tekrar verilmez');
  }));
