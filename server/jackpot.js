/*
 * Jackpot havuzu: tüm online masalar (blackjack + rulet) tek havuzu besler.
 *  - Besleme: bir turda krupiyenin (evin) kazancı varsa %3'ü (RAKE_PERCENT) havuza eklenir.
 *  - Düşme: slot makinesinde en yüksek bahisle 7-7-7 (bkz. slots.js). Kazanan havuzun hepsini alır, havuz tohum değerine döner.
 * Havuz veritabanında durur (sunucu yeniden başlasa da kaybolmaz); burada sadece anlık görüntüsü tutulur.
 */
'use strict';

const JACKPOT_SEED = 1000;
const RAKE_PERCENT = 3; // evin kazancının yüzde kaçı havuza girer

function createJackpot(store) {
  let pool = null; // önbellek; null = henüz okunmadı
  let carry = 0; // küsurat, yüzde birler cinsinden (kayan noktalı hata olmasın diye tam sayı)
  let loading = null;

  async function load() {
    if (pool !== null) return pool;
    if (!loading) {
      loading = store.jackpotGet(JACKPOT_SEED).then((p) => {
        pool = p;
        return p;
      });
    }
    return loading;
  }

  return {
    get pool() {
      return pool === null ? JACKPOT_SEED : pool;
    },
    load,
    // Evin bu turdaki net kazancını ver; havuza giren miktar döner
    async rake(houseNet) {
      if (!(houseNet > 0)) return 0;
      carry += houseNet * RAKE_PERCENT;
      const add = Math.floor(carry / 100);
      if (add <= 0) return 0;
      carry -= add * 100;
      pool = await store.jackpotAdd(add, JACKPOT_SEED);
      return add;
    },
    // Kazananlara öde. { amount, each } döner; kazanan yoksa null.
    async pay(userIds) {
      if (!userIds.length) return null;
      const r = await store.jackpotPay(userIds, JACKPOT_SEED);
      pool = r.pool;
      return { amount: r.amount, each: r.each };
    },
  };
}

module.exports = { createJackpot, JACKPOT_SEED, RAKE_PERCENT };
