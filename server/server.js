/*
 * Blackjack sunucusu.
 *   Yerelde (SQLite):   node server/server.js            ->  http://localhost:3000
 *   Canlıda (Postgres): DATABASE_URL=... node server/server.js
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const auth = require('./auth');
const slots = require('./slots');
const { createGameManager, publicRound, GameError, MIN_BET, BJ } = require('./botgame');
const { createOnlineManager } = require('./table');
const { createPoolManager } = require('./pool');

const START_CHIPS = 1000;
const REFILL_CHIPS = 500;
const MUTE_MS = 2 * 60 * 1000;
const KICK_BAN_MS = 2 * 60 * 1000; // admin attıktan sonra oyuncu 2 dakika geri giremez
const DAILY_CHIPS = 1000; // günlük ücretsiz jeton
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;

const MAX_FAILS = 5; // art arda hatalı şifre
const LOCK_MS = 60 * 1000;

const HEARTBEAT_MS = 5000; // "hayattayım" sinyali (sadece bahse konmuş jeton varken)
const INSTANCE_STALE_MS = 20000; // bu süre sinyal gelmeyen sunucu ölü sayılır (Postgres)

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'none'",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function createApp(options) {
  const opts = options || {};
  const publicDir = path.resolve(opts.publicDir || path.join(__dirname, '..', 'public'));
  const secureCookies = !!opts.secureCookies;
  const trustProxy = !!opts.trustProxy;
  const bootId = crypto.randomUUID();
  const now = opts.now || (() => Date.now());
  // Gün, Türkiye saatine göre (UTC+3) gece yarısı değişir
  const dayKey = () => Math.floor((now() + 3 * 3600 * 1000) / 86400000);

  // ---------- Veritabanı: dışarıdan verilen, Postgres (DATABASE_URL) ya da SQLite ----------
  let store = opts.store;
  const ownsStore = !store;
  let usingPg = false;
  if (!store && opts.databaseUrl) {
    const { createPgStore, createPgPool } = require('./pgdb');
    store = createPgStore(createPgPool(opts.databaseUrl), { bootId });
    usingPg = true;
  } else if (!store) {
    const { openDb, createStore } = require('./db');
    store = createStore(openDb(opts.dbFile || ':memory:'), { bootId });
  } else {
    usingPg = !!opts.storeIsRemote;
  }
  // Tek sunuculu yerel kullanımda (SQLite) başka sunucuların emaneti hemen ölü sayılır;
  // Postgres'te eski/yeni sunucu kısa süre birlikte çalışabildiği için sinyal beklenir.
  const staleMs = opts.instanceStaleMs !== undefined ? opts.instanceStaleMs : usingPg ? INSTANCE_STALE_MS : 0;

  const games = createGameManager();
  const online = createOnlineManager({
    store,
    timing: opts.onlineTiming,
    shoeFactory: opts.shoeFactory,
    // Masa her güncellendiğinde oyuncuya güncel jeton/istatistik de gönderilir
    payload: (userId, tableView, userRow) => ({ user: userRow ? publicUser(userRow) : null, table: tableView }),
  });
  const poolEnabled = opts.poolEnabled != null ? !!opts.poolEnabled : process.env.POOL_ENABLED === '1';
  const pool = createPoolManager(store, {
    stakes: opts.poolStakes || (process.env.POOL_STAKES ? process.env.POOL_STAKES.split(',').map(Number).filter((n) => n > 0) : undefined),
    timing: opts.poolTiming,
    rng: opts.poolRng,
  });
  const TRANSFER_MIN = 100;
  const TRANSFER_MAX = 1000000;
  const TRANSFER_MIN_PLAYED = Number(process.env.TRANSFER_MIN_PLAYED != null ? process.env.TRANSFER_MIN_PLAYED : 10);
  const slotBusy = new Set(); // aynı anda iki slot çevirmesi olmasın
  const busyElsewhere = (userId) => {
    if (online.tableOf(userId)) return 'Online masadayken bilardo oynayamazsın. Önce masadan ayrıl.';
    if (games.activeRound(userId)) return 'Devam eden bir bot turu var.';
    if (slotBusy.has(userId)) return 'Slot çevirmesi bitmedi.';
    return null;
  };
  const fails = new Map(); // kullanıcı adı -> { count, until }

  // ---------- Yardımcılar ----------

  function clientIp(req) {
    if (trustProxy && req.headers['x-forwarded-for']) {
      return String(req.headers['x-forwarded-for']).split(',')[0].trim();
    }
    return req.socket.remoteAddress || 'unknown';
  }

  function publicUser(u) {
    let theme = null;
    try {
      theme = u.theme ? JSON.parse(u.theme) : null;
    } catch (e) {
      theme = null;
    }
    return {
      name: u.display_name,
      chips: u.chips,
      stats: { played: u.played, won: u.won, lost: u.lost, draw: u.draw },
      theme,
      dailyAvailable: (u.last_daily || 0) < dayKey(),
      dailyChips: DAILY_CHIPS,
      refillAvailable: u.chips < MIN_BET,
      refillChips: REFILL_CHIPS,
      admin: !!u.is_admin,
    };
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > 10000) {
          reject(new HttpError(413, 'İstek çok büyük.'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (data === null || typeof data !== 'object' || Array.isArray(data)) {
            return reject(new HttpError(400, 'Geçersiz istek.'));
          }
          resolve(data);
        } catch (e) {
          reject(new HttpError(400, 'Geçersiz JSON.'));
        }
      });
      req.on('error', reject);
    });
  }

  function cookieString(value, maxAgeSec) {
    return (
      'sid=' + value + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + maxAgeSec + (secureCookies ? '; Secure' : '')
    );
  }

  async function startSession(ctx, userId) {
    const token = auth.newToken();
    await store.createSession(userId, auth.sha256(token), Date.now() + SESSION_MS);
    ctx.setCookie = cookieString(token, SESSION_MS / 1000);
  }

  async function requireUser(ctx) {
    const token = auth.parseCookies(ctx.req.headers.cookie).sid;
    const user = token ? await store.findUserBySession(auth.sha256(token)) : null;
    if (!user) throw new HttpError(401, 'Giriş gerekli.');
    return user;
  }

  // Tur bittiyse jeton ve istatistikleri tek seferde veritabanına yaz
  async function settleIfNeeded(user, round) {
    if (round && round.phase === 'finished' && !round.settled) {
      round.settled = true;
      await store.applyRound(user.id, round.extraChips + round.payout, BJ.roundOutcome(round));
    }
  }

  async function state(userId, round) {
    const u = await store.findUserById(userId);
    return { user: publicUser(u), round: publicRound(round), tableId: online.tableOf(userId) };
  }

  // ---------- API ----------

  const routes = {
    'POST /api/register': async (ctx) => {
      const { username, password } = ctx.body;
      const err = auth.validateUsername(username) || auth.validatePassword(password);
      if (err) throw new HttpError(400, err);
      if (await store.findUserByName(username)) throw new HttpError(409, 'Bu kullanıcı adı alınmış.');

      const { salt, hash } = await auth.hashPassword(password);
      let id;
      try {
        id = await store.createUser({ username, passSalt: salt, passHash: hash, chips: START_CHIPS });
      } catch (e) {
        throw new HttpError(409, 'Bu kullanıcı adı alınmış.');
      }
      await startSession(ctx, id);
      ctx.status = 201;
      return state(id, null);
    },

    'POST /api/login': async (ctx) => {
      const { username, password } = ctx.body;
      if (typeof username !== 'string' || typeof password !== 'string') {
        throw new HttpError(400, 'Kullanıcı adı ve şifre gerekli.');
      }
      // Kilit kullanıcı adına bağlı: arkadaki sunucu IP'yi sahte gösterse bile bir hesaba dakikada en çok 5 deneme yapılır
      const key = username.toLowerCase();
      const rec = fails.get(key);
      if (rec && rec.until > Date.now()) {
        throw new HttpError(429, 'Çok fazla hatalı deneme. Biraz bekleyip tekrar dene.');
      }

      const user = await store.findUserByName(username);
      const ok = user
        ? await auth.verifyPassword(password, user.pass_salt, user.pass_hash)
        : await auth.fakeVerify(password);

      if (!ok) {
        // Kilit süresi dolduysa sayaç sıfırlanır; değilse hatalar birikir
        let count = rec ? rec.count : 0;
        if (rec && rec.until && rec.until <= Date.now()) count = 0;
        count += 1;
        fails.set(key, { count, until: count >= MAX_FAILS ? Date.now() + LOCK_MS : 0 });
        if (fails.size > 5000) fails.clear(); // bellek şişmesin
        throw new HttpError(401, 'Kullanıcı adı veya şifre hatalı.');
      }
      fails.delete(key);
      await startSession(ctx, user.id);
      return state(user.id, games.activeRound(user.id));
    },

    'POST /api/logout': async (ctx) => {
      try {
        await online.leave((await requireUser(ctx)).id); // masadaysa koltuğu boşalt
      } catch (e) {
        /* zaten girişli değil */
      }
      const token = auth.parseCookies(ctx.req.headers.cookie).sid;
      if (token) await store.deleteSession(auth.sha256(token));
      ctx.setCookie = cookieString('', 0);
      return { ok: true };
    },

    'GET /api/me': async (ctx) => {
      const user = await requireUser(ctx);
      return state(user.id, games.activeRound(user.id));
    },

    'PUT /api/theme': async (ctx) => {
      const user = await requireUser(ctx);
      const t = ctx.body.theme;
      const hex = /^#[0-9a-fA-F]{6}$/;
      if (
        !t ||
        typeof t.preset !== 'string' ||
        !/^[a-z]{1,12}$/.test(t.preset) ||
        !hex.test(t.felt) ||
        !hex.test(t.accent) ||
        !hex.test(t.back)
      ) {
        throw new HttpError(400, 'Geçersiz tema.');
      }
      const clean = { preset: t.preset, felt: t.felt, accent: t.accent, back: t.back };
      await store.setTheme(user.id, JSON.stringify(clean));
      online.refreshUser(user.id, await store.findUserById(user.id));
      return state(user.id, games.activeRound(user.id));
    },

    'POST /api/bot/deal': async (ctx) => {
      const user = await requireUser(ctx);
      if (online.tableOf(user.id)) throw new GameError('Online masadayken botla oynayamazsın. Önce masadan ayrıl.');
      if (pool.inMatch(user.id)) throw new GameError('Bilardo maçındayken botla oynayamazsın.');
      const round = games.deal(user.id, user.chips, ctx.body.bet);
      await settleIfNeeded(user, round);
      return state(user.id, round);
    },

    'POST /api/bot/action': async (ctx) => {
      const user = await requireUser(ctx);
      const round = games.act(user.id, ctx.body.action);
      await settleIfNeeded(user, round);
      return state(user.id, round);
    },

    'POST /api/daily': async (ctx) => {
      const user = await requireUser(ctx);
      if (online.tableOf(user.id)) throw new GameError('Masadayken günlük jeton alınamaz. Önce masadan ayrıl.');
      if (pool.inMatch(user.id)) throw new GameError('Bilardo maçındayken günlük jeton alınamaz.');
      if (games.activeRound(user.id)) throw new GameError('Devam eden bir tur var.');
      const row = await store.claimDaily(user.id, dayKey(), DAILY_CHIPS);
      if (!row) throw new GameError('Bugünkü jetonunu zaten aldın. Yarın tekrar gel!');
      return state(user.id, null);
    },

    'GET /api/leaderboard': async (ctx) => {
      const user = await requireUser(ctx);
      const rows = await store.topPlayers(10);
      return {
        players: rows.map((r, i) => ({
          rank: i + 1,
          name: r.display_name,
          chips: r.chips,
          played: r.played,
          won: r.won,
          you: r.id === user.id,
        })),
      };
    },

    // ---- Online masalar ----
    'GET /api/online/tables': async (ctx) => {
      const user = await requireUser(ctx);
      return { tables: online.list(), tableId: online.tableOf(user.id), jackpot: online.jackpotPool() };
    },

    'POST /api/online/join': async (ctx) => {
      const user = await requireUser(ctx);
      const id = ctx.body.table;
      if (typeof id !== 'string' || !/^[tr][0-9]{1,3}$/.test(id)) throw new HttpError(400, 'Geçersiz masa.');
      if (games.activeRound(user.id)) throw new GameError('Devam eden bot turunu bitir, sonra masaya katıl.');
      if (pool.inMatch(user.id)) throw new GameError('Bilardo maçındayken masaya katılamazsın.');
      await online.join(user, id);
      return { tableId: online.tableOf(user.id) };
    },

    // Admin: oyuncuyu masasından at (kısa süre geri giremez)
    'POST /api/admin/kick': async (ctx) => {
      const user = await requireUser(ctx);
      if (!user.is_admin) throw new HttpError(403, 'Bu işlem için yetkin yok.');
      const name = ctx.body.name;
      if (typeof name !== 'string' || !name || name.length > 40) throw new HttpError(400, 'Geçersiz kullanıcı.');
      const r = await online.kickByName(user.id, name, KICK_BAN_MS);
      if (!r) throw new HttpError(404, 'Bu kullanıcı şu an bir masada değil.');
      return { ok: true, name: r.name };
    },

    // Oyuncudan oyuncuya jeton gönderme. Çoklu hesapla jeton taşımayı zorlaştırmak için gönderenin en az
    // TRANSFER_MIN_PLAYED tur oynamış olması gerekir (admin hariç).
    'POST /api/transfer': async (ctx) => {
      const user = await requireUser(ctx);
      const name = typeof ctx.body.name === 'string' ? ctx.body.name.trim() : '';
      const amount = Number(ctx.body.amount);
      if (!name) throw new GameError('Kime göndereceğini yaz.');
      if (!Number.isInteger(amount) || amount < TRANSFER_MIN || amount > TRANSFER_MAX) {
        throw new GameError('Tutar ' + TRANSFER_MIN + ' ile ' + TRANSFER_MAX.toLocaleString('tr-TR') + ' arasında bir tam sayı olmalı.');
      }
      const busy = busyElsewhere(user.id);
      if (busy || pool.inMatch(user.id)) throw new GameError('Oyundayken jeton gönderemezsin. Önce oyundan çık.');
      if (!user.is_admin && (user.played || 0) < TRANSFER_MIN_PLAYED) {
        throw new GameError('Jeton göndermek için en az ' + TRANSFER_MIN_PLAYED + ' tur oynamış olmalısın.');
      }
      const target = (await store.findUserByName(name.toLowerCase())) || (await store.findUserByName(name));
      if (!target) throw new HttpError(404, 'Böyle bir kullanıcı yok.');
      if (target.id === user.id) throw new GameError('Kendine jeton gönderemezsin.');
      // Önce gönderenden düş (bakiye yetmezse işlem yapılmaz), sonra alıcıya ekle; alıcıya eklenemezse iade et
      if (!(await store.addChips(user.id, -amount))) throw new GameError('Bakiyen yetersiz.');
      if (!(await store.addChips(target.id, amount))) {
        await store.addChips(user.id, amount);
        throw new GameError('Gönderilemedi, jetonun iade edildi.');
      }
      return { ok: true, to: target.display_name, user: publicUser(await store.findUserById(user.id)) };
    },

    // Admin: bir oyuncuya (ya da kendine) jeton ekler. Tutar 1 .. 1.000.000.000
    'POST /api/admin/grant': async (ctx) => {
      const user = await requireUser(ctx);
      if (!user.is_admin) throw new HttpError(403, 'Bu işlem için yetkin yok.');
      const name = typeof ctx.body.name === 'string' && ctx.body.name.trim() ? ctx.body.name.trim() : user.display_name;
      const amount = Math.floor(Number(ctx.body.amount));
      if (!Number.isFinite(amount) || amount < 1 || amount > 1e9) throw new HttpError(400, 'Tutar 1 ile 1.000.000.000 arasında olmalı.');
      const target = await store.findUserByName(name.toLowerCase()) || await store.findUserByName(name);
      if (!target) throw new HttpError(404, 'Böyle bir kullanıcı yok.');
      if (!(await store.addChips(target.id, amount))) throw new HttpError(400, 'Jeton eklenemedi.');
      const fresh = await store.findUserById(target.id);
      return { ok: true, name: fresh.display_name, chips: fresh.chips, user: publicUser(await store.findUserById(user.id)) };
    },

    // Admin: oyuncuyu sohbette 2 dk susturur (masada kalır). off:true ile kaldırır.
    'POST /api/admin/mute': async (ctx) => {
      const user = await requireUser(ctx);
      if (!user.is_admin) throw new HttpError(403, 'Bu işlem için yetkin yok.');
      const name = ctx.body.name;
      if (typeof name !== 'string' || !name || name.length > 40) throw new HttpError(400, 'Geçersiz kullanıcı.');
      const r = online.muteByName(user.id, name, MUTE_MS, ctx.body.off === true);
      if (!r) throw new HttpError(404, 'Bu kullanıcı şu an bir masada değil.');
      return { ok: true, name: r.name };
    },

    // ---- Bilardo düellosu ----
    // Bilardo şimdilik kapalı: POOL_ENABLED=1 ile açılır
    'GET /api/pool': async (ctx) => {
      const user = await requireUser(ctx);
      return Object.assign(pool.list(user.id), { user: publicUser(user) });
    },
    'POST /api/pool/create': async (ctx) => {
      const user = await requireUser(ctx);
      const stake = ctx.body.stake;
      if (!Number.isInteger(stake)) throw new HttpError(400, 'Geçersiz bahis.');
      const busy = busyElsewhere(user.id);
      if (busy) throw new GameError(busy);
      const r = await pool.create(user, stake);
      return { id: r.id, user: publicUser(await store.findUserById(user.id)) };
    },
    'POST /api/pool/join': async (ctx) => {
      const user = await requireUser(ctx);
      if (typeof ctx.body.id !== 'string' || !/^p[0-9]{1,9}$/.test(ctx.body.id)) throw new HttpError(400, 'Geçersiz meydan okuma.');
      const busy = busyElsewhere(user.id);
      if (busy) throw new GameError(busy);
      const r = await pool.join(user, ctx.body.id);
      return { id: r.id, user: publicUser(await store.findUserById(user.id)) };
    },
    'POST /api/pool/leave': async (ctx) => {
      const user = await requireUser(ctx);
      await pool.leave(user.id);
      return { ok: true, user: publicUser(await store.findUserById(user.id)) };
    },
    'POST /api/pool/shoot': async (ctx) => {
      const user = await requireUser(ctx);
      const b = ctx.body;
      const cue = b.cue && typeof b.cue === 'object' ? { x: Number(b.cue.x), y: Number(b.cue.y) } : null;
      await pool.shoot(user.id, { angle: Number(b.angle), power: Number(b.power), cue });
      return { ok: true };
    },
    'GET /api/pool/me': async (ctx) => {
      const user = await requireUser(ctx);
      return { match: pool.view(user.id), user: publicUser(await store.findUserById(user.id)) };
    },

    'POST /api/online/leave': async (ctx) => {
      await online.leave((await requireUser(ctx)).id);
      return { ok: true };
    },

    'POST /api/online/bet': async (ctx) => {
      const user = await requireUser(ctx);
      await online.bet(user.id, ctx.body.amount);
      return { ok: true };
    },

    'POST /api/online/chat': async (ctx) => {
      const user = await requireUser(ctx);
      online.chat(user.id, ctx.body.text);
      return { ok: true };
    },

    'POST /api/online/insure': async (ctx) => {
      const user = await requireUser(ctx);
      if (typeof ctx.body.take !== 'boolean') throw new HttpError(400, 'Geçersiz istek.');
      await online.insure(user.id, ctx.body.take);
      return { ok: true };
    },

    'POST /api/online/roulette': async (ctx) => {
      const user = await requireUser(ctx);
      await online.command(user.id, ctx.body);
      return { ok: true };
    },

    'POST /api/online/action': async (ctx) => {
      const user = await requireUser(ctx);
      await online.act(user.id, ctx.body.action);
      return { ok: true };
    },

    // Jetonu biten oyuncuya çek (ana menüden). Eski adres de çalışır.
    // ---- Slot makinesi ----
    'GET /api/slots': async (ctx) => {
      await requireUser(ctx);
      return Object.assign(slots.paytable(), { pool: online.jackpotPool() });
    },

    'POST /api/slots/spin': async (ctx) => {
      const user = await requireUser(ctx);
      const bet = ctx.body.bet;
      const machine = slots.machineOf(ctx.body.machine === undefined ? 'm3' : ctx.body.machine);
      if (!machine) throw new GameError('Geçersiz makine.');
      if (!machine.bets.includes(bet)) throw new GameError('Geçersiz bahis.');
      // Masadayken emanet karışmasın; bot turu da bitmeli
      if (online.tableOf(user.id)) throw new GameError('Masadayken slot oynanamaz. Önce masadan ayrıl.');
      if (pool.inMatch(user.id)) throw new GameError('Bilardo maçındayken slot oynanamaz.');
      if (games.activeRound(user.id)) throw new GameError('Devam eden bir tur var.');
      if (slotBusy.has(user.id)) throw new GameError('Önceki çevirme bitmedi.');
      slotBusy.add(user.id);
      try {
        // Bahis emanete alınır; sonuç yazılınca ödenir, arada sunucu çökerse iade edilir
        if (!(await store.stake(user.id, bet))) throw new GameError('Jetonun yetmiyor.');
        const reels = slots.spin(opts.slotRng, machine.id);
        const ev = slots.evaluate(reels, bet, machine.id);
        let payout = ev.multiplier * bet;
        let jackpotWin = 0;
        if (ev.jackpot) {
          const r = await online.jackpotPay([user.id]); // havuz tek işlemde hesaba yatar
          jackpotWin = r ? r.amount : 0;
        } else {
          await online.jackpotRake(bet - payout);
        }
        const total = payout + jackpotWin;
        const row = await store.settle(user.id, payout, total > bet ? 'win' : total < bet ? 'lose' : 'push');
        return { machine: machine.id, reels, bet, payout: total, net: total - bet, kind: ev.kind, jackpot: ev.jackpot, pool: online.jackpotPool(), user: publicUser(row) };
      } finally {
        slotBusy.delete(user.id);
      }
    },

    'POST /api/refill': (ctx) => refillRoute(ctx),
    'POST /api/bot/refill': (ctx) => refillRoute(ctx),
  };

  async function refillRoute(ctx) {
    const user = await requireUser(ctx);
    if (online.tableOf(user.id)) throw new GameError('Masadayken çek alınamaz. Önce masadan ayrıl.');
    if (pool.inMatch(user.id)) throw new GameError('Bilardo maçındayken çek alınamaz.');
    if (games.activeRound(user.id)) throw new GameError('Devam eden bir tur var.');
    // Tek komutla: bakiye hâlâ eşiğin altındaysa eklenir, iki istek aynı anda gelse bile bir kez
    const row = await store.claimRefill(user.id, MIN_BET, REFILL_CHIPS);
    if (!row) throw new GameError('Jetonun yeterli, çek almana gerek yok.');
    return state(user.id, null);
  }

  async function handleApi(req, res, pathname) {
    const route = routes[req.method + ' ' + pathname];
    if (!route || (pathname.startsWith('/api/pool') && !poolEnabled)) throw new HttpError(404, 'Bulunamadı.');

    const ctx = { req, body: {}, status: 200, setCookie: null };
    if (req.method === 'POST' || req.method === 'PUT') {
      // Tarayıcılar başka siteden application/json göndermeyi (izinsiz) yapamaz: CSRF savunması
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
        throw new HttpError(415, 'Content-Type application/json olmalı.');
      }
      ctx.body = await readJson(req);
    }
    const result = await route(ctx);
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
    if (ctx.setCookie) headers['Set-Cookie'] = ctx.setCookie;
    res.writeHead(ctx.status, headers);
    res.end(JSON.stringify(result));
  }

  // ---------- Statik dosyalar ----------

  function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'İzin verilmeyen yöntem.');
    let rel;
    try {
      rel = decodeURIComponent(pathname);
    } catch (e) {
      throw new HttpError(400, 'Geçersiz adres.');
    }
    if (rel.includes('\0')) throw new HttpError(400, 'Geçersiz adres.');
    if (rel === '/') rel = '/index.html';

    const full = path.normalize(path.join(publicDir, rel));
    if (!full.startsWith(publicDir + path.sep)) throw new HttpError(404, 'Bulunamadı.');

    let stat;
    try {
      stat = fs.statSync(full);
    } catch (e) {
      throw new HttpError(404, 'Bulunamadı.');
    }
    if (!stat.isFile()) throw new HttpError(404, 'Bulunamadı.');

    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(full).pipe(res);
  }

  // ---------- Canlı masa akışı (SSE) ----------

  async function handleStream(req, res) {
    if (req.method !== 'GET') throw new HttpError(405, 'İzin verilmeyen yöntem.');
    const user = await requireUser({ req });
    if (!online.tableOf(user.id)) throw new HttpError(409, 'Bir masada değilsin.');
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    online.subscribe(user.id, res);
  }

  async function handlePoolStream(req, res) {
    if (req.method !== 'GET') throw new HttpError(405, 'İzin verilmeyen yöntem.');
    const user = await requireUser({ req });
    if (!pool.inMatch(user.id)) throw new HttpError(409, 'Bir bilardo maçında değilsin.');
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    pool.subscribe(user.id, res);
  }

  // ---------- Sunucu ----------

  const server = http.createServer((req, res) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);

    const pathname = new URL(req.url, 'http://localhost').pathname;
    let work;
    if (pathname === '/healthz') {
      // Barındırma servisinin "ayaktayım mı" kontrolü (veritabanına dokunmaz)
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('ok');
      return;
    }
    if (pathname === '/api/online/stream') work = handleStream(req, res);
    else if (pathname === '/api/pool/stream' && poolEnabled) work = handlePoolStream(req, res);
    else if (pathname.startsWith('/api/')) work = handleApi(req, res, pathname);
    else work = Promise.resolve().then(() => serveStatic(req, res, pathname));

    work.catch((err) => {
      let status = 500;
      let message = 'Sunucu hatası.';
      if (err instanceof HttpError) {
        status = err.status;
        message = err.message;
      } else if (err instanceof GameError) {
        status = 400;
        message = err.message;
      } else {
        console.error(err);
      }
      if (res.headersSent) return res.end();
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: message }));
    });
  });

  // ---------- Açılış hazırlığı, "hayattayım" sinyali, ölü sunucu temizliği ----------

  let timers = [];
  server.refundedAtStart = 0;

  // Admin hesabı: kullanıcı adı ve şifre koda yazılmaz, ortam değişkeninden (ADMIN_USERNAME / ADMIN_PASSWORD) gelir.
  // Hesap yoksa açılır; varsa admin yapılır ve şifresi o değere ayarlanır.
  async function seedAdmin() {
    if (!opts.adminUsername || !opts.adminPassword) return;
    const err = auth.validateUsername(opts.adminUsername) || auth.validatePassword(opts.adminPassword);
    if (err) {
      console.error('Admin ayarı geçersiz, admin hesabı oluşturulmadı: ' + err);
      return;
    }
    let row = await store.findUserByName(opts.adminUsername);
    if (!row) {
      const { salt, hash } = await auth.hashPassword(opts.adminPassword);
      const id = await store.createUser({ username: opts.adminUsername, passSalt: salt, passHash: hash, chips: START_CHIPS });
      row = await store.findUserById(id);
    } else if (!(await auth.verifyPassword(opts.adminPassword, row.pass_salt, row.pass_hash))) {
      const { salt, hash } = await auth.hashPassword(opts.adminPassword);
      await store.setPassword(row.id, salt, hash);
    }
    if (!row.is_admin) await store.setAdmin(row.id, true);
  }

  async function sweep() {
    const r = await store.sweepOrphans(staleMs);
    server.refundedAtStart += r.refunded;
    // Henüz ölü sayılmayan başka sunucu emanetleri varsa, süre dolunca tekrar bak
    if (r.pending > 0) {
      const t = setTimeout(() => sweep().catch((e) => console.error('Emanet taraması hatası:', e)), staleMs + 1000);
      if (t.unref) t.unref();
      timers.push(t);
    }
  }

  server.ready = (async () => {
    await store.init();
    await seedAdmin();
    await online.init();
    await store.purgeExpiredSessions();
    await sweep(); // önceki çalışmadan kalan yarım tur bahislerini iade et
    const hb = setInterval(() => {
      if (online.hasStakes() || pool.hasStakes()) store.beat().catch((e) => console.error('Sinyal hatası:', e.message));
    }, opts.heartbeatMs || HEARTBEAT_MS);
    if (hb.unref) hb.unref();
    timers.push(hb);
  })();

  // Çökme benzetimi / hızlı kapanış: bağlantıları keser, iade YAPMAZ (sunucu ölmüş gibi)
  const origClose = server.close.bind(server);
  server.close = (cb) => {
    timers.forEach((t) => clearTimeout(t) || clearInterval(t));
    timers = [];
    online.shutdown();
    pool.shutdown();
    if (server.closeAllConnections) server.closeAllConnections();
    return origClose(cb);
  };

  // Düzgün kapanış: kendi emanetlerini iade et, sonra kapan (güncelleme / SIGTERM)
  server.shutdown = async () => {
    try {
      online.shutdown();
      pool.shutdown();
      await server.ready.catch(() => {});
      await store.refundOwn();
    } catch (e) {
      console.error('Kapanışta iade hatası:', e);
    }
    await new Promise((resolve) => server.close(resolve));
  };

  server.on('close', () => {
    if (ownsStore) store.close();
  });

  return server;
}

