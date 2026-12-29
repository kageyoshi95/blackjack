/*
 * Sunucuyla konuşan kısım. app.js sadece bu dosyadaki fonksiyonları çağırır.
 */
(function () {
  'use strict';

  async function call(method, url, body) {
    let res;
    try {
      res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: 'same-origin',
      });
    } catch (e) {
      const err = new Error('Sunucuya ulaşılamıyor. Sunucunun çalıştığından emin ol.');
      err.status = 0;
      throw err;
    }
    let data = null;
    try {
      data = await res.json();
    } catch (e) {
      /* gövde yok */
    }
    if (!res.ok) {
      const err = new Error((data && data.error) || 'Bir hata oluştu (' + res.status + ').');
      err.status = res.status;
      throw err;
    }
    return data;
  }

  window.BJApi = {
    // Giriş yapılmamışsa null döner
    me: async () => {
      try {
        return await call('GET', '/api/me');
      } catch (e) {
        if (e.status === 401) return null;
        throw e;
      }
    },
    register: (username, password) => call('POST', '/api/register', { username, password }),
    login: (username, password) => call('POST', '/api/login', { username, password }),
    logout: () => call('POST', '/api/logout', {}),
    saveTheme: (theme) => call('PUT', '/api/theme', { theme }),
    deal: (bet) => call('POST', '/api/bot/deal', { bet }),
    act: (action) => call('POST', '/api/bot/action', { action }),
    refill: () => call('POST', '/api/refill', {}),
    daily: () => call('POST', '/api/daily', {}),
    leaderboard: () => call('GET', '/api/leaderboard'),
    tables: () => call('GET', '/api/online/tables'),
    joinTable: (table) => call('POST', '/api/online/join', { table }),
    leaveTable: () => call('POST', '/api/online/leave', {}),
    tableBet: (amount) => call('POST', '/api/online/bet', { amount }),
    tableInsure: (take) => call('POST', '/api/online/insure', { take }),
    tableChat: (text) => call('POST', '/api/online/chat', { text }),
    poolInfo: () => call('GET', '/api/pool'),
    poolCreate: (stake) => call('POST', '/api/pool/create', { stake }),
    poolJoin: (id) => call('POST', '/api/pool/join', { id }),
    poolLeave: () => call('POST', '/api/pool/leave', {}),
    poolShoot: (angle, power, cue) => call('POST', '/api/pool/shoot', { angle, power, cue }),
    poolMe: () => call('GET', '/api/pool/me'),
    slotsInfo: () => call('GET', '/api/slots'),
    slotSpin: (machine, bet) => call('POST', '/api/slots/spin', { machine, bet }),
    adminMute: (name, off) => call('POST', '/api/admin/mute', { name, off: !!off }),
    transfer: (name, amount) => call('POST', '/api/transfer', { name, amount }),
    adminGrant: (name, amount) => call('POST', '/api/admin/grant', { name, amount }),
    adminKick: (name) => call('POST', '/api/admin/kick', { name }),
    rouletteCommand: (body) => call('POST', '/api/online/roulette', body),
    tableAct: (action) => call('POST', '/api/online/action', { action }),
  };
})();
