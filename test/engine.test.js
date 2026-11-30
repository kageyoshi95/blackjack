// Çalıştırmak için proje klasöründe:  node --test
const test = require('node:test');
const assert = require('node:assert');
const BJ = require('../public/js/engine.js');

const c = (rank, suit) => ({ rank, suit: suit || '♠' });
const cards = (...ranks) => ranks.map((r) => c(r));

// Dağıtım sırası: oyuncu, krupiye, oyuncu, krupiye, sonra çekilen kartlar
function newRound(ranks, bet = 100, chips = 1000) {
  return BJ.createRound({ bet, chips, shoe: BJ.stackedShoe(cards(...ranks)) });
}

test('el değeri: as 11 veya 1 sayılır', () => {
  assert.deepStrictEqual(BJ.handValue(cards('A', '6')), { total: 17, soft: true });
  assert.deepStrictEqual(BJ.handValue(cards('A', '6', '10')), { total: 17, soft: false });
  assert.strictEqual(BJ.handValue(cards('A', 'A', '9')).total, 21);
  assert.strictEqual(BJ.handValue(cards('K', 'Q', '5')).total, 25);
});

test('6 desteli kasa 312 kart içerir', () => {
  assert.strictEqual(BJ.createShoe(6).cards.length, 312);
});

test('oyuncu blackjack: anında kazanır, 3:2 öder', () => {
  const r = newRound(['A', '5', 'K', '9'], 100);
  assert.strictEqual(r.phase, 'finished');
  assert.strictEqual(r.hands[0].result, 'blackjack');
  assert.strictEqual(r.payout, 250);
  assert.strictEqual(r.net, 150);
  assert.strictEqual(BJ.roundOutcome(r), 'win');
});

test('ikisi de blackjack: beraberlik, bahis iade', () => {
  const r = newRound(['A', 'A', 'K', 'Q'], 100);
  assert.strictEqual(r.hands[0].result, 'push');
  assert.strictEqual(r.net, 0);
});

test('krupiye blackjack: oyuncu anında kaybeder', () => {
  const r = newRound(['9', 'A', '8', 'K'], 100);
  assert.strictEqual(r.phase, 'finished');
  assert.strictEqual(r.hands[0].result, 'lose');
  assert.strictEqual(r.net, -100);
});

test('hit ile batınca tur biter, krupiye kart çekmez', () => {
  const r = newRound(['10', '6', '6', '5', '10']);
  BJ.hit(r);
  assert.strictEqual(r.phase, 'finished');
  assert.strictEqual(r.hands[0].result, 'bust');
  assert.strictEqual(r.dealer.length, 2);
  assert.strictEqual(r.net, -100);
});

test('hit ile 21 olunca otomatik stand', () => {
  // oyuncu 10+5, krupiye 10+7, oyuncu 6 çeker -> 21
  const r = newRound(['10', '10', '5', '7', '6']);
  BJ.hit(r);
  assert.strictEqual(r.phase, 'finished');
  assert.strictEqual(r.hands[0].result, 'win'); // 21 > 17
});

test('krupiye 17 altındaysa çeker, 17de durur', () => {
  // oyuncu 10+9=19, krupiye 10+6=16 -> 5 çeker = 21
  const r = newRound(['10', '10', '9', '6', '5']);
  BJ.stand(r);
  assert.strictEqual(r.dealer.length, 3);
  assert.strictEqual(BJ.handValue(r.dealer).total, 21);
  assert.strictEqual(r.hands[0].result, 'lose');
});

test('krupiye soft 17de durur', () => {
  // krupiye A+6 = soft 17, çekmemeli
  const r = newRound(['10', 'A', '9', '6']);
  BJ.stand(r);
  assert.strictEqual(r.dealer.length, 2);
  assert.strictEqual(r.hands[0].result, 'win'); // 19 > 17
});

test('krupiye batarsa oyuncu kazanır', () => {
  // oyuncu 10+8, krupiye 10+6, krupiye 10 çeker -> 26
  const r = newRound(['10', '10', '8', '6', '10']);
  BJ.stand(r);
  assert.strictEqual(r.hands[0].result, 'win');
  assert.strictEqual(r.net, 100);
});

test('eşit toplam: beraberlik', () => {
  const r = newRound(['10', '10', '8', '8']);
  BJ.stand(r);
  assert.strictEqual(r.hands[0].result, 'push');
  assert.strictEqual(r.net, 0);
});

