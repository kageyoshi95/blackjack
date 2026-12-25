// Bilardo fiziği ve kuralları. Çalıştır: node --test
const test = require('node:test');
const assert = require('node:assert');
const B = require('../server/billiards.js');

function seeded(seed) {
  let s = seed;
  return (n) => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s % n;
  };
}
const ball = (id, x, y, potted = false) => ({ id, x, y, vx: 0, vy: 0, potted });

test('dizilim: 16 top, 8 ortada, köşelerde bir düz bir çizgili, üst üste binme yok', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const balls = B.newRack(seeded(seed));
    assert.deepStrictEqual(balls.map((b) => b.id).sort((a, b) => a - b), [...Array(16).keys()]);
    const eight = balls.find((b) => b.id === 8);
    const others = balls.filter((b) => b.id !== 0);
    // 8, üçgenin 3. sırasının ortasında: foot noktasından 2 sıra geride, y merkezde
    assert.ok(Math.abs(eight.y - B.FOOT.y) < 1);
    for (let i = 0; i < balls.length; i++)
      for (let j = i + 1; j < balls.length; j++) assert.ok(Math.hypot(balls[i].x - balls[j].x, balls[i].y - balls[j].y) >= 2 * B.R, 'top çakışması');
    const back = others.filter((b) => b.x > B.FOOT.x + 4 * 20);
    assert.strictEqual(back.length, 5);
    const corners = back.filter((b) => b.y === Math.min(...back.map((c) => c.y)) || b.y === Math.max(...back.map((c) => c.y)));
    assert.strictEqual(new Set(corners.map((b) => B.groupOf(b.id))).size, 2, 'köşeler farklı grup');
  }
});

test('simülasyon: açılış vuruşu toplar dağıtır, biter, deterministiktir, sonlu sayılar', () => {
  const balls = B.newRack(seeded(3));
  const a = B.simulate(balls, 0, 0.95);
  const b = B.simulate(balls, 0, 0.95);
  assert.deepStrictEqual(a, b);
  assert.strictEqual(a.firstHit !== null, true);
  assert.ok(a.frames > 20 && a.frames < 1600);
  assert.ok(Object.keys(a.track).length >= 8, 'çok top hareket etti');
  for (const bl of a.balls) assert.ok(Number.isFinite(bl.x) && Number.isFinite(bl.y));
  for (const bl of a.balls) if (!bl.potted) assert.ok(bl.x >= B.R - 0.01 && bl.x <= B.W - B.R + 0.01 && bl.y >= B.R - 0.01 && bl.y <= B.H - B.R + 0.01);
  // giriş topları değişmedi (saf fonksiyon)
  assert.strictEqual(balls[0].x, B.HEAD_X);
});

test('simülasyon: top karşı karşıya gelince momentum aktarılır ve köşe cebine girer', () => {
  const balls = [ball(0, 200, 200), ball(1, 60, 60), ball(8, 800, 400)];
  const r = B.simulate(balls, Math.atan2(-140, -140), 0.55);
  assert.strictEqual(r.firstHit, 1);
  assert.deepStrictEqual(r.potted, [1]);
  assert.ok(r.track[1].pot > 0, 'cebe giriş karesi kayıtlı');
  assert.ok(r.events.some((e) => e[1] === 2), 'cep sesi olayı');
});

test('simülasyon: güçsüz vuruşta hiçbir şeye değmeden durur', () => {
  const r = B.simulate([ball(0, 200, 250), ball(1, 800, 250)], Math.PI / 2, 0.05);
  assert.strictEqual(r.firstHit, null);
  assert.deepStrictEqual(r.potted, []);
});

test('simülasyon: beyaz top banda çarpıp geri döner (yansıma)', () => {
  const r = B.simulate([ball(0, 200, 250)], Math.PI, 0.5);
  const fin = r.balls[0];
  assert.ok(fin.x > B.R, 'banttan döndü');
  assert.ok(r.events.some((e) => e[1] === 1));
});

const st = (over) => Object.assign({ balls: [], groups: [null, null], turn: 0, breakShot: false }, over);
const res = (over) => Object.assign({ firstHit: 1, potted: [], railAfterContact: true }, over);

test('kural: açık masada ilk giren top grubu belirler ve sıra sürer', () => {
  const balls = [ball(0, 100, 100), ball(1, 300, 300), ball(9, 400, 300), ball(8, 700, 100)];
  const v = B.judge(st({ balls }), res({ firstHit: 9, potted: [9] }));
  assert.strictEqual(v.foul, false);
  assert.deepStrictEqual(v.groups, [null, null].map((_, i) => (i === 0 ? 'stripe' : 'solid')));
  assert.strictEqual(v.next.turn, 0);
});

