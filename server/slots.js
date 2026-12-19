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

const TRIPLE = { lemon: 6, orange: 10, grape: 15, bell: 30, bar: 60, seven: 100, cherry: 8 };
const CHERRY2 = 2;
const CHERRY1 = 1;

// ---- Makineler (jackpot lobisi) ----
// m3: klasik 3 makara (aynı sembol sırası 3'lü, kiraz herhangi bir yerde).
// m5/m7: soldan başlayan ardışık aynı sembol dizisi öder; dizi uzadıkça çarpan büyür.
//   Çarpan = TRIPLE[sembol] x RUN[uzunluk]. Soldan 1-2 kiraz: 1x / 2x.
//   Jackpot: en yüksek bahisle soldan JACKPOT_RUN adet 7.
// Her makinenin kendi ağırlık tablosu ve bahisleri var; teorik geri dönüş ~%92.
const W3 = WEIGHTS;
const W57 = { cherry: 3, lemon: 4, orange: 4, grape: 3, bell: 2, bar: 2, seven: 2 };
function stripOf(w) {
  const out = [];
  for (const sym of SYMBOLS) for (let i = 0; i < w[sym]; i++) out.push(sym);
  return out;
}
const MACHINES = {
  m3: { id: 'm3', name: 'Klasik', reels: 3, bets: [10, 25, 50, 100], weights: W3, jackpotRun: 3, run: null },
  m5: { id: 'm5', name: 'Mega', reels: 5, bets: [100, 250, 500, 1000], weights: W57, jackpotRun: 4, run: { 3: 1, 4: 5, 5: 20 } },
  m7: { id: 'm7', name: 'Kraliyet', reels: 7, bets: [500, 1000, 2500, 5000], weights: W57, jackpotRun: 4, run: { 3: 1, 4: 5, 5: 12, 6: 20, 7: 250 } },
};
for (const m of Object.values(MACHINES)) {
  m.strip = stripOf(m.weights);
  m.jackpotBet = m.bets[m.bets.length - 1];
}
const machineOf = (id) => MACHINES[id || 'm3'] || null;

const BETS = MACHINES.m3.bets;
const JACKPOT_BET = MACHINES.m3.jackpotBet;

function spin(rng, machineId) {
  const m = machineOf(machineId) || MACHINES.m3;
  const pick = rng || ((n) => crypto.randomInt(0, n));
  return Array.from({ length: m.reels }, () => m.strip[pick(m.strip.length)]);
}

// Soldan başlayan ardışık aynı sembol dizisinin uzunluğu
function leadingRun(reels) {
  let k = 1;
  while (k < reels.length && reels[k] === reels[0]) k++;
  return k;
}

// Çarpanı bul. Jackpot durumunda { jackpot: true } döner (tutarı havuz belirler).
function evaluate(reels, bet, machineId) {
  const m = machineOf(machineId) || MACHINES.m3;
  if (m.reels === 3) {
    const [a, b, c] = reels;
    if (a === b && b === c) {
      if (a === 'seven' && bet === m.jackpotBet) return { multiplier: 0, jackpot: true, kind: 'seven' };
      return { multiplier: TRIPLE[a], jackpot: false, kind: a };
    }
    const cherries = reels.filter((x) => x === 'cherry').length;
    if (cherries === 2) return { multiplier: CHERRY2, jackpot: false, kind: 'cherry2' };
    if (cherries === 1) return { multiplier: CHERRY1, jackpot: false, kind: 'cherry1' };
    return { multiplier: 0, jackpot: false, kind: 'none' };
  }
  const sym = reels[0];
  const k = leadingRun(reels);
  if (sym === 'seven' && k >= m.jackpotRun && bet === m.jackpotBet) return { multiplier: 0, jackpot: true, kind: 'seven', run: k };
  if (k >= 3) return { multiplier: TRIPLE[sym] * m.run[k], jackpot: false, kind: sym, run: k };
  if (sym === 'cherry') return { multiplier: k === 2 ? CHERRY2 : CHERRY1, jackpot: false, kind: k === 2 ? 'cherry2' : 'cherry1', run: k };
  return { multiplier: 0, jackpot: false, kind: 'none', run: k };
}

// Teorik geri dönüş (jackpot yerine sabit çarpan sayılır); testler ve bilgi için
function theoreticalRtp(machineId) {
  const m = machineOf(machineId);
  if (m.reels === 3) {
    let ret = 0;
    for (const a of m.strip) for (const b of m.strip) for (const c of m.strip) ret += evaluate([a, b, c], 0, 'm3').multiplier;
    return ret / m.strip.length ** 3;
  }
  let r = 0;
  const n = m.strip.length;
  for (const sym of SYMBOLS) {
    const p = m.weights[sym] / n;
    for (let k = 1; k <= m.reels; k++) {
      const pk = k < m.reels ? Math.pow(p, k) * (1 - p) : Math.pow(p, m.reels);
      r += pk * evaluate(Array.from({ length: m.reels }, (_, i) => (i < k ? sym : 'none')), 0, machineId).multiplier;
    }
  }
  return r;
}

function paytableOf(m) {
  const j = m.jackpotBet;
  const rows = [];
  const seq = (sym, k) => Array.from({ length: k }, () => sym);
  if (m.reels === 3) {
    rows.push({ symbols: seq('seven', 3), text: 'JACKPOT (' + j + ' jetonla), diğer bahislerde ' + TRIPLE.seven + 'x' });
    for (const sym of ['bar', 'bell', 'grape', 'orange', 'lemon', 'cherry']) rows.push({ symbols: seq(sym, 3), text: TRIPLE[sym] + 'x' });
    rows.push({ symbols: ['cherry', 'cherry', null], text: CHERRY2 + 'x (iki kiraz)' });
    rows.push({ symbols: ['cherry', null, null], text: CHERRY1 + 'x (bir kiraz, bahis iade)' });
  } else {
    rows.push({ symbols: seq('seven', m.jackpotRun), text: 'JACKPOT (' + j + ' jetonla, soldan ' + m.jackpotRun + ' veya daha fazla 7)' });
    for (const sym of ['seven', 'bar', 'bell', 'grape', 'orange', 'lemon', 'cherry']) {
      rows.push({ symbols: seq(sym, 3), text: '3 sembol ' + TRIPLE[sym] * m.run[3] + 'x' });
    }
    const ks = Object.keys(m.run).map(Number).filter((k) => k > 3);
    rows.push({ symbols: [null], text: 'Soldan ardışık sembol uzadıkça çarpan büyür: ' + ks.map((k) => k + 'lü ×' + m.run[k]).join(', ') + ' (3lü çarpanın katı)' });
    rows.push({ symbols: ['cherry', 'cherry', null], text: CHERRY2 + 'x (soldan iki kiraz)' });
    rows.push({ symbols: ['cherry', null], text: CHERRY1 + 'x (soldan bir kiraz, bahis iade)' });
  }
  return rows;
}

// Bilgi ekranı için ödeme tablosu (eski: tek makine) ve makine listesi
function paytable() {
  const m = MACHINES.m3;
  return { bets: m.bets, jackpotBet: m.jackpotBet, rows: paytableOf(m), machines: machineList() };
}
function machineList() {
  return Object.values(MACHINES).map((m) => ({ id: m.id, name: m.name, reels: m.reels, bets: m.bets, jackpotBet: m.jackpotBet, rows: paytableOf(m) }));
}

module.exports = { SYMBOLS, NAMES, STRIP, BETS, JACKPOT_BET, TRIPLE, MACHINES, machineOf, spin, evaluate, paytable, machineList, theoreticalRtp };
