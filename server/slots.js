/*
 * Slot makinesi (3 makaralı meyve makinesi). Tüm kurallar sunucuda:
 * sonuç crypto.randomInt ile seçilir, istemci sadece animasyonu gösterir.
 *
 * Her makara aynı şeritten çekilir (STRIP: 20 durak). Ödemeler "bahis çarpanı" olarak (bahis dahil toplam geri dönüş).
 *  - 3 aynı sembol: tablodaki çarpan
 *  - 7-7-7: JACKPOT (havuzun hepsi; sadece en yüksek bahisle oynarken), daha düşük bahisle 7-7-7 sabit çarpan öder
 *  - kiraz: 3 kiraz 8x, 2 kiraz 2x, 1 kiraz 1x (bahis iade)
 *  - Teorik geri dönüş ~%91 (%9 ev avantajı); evin kazancının %3'ü jackpot havuzuna girer
 */
'use strict';

const crypto = require('node:crypto');

const SYMBOLS = ['cherry', 'lemon', 'orange', 'grape', 'bell', 'bar', 'seven'];
const NAMES = { cherry: 'Kiraz', lemon: 'Limon', orange: 'Portakal', grape: 'Üzüm', bell: 'Çan', bar: 'BAR', seven: '7' };

// Bir makaradaki sembol dağılımı (toplam 20)
const WEIGHTS = { cherry: 4, lemon: 4, orange: 4, grape: 3, bell: 2, bar: 2, seven: 1 };
const STRIP = [];
for (const s of SYMBOLS) for (let i = 0; i < WEIGHTS[s]; i++) STRIP.push(s);

const BETS = [10, 25, 50, 100];
const JACKPOT_BET = BETS[BETS.length - 1];

// 3 aynı sembolün çarpanları
const TRIPLE = { lemon: 6, orange: 10, grape: 15, bell: 30, bar: 60, seven: 100, cherry: 8 };
const CHERRY2 = 2;
const CHERRY1 = 1;

function spin(rng) {
  const pick = rng || ((n) => crypto.randomInt(0, n));
  return [0, 1, 2].map(() => STRIP[pick(STRIP.length)]);
}

// Çarpanı bul. Jackpot durumunda { jackpot: true } döner (tutarı havuz belirler).
function evaluate(reels, bet) {
  const [a, b, c] = reels;
  if (a === b && b === c) {
    if (a === 'seven' && bet === JACKPOT_BET) return { multiplier: 0, jackpot: true, kind: 'seven' };
    return { multiplier: TRIPLE[a], jackpot: false, kind: a };
  }
  const cherries = reels.filter((s) => s === 'cherry').length;
  if (cherries === 2) return { multiplier: CHERRY2, jackpot: false, kind: 'cherry2' };
  if (cherries === 1) return { multiplier: CHERRY1, jackpot: false, kind: 'cherry1' };
  return { multiplier: 0, jackpot: false, kind: 'none' };
}

// Bilgi ekranı için ödeme tablosu
function paytable() {
  return {
    bets: BETS,
    jackpotBet: JACKPOT_BET,
    rows: [
      { symbols: ['seven', 'seven', 'seven'], text: 'JACKPOT (' + JACKPOT_BET + ' jetonla), diğer bahislerde ' + TRIPLE.seven + 'x' },
      { symbols: ['bar', 'bar', 'bar'], text: TRIPLE.bar + 'x' },
      { symbols: ['bell', 'bell', 'bell'], text: TRIPLE.bell + 'x' },
      { symbols: ['grape', 'grape', 'grape'], text: TRIPLE.grape + 'x' },
      { symbols: ['orange', 'orange', 'orange'], text: TRIPLE.orange + 'x' },
      { symbols: ['lemon', 'lemon', 'lemon'], text: TRIPLE.lemon + 'x' },
      { symbols: ['cherry', 'cherry', 'cherry'], text: TRIPLE.cherry + 'x' },
      { symbols: ['cherry', 'cherry', null], text: CHERRY2 + 'x (iki kiraz)' },
      { symbols: ['cherry', null, null], text: CHERRY1 + 'x (bir kiraz, bahis iade)' },
    ],
  };
}

module.exports = { SYMBOLS, NAMES, STRIP, BETS, JACKPOT_BET, TRIPLE, spin, evaluate, paytable };