test('kural: topu sokamayan sıra değiştirir; rakibin grubunu sokmak sıra getirmez', () => {
  const balls = [ball(0, 100, 100), ball(1, 300, 300), ball(9, 400, 300), ball(8, 700, 100)];
  let v = B.judge(st({ balls, groups: ['solid', 'stripe'] }), res());
  assert.strictEqual(v.next.turn, 1);
  assert.strictEqual(v.next.ballInHand, null);
  v = B.judge(st({ balls, groups: ['solid', 'stripe'] }), res({ firstHit: 1, potted: [9] }));
  assert.strictEqual(v.foul, false);
  assert.strictEqual(v.next.turn, 1);
});

test('kural: faul (beyaz girdi, topa değmedi, yanlış grup, bant yok) rakibe serbest top verir', () => {
  const balls = [ball(0, 100, 100), ball(1, 300, 300), ball(9, 400, 300), ball(8, 700, 100)];
  const g = ['solid', 'stripe'];
  let v = B.judge(st({ balls, groups: g }), res({ potted: [0] }));
  assert.ok(v.foul && v.next.turn === 1 && v.next.ballInHand === 'any');
  v = B.judge(st({ balls, groups: g }), res({ firstHit: null }));
  assert.ok(v.foul && /değmedi/.test(v.reason));
  v = B.judge(st({ balls, groups: g }), res({ firstHit: 9 }));
  assert.ok(v.foul && /kendi grubundaki/.test(v.reason));
  v = B.judge(st({ balls, groups: g }), res({ railAfterContact: false }));
  assert.ok(v.foul && /banda/.test(v.reason));
  v = B.judge(st({ balls, groups: g }), res({ railAfterContact: false, potted: [1] }));
  assert.strictEqual(v.foul, false, 'top girdiyse bant şart değil');
});

test('kural: 8 numara erken girerse kaybeder, grup bitince doğru girerse kazanır, faulda kaybeder', () => {
  const early = [ball(0, 100, 100), ball(1, 300, 300), ball(8, 700, 100)];
  let v = B.judge(st({ balls: early, groups: ['solid', 'stripe'] }), res({ firstHit: 1, potted: [8] }));
  assert.strictEqual(v.winner, 1);
  const cleared = [ball(0, 100, 100), ball(1, 300, 300, true), ball(8, 700, 100)];
  v = B.judge(st({ balls: cleared, groups: ['solid', 'stripe'] }), res({ firstHit: 8, potted: [8] }));
  assert.strictEqual(v.winner, 0);
  v = B.judge(st({ balls: cleared, groups: ['solid', 'stripe'] }), res({ firstHit: 8, potted: [0, 8] }));
  assert.strictEqual(v.winner, 1, '8 ile beyaz birlikte girerse kaybeder');
  const notCleared = cleared.concat([ball(9, 500, 300)]);
  v = B.judge(st({ balls: notCleared, groups: ['solid', 'stripe'], turn: 1 }), res({ firstHit: 8, potted: [8] }));
  assert.strictEqual(v.winner, 0, 'grubu bitmemişken 8 giren kaybeder');
});

test('kural: açılışta 8 girerse yerine konur, oyun biter ama kimse kaybetmez', () => {
  const balls = B.newRack(seeded(5));
  const v = B.judge(st({ balls, breakShot: true }), res({ firstHit: 1, potted: [8] }));
  assert.strictEqual(v.winner, null);
  assert.strictEqual(v.respot8, true);
});

test('beyaz topu yerleştirme: bant, çakışma ve açılış çizgisi kuralı', () => {
  const balls = [ball(0, 0, 0), ball(1, 300, 250)];
  assert.ok(B.validCuePlacement(balls, 100, 100, 'any'));
  assert.ok(!B.validCuePlacement(balls, 5, 100, 'any'));
  assert.ok(!B.validCuePlacement(balls, 310, 250, 'any'), 'topun üstüne olmaz');
  assert.ok(!B.validCuePlacement(balls, 400, 100, 'head'), 'açılış çizgisinin ilerisi olmaz');
  assert.ok(B.validCuePlacement(balls, 200, 100, 'head'));
  assert.ok(!B.validCuePlacement(balls, NaN, 100, 'any'));
});
