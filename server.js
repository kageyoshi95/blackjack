/*
 * Blackjack sunucusu (ek paket gerektirmez, sadece Node.js).
 *   Çalıştır:  node server/server.js   ->   http://localhost:3000
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { openDb, createStore } = require('./db');
const auth = require('./auth');
const { createGameManager, publicRound, GameError, MIN_BET, BJ } = require('./botgame');
const { createOnlineManager } = require('./table');

const START_CHIPS = 1000;
const REFILL_CHIPS = 500;
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;

const MAX_FAILS = 5; // art arda hatalı şifre
const LOCK_MS = 60 * 1000;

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
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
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

  const db = openDb(opts.dbFile || ':memory:');
  const store = createStore(db);
  const games = createGameManager();
  const online = createOnlineManager({
    store,
    timing: opts.onlineTiming,
    shoeFactory: opts.shoeFactory,
    // Masa her güncellendiğinde oyuncuya güncel jeton/istatistik de gönderilir
    payload: (userId, tableView) => ({ user: publicUser(store.findUserById(userId)), table: tableView }),
  });
  const fails = new Map(); // "ip|kullanıcı" -> { count, until }

  store.purgeExpiredSessions();
  // Sunucu önceki çalışmada tur ortasında kapandıysa, masadaki bahisler oyunculara iade edilir
  const refundedAtStart = store.refundAllEscrow();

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

  function startSession(ctx, userId) {
    const token = auth.newToken();
    store.createSession(userId, auth.sha256(token), Date.now() + SESSION_MS);
    ctx.setCookie = cookieString(token, SESSION_MS / 1000);
  }

  function requireUser(ctx) {
    const token = auth.parseCookies(ctx.req.headers.cookie).sid;
    const user = token ? store.findUserBySession(auth.sha256(token)) : null;
    if (!user) throw new HttpError(401, 'Giriş gerekli.');
    return user;
  }

  // Tur bittiyse jeton ve istatistikleri tek seferde veritabanına yaz
  function settleIfNeeded(user, round) {
    if (round && round.phase === 'finished' && !round.settled) {
      round.settled = true;
      store.applyRound(user.id, round.extraChips + round.payout, BJ.roundOutcome(round));
    }
  }

  function state(userId, round) {
    const u = store.findUserById(userId);
    return { user: publicUser(u), round: publicRound(round), tableId: online.tableOf(userId) };
  }

  // ---------- API ----------

  const routes = {
    'POST /api/register': async (ctx) => {
      const { username, password } = ctx.body;
      const err = auth.validateUsername(username) || auth.validatePassword(password);
      if (err) throw new HttpError(400, err);
      if (store.findUserByName(username)) throw new HttpError(409, 'Bu kullanıcı adı alınmış.');

      const { salt, hash } = await auth.hashPassword(password);
      let id;
      try {
        id = store.createUser({ username, passSalt: salt, passHash: hash, chips: START_CHIPS });
      } catch (e) {
        throw new HttpError(409, 'Bu kullanıcı adı alınmış.');
      }
      startSession(ctx, id);
      ctx.status = 201;
      return state(id, null);
    },

    'POST /api/login': async (ctx) => {
      const { username, password } = ctx.body;
      if (typeof username !== 'string' || typeof password !== 'string') {
        throw new HttpError(400, 'Kullanıcı adı ve şifre gerekli.');
      }
      const key = clientIp(ctx.req) + '|' + username.toLowerCase();
      const rec = fails.get(key);
      if (rec && rec.until > Date.now()) {
        throw new HttpError(429, 'Çok fazla hatalı deneme. Biraz bekleyip tekrar dene.');
      }

      const user = store.findUserByName(username);
      const ok = user
        ? await auth.verifyPassword(password, user.pass_salt, user.pass_hash)
        : await auth.fakeVerify(password);

      if (!ok) {
        // Kilit süresi dolduysa sayaç sıfırlanır; değilse hatalar birikir
        let count = rec ? rec.count : 0;
        if (rec && rec.until && rec.until <= Date.now()) count = 0;
        count += 1;
        fails.set(key, { count, until: count >= MAX_FAILS ? Date.now() + LOCK_MS : 0 });
        throw new HttpError(401, 'Kullanıcı adı veya şifre hatalı.');
      }
      fails.delete(key);
      startSession(ctx, user.id);
      return state(user.id, games.activeRound(user.id));
    },

    'POST /api/logout': async (ctx) => {
      try {
        online.leave(requireUser(ctx).id); // masadaysa koltuğu boşalt
      } catch (e) {
        /* zaten girişli değil */
      }
      const token = auth.parseCookies(ctx.req.headers.cookie).sid;
      if (token) store.deleteSession(auth.sha256(token));
      ctx.setCookie = cookieString('', 0);
      return { ok: true };
    },

    'GET /api/me': async (ctx) => {
      const user = requireUser(ctx);
      return state(user.id, games.activeRound(user.id));
    },

    'PUT /api/theme': async (ctx) => {
      const user = requireUser(ctx);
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
      store.setTheme(user.id, JSON.stringify(clean));
      return state(user.id, games.activeRound(user.id));
    },

    'POST /api/bot/deal': async (ctx) => {
      const user = requireUser(ctx);
      if (online.tableOf(user.id)) throw new GameError('Online masadayken botla oynayamazsın. Önce masadan ayrıl.');
      const round = games.deal(user.id, user.chips, ctx.body.bet);
      settleIfNeeded(user, round);
      return state(user.id, round);
    },

    'POST /api/bot/action': async (ctx) => {
      const user = requireUser(ctx);
      const round = games.act(user.id, ctx.body.action);
      settleIfNeeded(user, round);
      return state(user.id, round);
    },

    // ---- Online masalar ----
    'GET /api/online/tables': async (ctx) => {
      const user = requireUser(ctx);
      return { tables: online.list(), tableId: online.tableOf(user.id) };
    },

    'POST /api/online/join': async (ctx) => {
      const user = requireUser(ctx);
      const id = ctx.body.table;
      if (typeof id !== 'string' || !/^t[0-9]{1,3}$/.test(id)) throw new HttpError(400, 'Geçersiz masa.');
      if (games.activeRound(user.id)) throw new GameError('Devam eden bot turunu bitir, sonra masaya katıl.');
      online.join(user.id, user.display_name, id);
      return { tableId: online.tableOf(user.id) };
    },

    'POST /api/online/leave': async (ctx) => {
      online.leave(requireUser(ctx).id);
      return { ok: true };
    },

    'POST /api/online/bet': async (ctx) => {
      const user = requireUser(ctx);
      online.bet(user.id, ctx.body.amount);
      return { ok: true };
    },

    'POST /api/online/action': async (ctx) => {
      const user = requireUser(ctx);
      online.act(user.id, ctx.body.action);
      return { ok: true };
    },

    'POST /api/bot/refill': async (ctx) => {
      const user = requireUser(ctx);
      if (games.activeRound(user.id)) throw new GameError('Devam eden bir tur var.');
      if (user.chips >= MIN_BET) throw new GameError('Jetonun yeterli, yenilemeye gerek yok.');
      store.setChips(user.id, user.chips + REFILL_CHIPS);
      return state(user.id, null);
    },
  };

  async function handleApi(req, res, pathname) {
    const route = routes[req.method + ' ' + pathname];
    if (!route) throw new HttpError(404, 'Bulunamadı.');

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

  function handleStream(req, res) {
    if (req.method !== 'GET') throw new HttpError(405, 'İzin verilmeyen yöntem.');
    const user = requireUser({ req });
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

  // ---------- Sunucu ----------

  const server = http.createServer((req, res) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);

    const pathname = new URL(req.url, 'http://localhost').pathname;
    let work;
    if (pathname === '/api/online/stream') work = Promise.resolve().then(() => handleStream(req, res));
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

  // Açık canlı bağlantılar sunucunun kapanmasını engellemesin
  const origClose = server.close.bind(server);
  server.close = (cb) => {
    online.shutdown();
    if (server.closeAllConnections) server.closeAllConnections();
    return origClose(cb);
  };

  server.on('close', () => {
    try {
      db.close();
    } catch (e) {}
  });

  server.refundedAtStart = refundedAtStart;
  return server;
}

module.exports = { createApp };

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '127.0.0.1';
  const dbFile = process.env.BJ_DB || path.join(__dirname, '..', 'data', 'blackjack.db');
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });

  const server = createApp({
    dbFile,
    secureCookies: process.env.SECURE_COOKIES === '1',
    trustProxy: process.env.TRUST_PROXY === '1',
  });
  server.listen(port, host, () => {
    console.log('Blackjack çalışıyor: http://' + (host === '0.0.0.0' ? 'localhost' : host) + ':' + port);
    if (server.refundedAtStart > 0) {
      console.log(server.refundedAtStart + ' oyuncunun yarım kalan masa bahsi iade edildi.');
    }
  });

  // Barındırma servisi sunucuyu kapatırken (güncelleme vb.) düzgünce kapan
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 3000).unref();
    });
  }
}
