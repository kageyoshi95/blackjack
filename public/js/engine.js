/*
 * Blackjack oyun motoru
 * ---------------------
 * Bu dosya sadece oyun KURALLARINI içerir (ekranla ilgisi yok).
 * Hem tarayıcıda (window.Blackjack) hem de Node.js'te (testler için) çalışır.
 * İleride online modda sunucu da aynı dosyayı kullanacak.
 *
 * Kurallar:
 *  - 6 desteli kasa (shoe), kart azalınca otomatik karıştırılır
 *  - Krupiye 17'de durur (soft 17 dahil)
 *  - Blackjack (ilk 2 kart 21) anında sonuçlanır ve 3:2 öder
 *  - Aynı değerdeki iki kart ayrılabilir (split), en fazla 4 el
 *  - Double down: ilk 2 kartta bahsi ikiye katla, tek kart al
 *  - As ayrılırsa her ele sadece 1 kart gelir
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Blackjack = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SUITS = ['♠', '♥', '♦', '♣'];
  const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

  // ---------- Kart ve el hesapları ----------

  function cardValue(rank) {
    if (rank === 'A') return 11;
    if (rank === 'K' || rank === 'Q' || rank === 'J' || rank === '10') return 10;
    return Number(rank);
  }

  // As 11 sayılır, 21'i geçerse 1'e düşer. soft = elde hâlâ 11 sayılan bir as var.
  function handValue(cards) {
    let total = 0;
    let aces = 0;
    for (const c of cards) {
      total += cardValue(c.rank);
      if (c.rank === 'A') aces++;
    }
    while (total > 21 && aces > 0) {
      total -= 10;
      aces--;
    }
    return { total, soft: aces > 0 };
  }

  function isBlackjack(cards) {
    return cards.length === 2 && handValue(cards).total === 21;
  }

  // ---------- Deste (shoe) ----------

  // Her karta benzersiz id verilir (arayüz hangi kartı gösterdiğini bununla takip eder)
  let nextCardId = 1;

  function buildCards(numDecks) {
    const cards = [];
    for (let d = 0; d < numDecks; d++) {
      for (const suit of SUITS) {
        for (const rank of RANKS) cards.push({ rank, suit, id: nextCardId++ });
      }
    }
    return cards;
  }

  function shuffleInPlace(arr, rng) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  function createShoe(numDecks, rng) {
    numDecks = numDecks || 6;
    rng = rng || Math.random;
    const shoe = {
      cards: [],
      numDecks,
      shuffle() {
        this.cards = shuffleInPlace(buildCards(numDecks), rng);
      },
      draw() {
        if (this.cards.length === 0) this.shuffle();
        return this.cards.pop();
      },
      needsShuffle() {
        return this.cards.length < numDecks * 52 * 0.25;
      },
    };
    shoe.shuffle();
    return shoe;
  }

  // Testler için: kartları verdiğin sırayla dağıtan sahte deste.
  function stackedShoe(cards) {
    return {
      cards: cards.slice().reverse(),
      draw() {
        if (this.cards.length === 0) throw new Error('Deste bitti');
        return this.cards.pop();
      },
      needsShuffle() {
        return false;
      },
    };
  }

  // ---------- El yardımcıları ----------

  function isBust(hand) {
    return handValue(hand.cards).total > 21;
  }

  // "Doğal" blackjack: ayrılmamış elde ilk iki kart 21
  function isNatural(hand) {
    return !hand.fromSplit && isBlackjack(hand.cards);
  }

  function newHand(bet) {
    return { cards: [], bet, doubled: false, fromSplit: false, done: false, result: null, payout: 0 };
  }

  // ---------- Tur (round) ----------

  /*
   * createRound({ bet, chips, shoe })
   *   bet   : bahis (jeton)
   *   chips : bahisten SONRA oyuncunun elinde kalan jeton (double/split için)
   *   shoe  : createShoe() ile üretilen deste
   * Kartlar dağıtılır; blackjack varsa tur hemen biter.
   */
  function createRound(opts) {
    const bet = opts.bet;
    const shoe = opts.shoe;
    if (!(bet > 0)) throw new Error('Bahis 0dan büyük olmalı');
    if (shoe.needsShuffle()) shoe.shuffle();

    const round = {
      shoe,
      bet,
      extraChips: opts.chips || 0,
      maxHands: opts.maxHands || 4,
      hands: [newHand(bet)],
      dealer: [],
      active: 0,
      phase: 'player', // 'player' | 'finished'
      dealerHidden: true,
      payout: 0, // tur sonunda oyuncuya geri dönen toplam jeton
      net: 0, // payout - toplam yatırılan bahis
      totalStaked: bet,
    };

    // Dağıtım sırası: oyuncu, krupiye, oyuncu, krupiye(kapalı)
    const p = round.hands[0].cards;
    p.push(shoe.draw());
    round.dealer.push(shoe.draw());
    p.push(shoe.draw());
    round.dealer.push(shoe.draw());

    // Krupiyenin açık kartı As ise önce sigorta sorulur (opts.insurance açıksa)
    if (opts.insurance && round.dealer[0].rank === 'A') {
      round.phase = 'insurance';
      round.insurance = { cost: Math.floor(bet / 2), bet: 0, payout: 0, decided: false };
      return round;
    }
    openingCheck(round);
    return round;
  }

  // Dağıtımdan sonra: oyuncuda ya da krupiyede blackjack varsa tur hemen biter
  function openingCheck(round) {
    if (isBlackjack(round.hands[0].cards) || isBlackjack(round.dealer)) {
      round.hands[0].done = true;
      round.active = 1;
      finish(round);
    }
  }

  // Sigorta kararı: bahsin yarısı kadar yan bahis. Krupiyede blackjack varsa 2:1 öder, yoksa kaybolur.
  function insure(round, take) {
    if (round.phase !== 'insurance') throw new Error('Şu an sigorta yapılamaz');
    const ins = round.insurance;
    if (take) {
      if (round.extraChips < ins.cost) throw new Error('Sigorta için yeterli jeton yok');
      round.extraChips -= ins.cost;
      ins.bet = ins.cost;
    }
    ins.decided = true;
    ins.payout = take && isBlackjack(round.dealer) ? ins.bet * 3 : 0; // yatırılan + 2:1
    round.phase = 'player';
    openingCheck(round);
    return round;
  }

  function finish(round) {
    round.phase = 'finished';
    round.dealerHidden = false;

    // Krupiye sadece yaşayan (batmamış, blackjack olmayan) el varsa kart çeker
    const needsDealer = round.hands.some((h) => !isBust(h) && !isNatural(h));
    if (needsDealer) {
      while (handValue(round.dealer).total < 17) round.dealer.push(round.shoe.draw());
    }

    const dealerTotal = handValue(round.dealer).total;
    const dealerBJ = isBlackjack(round.dealer);
    let payout = 0;
    let staked = 0;

    if (round.insurance) {
      staked += round.insurance.bet;
      payout += round.insurance.payout;
    }

    for (const h of round.hands) {
      const pv = handValue(h.cards).total;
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

    round.totalStaked = staked;
    round.payout = payout;
    round.net = payout - staked;
  }

  // Sıradaki oynanabilir ele geç; hepsi bittiyse turu bitir.
  function advance(round) {
    while (round.active < round.hands.length) {
      const h = round.hands[round.active];
      if (h.done || handValue(h.cards).total >= 21) {
        h.done = true;
        round.active++;
      } else {
        return;
      }
    }
    finish(round);
  }

  // ---------- Oyuncu hamleleri ----------

  function currentHand(round) {
    return round.phase === 'player' ? round.hands[round.active] : null;
  }

  function getActions(round) {
    const none = { hit: false, stand: false, double: false, split: false, insure: false, decline: false };
    if (round.phase === 'insurance') {
      return Object.assign(none, { insure: round.extraChips >= round.insurance.cost, decline: true });
    }
    const h = currentHand(round);
    if (!h) return none;
    const twoCards = h.cards.length === 2;
    const canAfford = round.extraChips >= h.bet;
    return {
      insure: false,
      decline: false,
      hit: true,
      stand: true,
      double: twoCards && canAfford,
      split:
        twoCards &&
        canAfford &&
        round.hands.length < round.maxHands &&
        cardValue(h.cards[0].rank) === cardValue(h.cards[1].rank),
    };
  }

  function hit(round) {
    const h = currentHand(round);
    if (!h) throw new Error('Şu an hamle yapılamaz');
    h.cards.push(round.shoe.draw());
    advance(round);
    return round;
  }

  function stand(round) {
    const h = currentHand(round);
    if (!h) throw new Error('Şu an hamle yapılamaz');
    h.done = true;
    advance(round);
    return round;
  }

  function doubleDown(round) {
    const h = currentHand(round);
    if (!h || !getActions(round).double) throw new Error('Double yapılamaz');
    round.extraChips -= h.bet;
    h.bet *= 2;
    h.doubled = true;
    h.cards.push(round.shoe.draw());
    h.done = true;
    advance(round);
    return round;
  }

  function split(round) {
    const h = currentHand(round);
    if (!h || !getActions(round).split) throw new Error('Split yapılamaz');
    round.extraChips -= h.bet;

    const second = newHand(h.bet);
    second.cards.push(h.cards.pop());
    h.fromSplit = true;
    second.fromSplit = true;
    h.cards.push(round.shoe.draw());
    second.cards.push(round.shoe.draw());
    round.hands.splice(round.active + 1, 0, second);

    // As ayrıldıysa her ele tek kart gelir, el hemen biter
    if (h.cards[0].rank === 'A') {
      h.done = true;
      second.done = true;
    }
    advance(round);
    return round;
  }

  // İstatistik için: tur genel olarak kazanç mı, kayıp mı, beraberlik mi?
  function roundOutcome(round) {
    if (round.net > 0) return 'win';
    if (round.net < 0) return 'lose';
    return 'push';
  }

  return {
    createShoe,
    stackedShoe,
    createRound,
    insure,
    getActions,
    hit,
    stand,
    doubleDown,
    split,
    handValue,
    isBlackjack,
    cardValue,
    roundOutcome,
  };
});