module.exports = { createApp };

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '127.0.0.1';
  const databaseUrl = process.env.DATABASE_URL || '';
  const dbFile = process.env.BJ_DB || path.join(__dirname, '..', 'data', 'blackjack.db');
  if (!databaseUrl) fs.mkdirSync(path.dirname(dbFile), { recursive: true });

  const server = createApp({
    dbFile,
    databaseUrl,
    secureCookies: process.env.SECURE_COOKIES === '1',
    trustProxy: process.env.TRUST_PROXY === '1',
    adminUsername: process.env.ADMIN_USERNAME || '',
    adminPassword: process.env.ADMIN_PASSWORD || '',
  });

  server.ready
    .then(() => {
      server.listen(port, host, () => {
        console.log('Blackjack çalışıyor: http://' + (host === '0.0.0.0' ? 'localhost' : host) + ':' + port);
        console.log('Veritabanı: ' + (databaseUrl ? 'Postgres' : 'SQLite (' + dbFile + ')'));
        if (server.refundedAtStart > 0) {
          console.log(server.refundedAtStart + ' oyuncunun yarım kalan masa bahsi iade edildi.');
        }
      });
    })
    .catch((err) => {
      console.error('Sunucu başlatılamadı:', err);
      process.exit(1);
    });

  // Barındırma servisi sunucuyu kapatırken (güncelleme vb.) düzgünce kapan
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      server.shutdown().finally(() => process.exit(0));
      setTimeout(() => process.exit(0), 5000).unref();
    });
  }
}
