// Bilardo düellosu yönetici testleri. Çalıştır: node --test   (Postgres: BJ_TEST_DB=pg node --test)
const test = require('node:test');
const assert = require('node:assert');
const { createPoolManager } = require('../server/pool.js');
const B = require('../server/billiards.js');
const { makeBackend } = require('./helpers/backends.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FAST = { turnMs: 300, graceMs: 150, waitingGraceMs: 150, waitingMaxMs: 60000, animPadMs: 0, startDelayMs: 0, tickMs: 20 };

async function setup(timing) {
  const backend = makeBackend();
  const store = backend.store;
  await store.init();
  const pool = createPoolManager(store, { stakes: [5000, 10000], timing: Object.assign({}, FAST, timing || {}), rng: () => 0 });
  const users = {};
  const add = async (name, chips = 20000) => {
    const id = await store.createUser({ username: name, passSalt: 'x', passHash: 'x', chips });
    users[name] = { id, name };
  };
  const chips = async (n) => (await store.findUserById(users[n].id)).chips;
  const connect = (n) => {
    const handlers = {};
    const res = { writes: [], write(s) { this.writes.push(s); return true; }, end() {}, on(ev, fn) { handlers[ev] = fn; }, drop() { handlers.close && handlers.close(); } };
    pool.subscribe(users[n].id, res);
    return res;
  };
  const close = () => { pool.shutdown(); return backend.close && backend.close(); };
  return { store, pool, users, add, chips, connect, close };
}

const breakShot = { angle: 0, power: 0.9, cue: { x: B.HEAD_X, y: B.H / 2 } };


test('meydan okuma bahsi emanete koyar, iptalde iade eder', async () => {
  const t = await setup();
  await t.add('ali');
  await t.pool.create(t.users.ali, 5000);
  assert.strictEqual(await t.chips('ali'), 15000);
  t.connect('ali');
  assert.strictEqual(t.pool.list(t.users.ali.id).challenges.length, 1);
  assert.ok(t.pool.inMatch(t.users.ali.id));
  await t.pool.leave(t.users.ali.id);
  assert.strictEqual(await t.chips('ali'), 20000);
  assert.ok(!t.pool.inMatch(t.users.ali.id));
  assert.strictEqual(t.pool.list(t.users.ali.id).challenges.length, 0);
  await t.close();
});

test('geçersiz bahis, yetersiz jeton, çift maç ve kendi maçına katılma reddedilir', async () => {
  const t = await setup();
  await t.add('ali');
  await t.add('can', 1000);
  await assert.rejects(t.pool.create(t.users.ali, 777), /Geçersiz bahis/);
  await assert.rejects(t.pool.create(t.users.can, 5000), /yeterli jeton/);
  const { id } = await t.pool.create(t.users.ali, 5000);
  await assert.rejects(t.pool.create(t.users.ali, 5000), /Zaten/);
  await assert.rejects(t.pool.join(t.users.ali, id), /Zaten/);
  await assert.rejects(t.pool.join(t.users.can, id), /yeterli jeton/);
  assert.strictEqual(await t.chips('can'), 1000);
  await assert.rejects(t.pool.join(t.users.can, 'p999'), /artık yok/);
  await t.pool.leave(t.users.ali.id);
  await t.close();
});

test('katılınca maç başlar, iki taraf da bahis koyar; vuruş kuralları denetlenir', async () => {
  const t = await setup();
  await t.add('ali');
  await t.add('can');
  const { id } = await t.pool.create(t.users.ali, 10000);
  const ra = t.connect('ali');
  await t.pool.join(t.users.can, id);
  const rc = t.connect('can');
  assert.strictEqual(await t.chips('ali'), 10000);
  assert.strictEqual(await t.chips('can'), 10000);
  const v = t.pool.view(t.users.ali.id);
  assert.strictEqual(v.status, 'playing');
  assert.strictEqual(v.you, 0);
  assert.strictEqual(v.turn, 0);
  assert.strictEqual(v.pot, 20000);
  await assert.rejects(t.pool.shoot(t.users.can.id, breakShot), /Sıra sende değil/);
  await assert.rejects(t.pool.shoot(t.users.ali.id, { angle: 'x', power: 1 }), /Geçersiz vuruş/);
  await assert.rejects(t.pool.shoot(t.users.ali.id, { angle: 0, power: 1, cue: { x: 900, y: 250 } }), /açılış çizgisi/);
  await assert.rejects(t.pool.shoot(t.users.ali.id, { angle: 0, power: 1 }), /açılış çizgisi/);
  await t.pool.shoot(t.users.ali.id, breakShot);
  const shot = ra.writes.join('').includes('event: shot');
  assert.ok(shot && rc.writes.join('').includes('event: shot'), 'iki oyuncuya da vuruş kaydı gitti');
  assert.strictEqual(t.pool.view(t.users.ali.id).seq, 1);
  assert.strictEqual(t.pool.view(t.users.can.id).balls.length, 16);
  await t.pool.leave(t.users.ali.id);
  await t.close();
});

test('maçtan çekilen kaybeder: kazanan 2x alır, kaybeden 0', async () => {
  const t = await setup();
  await t.add('ali');
  await t.add('can');
  const { id } = await t.pool.create(t.users.ali, 5000);
  t.connect('ali');
  await t.pool.join(t.users.can, id);
  t.connect('can');
  await t.pool.leave(t.users.ali.id);
  assert.strictEqual(await t.chips('can'), 25000);
  assert.strictEqual(await t.chips('ali'), 15000);
  assert.ok(!t.pool.inMatch(t.users.ali.id) && !t.pool.inMatch(t.users.can.id));
  assert.ok(!t.pool.hasStakes());
  await t.close();
});

test('süre dolunca faul: sıra ve serbest top rakibe geçer; 3 kez üst üste kaçıran kaybeder', async () => {
  const t = await setup({ turnMs: 120 });
  await t.add('ali');
  await t.add('can');
  const { id } = await t.pool.create(t.users.ali, 5000);
  t.connect('ali');
  await t.pool.join(t.users.can, id);
  t.connect('can');
  const t0 = Date.now();
  while (t.pool.view(t.users.ali.id) && t.pool.view(t.users.ali.id).turn === 0 && Date.now() - t0 < 2000) await sleep(10);
  const v = t.pool.view(t.users.ali.id);
  assert.strictEqual(v.turn, 1);
  assert.strictEqual(v.ballInHand, 'any');
  assert.match(v.message, /süreyi kaçırdı/);
  // sürekli kaçırırsa 3. aşımda hükmen yenilgi (ali 1 kez, can 1 kez... biri 3'e ulaşana dek)
  const t1 = Date.now();
  while (t.pool.inMatch(t.users.ali.id) && Date.now() - t1 < 4000) await sleep(10);
  assert.ok(!t.pool.inMatch(t.users.ali.id), 'maç bitti');
  const total = (await t.chips('ali')) + (await t.chips('can'));
  assert.strictEqual(total, 40000, 'jeton korunur');
  const diff = Math.abs((await t.chips('ali')) - (await t.chips('can')));
  assert.strictEqual(diff, 10000);
  await t.close();
});

test('bağlantısı kopan ve dönmeyen hükmen kaybeder', async () => {
  const t = await setup({ turnMs: 60000 });
  await t.add('ali');
  await t.add('can');
  const { id } = await t.pool.create(t.users.ali, 5000);
  t.connect('ali');
  await t.pool.join(t.users.can, id);
  const rc = t.connect('can');
  rc.drop();
  const t0 = Date.now();
  while (t.pool.inMatch(t.users.can.id) && Date.now() - t0 < 3000) await sleep(10);
  assert.ok(!t.pool.inMatch(t.users.can.id));
  assert.strictEqual(await t.chips('ali'), 25000);
  assert.strictEqual(await t.chips('can'), 15000);
  await t.close();
});

test('bekleyen meydan okuyan ayrılırsa iptal edilir ve bahis iade olur', async () => {
  const t = await setup();
  await t.add('ali');
  await t.pool.create(t.users.ali, 5000);
  const r = t.connect('ali');
  r.drop();
  const t0 = Date.now();
  while (t.pool.inMatch(t.users.ali.id) && Date.now() - t0 < 3000) await sleep(10);
  assert.ok(!t.pool.inMatch(t.users.ali.id));
  assert.strictEqual(await t.chips('ali'), 20000);
  await t.close();
});
