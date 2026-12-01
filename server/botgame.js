/*
 * Bota karşı oyun: tüm turlar SUNUCUDA oynanır.
 * Tarayıcı sadece "hit", "stand" gibi hamle isteği yollar; kartları ve sonucu sunucu belirler.
 * Krupiyenin kapalı kartı tur bitene kadar tarayıcıya hiç gönderilmez.
 */
'use strict';

const crypto = require('node:crypto');
const BJ = require('../public/js/engine.js');

const MIN_BET = 10;
const MAX_BET = 1000000;

class GameError extends Error {}

function createGameManager() {
  // kullanıcı id -> { shoe, round }
  const games = new Map();

  function gameOf(userId) {
    let g = games.get(userId);
    if (!g) {
      g = { shoe: BJ.createShoe(6), round: null };
      games.set(userId, g);
    }
    return g;
  }

  function activeRound(userId) {
    const g = games.get(userId);
    return g && g.round && (g.round.phase === 'player' || g.round.phase === 'insurance') ? g.round : null;
  }

  function deal(userId, chips, bet) {
    if (!Number.isInteger(bet) || bet < MIN_BET || bet > MAX_BET) {
      throw new GameError('Geçersiz bahis (en az ' + MIN_BET + ' jeton).');
    }
    if (bet > chips) throw new GameError('Yeterli jetonun yok.');
    if (activeRound(userId)) throw new GameError('Devam eden bir tur var.');

    const g = gameOf(userId);
    // Bahis, tur bitene kadar veritabanından düşülmez; masadaki kalan jeton chips - bet
    const round = BJ.createRound({ bet, chips: chips - bet, shoe: g.shoe, insurance: true });
    round.rid = crypto.randomUUID();
    g.round = round;
    return round;
  }

  function act(userId, kind) {
    const round = activeRound(userId);
    if (!round) throw new GameError('Devam eden tur yok.');
    if (kind === 'insure' || kind === 'decline') {
      if (round.phase !== 'insurance') throw new GameError('Şu an sigorta sorulmuyor.');
      if (kind === 'insure' && round.extraChips < round.insurance.cost) throw new GameError('Sigorta için yeterli jetonun yok.');
      BJ.insure(round, kind === 'insure');
      return round;
    }
    if (round.phase !== 'player') throw new GameError('Önce sigorta kararını ver.');
    const fn = { hit: BJ.hit, stand: BJ.stand, double: BJ.doubleDown, split: BJ.split }[kind];
    if (!fn) throw new GameError('Bilinmeyen hamle.');
    if (!BJ.getActions(round)[kind]) throw new GameError('Bu hamle şu an yapılamaz.');
    fn(round);
    return round;
  }

  return { deal, act, activeRound, lastRound: (userId) => (games.get(userId) || {}).round || null };
}

// Tarayıcıya giden hali: shoe yok, kapalı kart gizli
function publicRound(r) {
  if (!r) return null;
  return {
    rid: r.rid,
    bet: r.bet,
    phase: r.phase,
    active: r.active,
    dealerHidden: r.dealerHidden,
    extraChips: r.extraChips,
    payout: r.payout,
    net: r.net,
    totalStaked: r.totalStaked,
    insurance: r.insurance ? { cost: r.insurance.cost, bet: r.insurance.bet, payout: r.insurance.payout, decided: r.insurance.decided } : null,
    hands: r.hands.map((h) => ({
      cards: h.cards,
      bet: h.bet,
      doubled: h.doubled,
      fromSplit: h.fromSplit,
      done: h.done,
      result: h.result,
      payout: h.payout,
    })),
    dealer: r.dealer.map((c, i) => (r.dealerHidden && i === 1 ? { id: c.id, hidden: true } : c)),
    actions: BJ.getActions(r),
  };
}

module.exports = { createGameManager, publicRound, GameError, MIN_BET, BJ };