test('double: bahis ikiye katlanır, tek kart gelir, el biter', () => {
  // oyuncu 5+6=11, krupiye 10+7, oyuncu 10 çeker -> 21
  const r = newRound(['5', '10', '6', '7', '10'], 100, 500);
  assert.strictEqual(BJ.getActions(r).double, true);
  BJ.doubleDown(r);
  assert.strictEqual(r.phase, 'finished');
  assert.strictEqual(r.hands[0].bet, 200);
  assert.strictEqual(r.extraChips, 400);
  assert.strictEqual(r.net, 200);
});

test('jeton yetmiyorsa double ve split kapalı', () => {
  const r = newRound(['8', '10', '8', '7', '5'], 100, 50);
  const a = BJ.getActions(r);
  assert.strictEqual(a.double, false);
  assert.strictEqual(a.split, false);
});

test('kart eklendikten sonra double kapanır', () => {
  const r = newRound(['2', '10', '3', '7', '2', '9'], 100, 500);
  BJ.hit(r);
  assert.strictEqual(BJ.getActions(r).double, false);
});

test('split: aynı değerli kartlar ayrılır, iki ayrı bahis oynanır', () => {
  // oyuncu 8+8, krupiye 10+7. split: 1. ele 3 (11), 2. ele 2 (10)
  const r = newRound(['8', '10', '8', '7', '3', '2', '10', '10'], 100, 500);
  assert.strictEqual(BJ.getActions(r).split, true);
  BJ.split(r);
  assert.strictEqual(r.hands.length, 2);
  assert.strictEqual(r.extraChips, 400);
  assert.strictEqual(r.active, 0);
  BJ.hit(r); // 1. el: 8+3+10 = 21 -> otomatik biter
  assert.strictEqual(r.active, 1);
  BJ.hit(r); // 2. el: 8+2+10 = 20
  BJ.stand(r);
  assert.strictEqual(r.phase, 'finished');
  assert.strictEqual(r.hands[0].result, 'win'); // 21 (blackjack sayılmaz) > 17
  assert.strictEqual(r.hands[1].result, 'win'); // 20 > 17
  assert.strictEqual(r.net, 200);
});

test('split sonrası 21 blackjack sayılmaz (1:1 öder)', () => {
  // oyuncu 10+K (aynı değer), krupiye 9+8. split: 1. ele A, 2. ele 5
  const r = newRound(['10', '9', 'K', '8', 'A', '5', '9', '9'], 100, 500);
  BJ.split(r);
  assert.strictEqual(r.active, 1); // 1. el 10+A = 21, otomatik bitti, sıra 2. elde
  BJ.stand(r); // 2. el: K+5 = 15
  assert.strictEqual(r.phase, 'finished');
  assert.strictEqual(r.hands[0].result, 'win');
  assert.strictEqual(r.hands[0].payout, 200); // 1:1, blackjack'in 250'si değil
  assert.strictEqual(r.hands[1].result, 'lose');
});

test('as ayrılırsa her ele tek kart gelir ve eller otomatik biter', () => {
  // oyuncu A+A, krupiye 10+7. split: 1. ele 9, 2. ele K
  const r = newRound(['A', '10', 'A', '7', '9', 'K'], 100, 500);
  BJ.split(r);
  assert.strictEqual(r.phase, 'finished');
  assert.strictEqual(r.hands[0].cards.length, 2);
  assert.strictEqual(r.hands[1].cards.length, 2);
  assert.strictEqual(r.hands[0].result, 'win'); // 20 > 17
  assert.strictEqual(r.hands[1].result, 'win'); // 21 (blackjack değil) > 17
  assert.strictEqual(r.hands[1].payout, 200);
});

test('en fazla 4 el açılabilir', () => {
  const r = newRound(
    ['8', '10', '8', '7', '8', '8', '8', '8', '8', '2', '2', '2', '2'],
    10,
    500
  );
  BJ.split(r); // 2 el
  BJ.split(r); // 3 el
  BJ.split(r); // 4 el
  assert.strictEqual(r.hands.length, 4);
  assert.strictEqual(BJ.getActions(r).split, false);
});

test('10 ve K aynı değerde olduğu için ayrılabilir', () => {
  const r = newRound(['10', '9', 'K', '8']);
  assert.strictEqual(BJ.getActions(r).split, true);
});

test('tur bittikten sonra hamle yapılamaz', () => {
  const r = newRound(['A', '5', 'K', '9']);
  assert.throws(() => BJ.hit(r));
  assert.deepStrictEqual(BJ.getActions(r), { hit: false, stand: false, double: false, split: false });
});

test('deste azalınca yeni tur başında karıştırılır', () => {
  const shoe = BJ.createShoe(6);
  shoe.cards.length = 50;
  assert.strictEqual(shoe.needsShuffle(), true);
  BJ.createRound({ bet: 10, chips: 100, shoe });
  assert.ok(shoe.cards.length > 200);
});
