/*
 * Veritabanı katmanı, SQLite sürümü (yerelde çalıştırırken kullanılır).
 * Node.js'in kendi içindeki node:sqlite modülü kullanılır, ekstra bir şey kurmak gerekmez.
 *
 * Canlıda Postgres kullanılır (server/pgdb.js). İkisi AYNI arayüzü sunar, yani
 * sunucunun geri kalanı hangisinin çalıştığını bilmez. Bu yüzden tüm fonksiyonlar async'tir.
 *
 * Emanet (escrow): online masada bahse konan jeton, tur bitene kadar "emanet" tabloda durur.
 * Her emanet kaydı, onu yazan sunucunun kimliğini (boot_id) taşır. Sunucu çökerse başka bir
 * sunucu o emaneti sahibine iade eder (sweepOrphans). Yeni sürüm yüklenirken eski ve yeni
 * sunucu kısa süre birlikte çalışabilir; çalışmakta olan sunucunun emaneti iade EDİLMEZ,
 * çünkü sunucular "hayattayım" bilgisini (instances.last_seen) güncel tutar.
 */
'use strict';

const crypto = require('node:crypto');

function openDb(file) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      username     TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      pass_salt    TEXT NOT NULL,
      pass_hash    TEXT NOT NULL,
      chips        INTEGER NOT NULL DEFAULT 1000,
      played       INTEGER NOT NULL DEFAULT 0,
      won          INTEGER NOT NULL DEFAULT 0,
      lost         INTEGER NOT NULL DEFAULT 0,
      draw         INTEGER NOT NULL DEFAULT 0,
      theme        TEXT,
      created_at   INTEGER NOT NULL,
      last_daily   INTEGER NOT NULL DEFAULT 0,
      is_admin     INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS escrow (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      amount  INTEGER NOT NULL DEFAULT 0 CHECK (amount >= 0),
      boot_id TEXT
    );

    CREATE TABLE IF NOT EXISTS instances (
      boot_id   TEXT PRIMARY KEY,
      last_seen INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jackpot (
      id   INTEGER PRIMARY KEY CHECK (id = 1),
      pool INTEGER NOT NULL
    );
  `);
  // Eski sürümden gelen veritabanı: emanet tablosunda sunucu kimliği sütunu yoksa ekle
  const cols = db.prepare('PRAGMA table_info(escrow)').all().map((c) => c.name);
  if (!cols.includes('boot_id')) db.exec('ALTER TABLE escrow ADD COLUMN boot_id TEXT');
  // Eski sürümden gelen veritabanı: günlük jeton sütunu yoksa ekle
  const ucols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!ucols.includes('last_daily')) db.exec('ALTER TABLE users ADD COLUMN last_daily INTEGER NOT NULL DEFAULT 0');
  if (!ucols.includes('is_admin')) db.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0');
  return db;
}

function createStore(db, options) {
  const bootId = (options && options.bootId) || crypto.randomUUID();

  const q = {
    insertUser: db.prepare(
      `INSERT INTO users (username, display_name, pass_salt, pass_hash, chips, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ),
    userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)'),
    sessionUser: db.prepare(
      `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`
    ),
    deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    purgeSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
    setChips: db.prepare('UPDATE users SET chips = ? WHERE id = ?'),
    setTheme: db.prepare('UPDATE users SET theme = ? WHERE id = ?'),
    setAdmin: db.prepare('UPDATE users SET is_admin = ? WHERE id = ?'),
    setPassword: db.prepare('UPDATE users SET pass_salt = ?, pass_hash = ? WHERE id = ?'),
    deleteSessionsOf: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
    addChips: db.prepare('UPDATE users SET chips = chips + ? WHERE id = ? AND chips + ? >= 0'),
    recordResult: db.prepare(
      'UPDATE users SET played = played + 1, won = won + ?, lost = lost + ?, draw = draw + ? WHERE id = ?'
    ),
    applyRound: db.prepare(
      `UPDATE users SET chips = ?, played = played + 1,
         won = won + ?, lost = lost + ?, draw = draw + ?
       WHERE id = ?`
    ),
    escrowAdd: db.prepare(
      `INSERT INTO escrow (user_id, amount, boot_id) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET amount = amount + excluded.amount, boot_id = excluded.boot_id`
    ),
    escrowGet: db.prepare('SELECT amount FROM escrow WHERE user_id = ?'),
    escrowDel: db.prepare('DELETE FROM escrow WHERE user_id = ?'),
    ownEscrow: db.prepare('SELECT user_id FROM escrow WHERE boot_id = ?'),
    orphans: db.prepare(
      `SELECT e.user_id FROM escrow e LEFT JOIN instances i ON i.boot_id = e.boot_id
       WHERE e.boot_id IS NULL
          OR (e.boot_id <> ? AND (i.last_seen IS NULL OR i.last_seen <= ?))`
    ),
    foreignEscrow: db.prepare('SELECT COUNT(*) AS n FROM escrow WHERE boot_id IS NOT NULL AND boot_id <> ?'),
    touch: db.prepare(
      `INSERT INTO instances (boot_id, last_seen) VALUES (?, ?)
       ON CONFLICT(boot_id) DO UPDATE SET last_seen = excluded.last_seen`
    ),
    deleteStaleInstances: db.prepare('DELETE FROM instances WHERE boot_id <> ? AND last_seen <= ?'),
    deleteInstance: db.prepare('DELETE FROM instances WHERE boot_id = ?'),
    claimDaily: db.prepare('UPDATE users SET chips = chips + ?, last_daily = ? WHERE id = ? AND last_daily < ?'),
    jackpotInit: db.prepare('INSERT OR IGNORE INTO jackpot (id, pool) VALUES (1, ?)'),
    jackpotGet: db.prepare('SELECT pool FROM jackpot WHERE id = 1'),
    jackpotAdd: db.prepare('UPDATE jackpot SET pool = pool + ? WHERE id = 1'),
    jackpotSet: db.prepare('UPDATE jackpot SET pool = ? WHERE id = 1'),
    claimRefill: db.prepare('UPDATE users SET chips = chips + ? WHERE id = ? AND chips < ?'),
    top: db.prepare('SELECT id, display_name, chips, played, won FROM users ORDER BY chips DESC, id ASC LIMIT ?'),
  };

  // Birden fazla işlemi ya hep birlikte ya hiç yapmak için.
  // (SQLite işlemleri anlık çalıştığı için araya başka bir işlem giremez.)
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  // Emanetteki jetonu sahibine geri ver; iade edilen miktarı döndürür
  function refund(userId) {
    const row = q.escrowGet.get(userId);
    const amount = row ? Number(row.amount) : 0;
    if (amount > 0) q.addChips.run(amount, userId, amount);
    q.escrowDel.run(userId);
    return amount;
  }

  return {
    bootId,
    async init() {},
    async close() {
      try {
        db.close();
      } catch (e) {}
    },

    async createUser({ username, passSalt, passHash, chips }) {
      const info = q.insertUser.run(username, username, passSalt, passHash, chips, Date.now());
      return Number(info.lastInsertRowid);
    },
    findUserByName: async (name) => q.userByName.get(name),
    findUserById: async (id) => q.userById.get(id),

    createSession: async (userId, tokenHash, expiresAt) => {
      q.insertSession.run(tokenHash, userId, expiresAt);
    },
    findUserBySession: async (tokenHash) => q.sessionUser.get(tokenHash, Date.now()),
    deleteSession: async (tokenHash) => {
      q.deleteSession.run(tokenHash);
    },
    purgeExpiredSessions: async () => {
      q.purgeSessions.run(Date.now());
    },

    setChips: async (userId, chips) => {
      q.setChips.run(chips, userId);
    },
    setTheme: async (userId, themeJson) => {
      q.setTheme.run(themeJson, userId);
    },
    jackpotGet: async (seed) => {
      q.jackpotInit.run(seed);
      return Number(q.jackpotGet.get().pool);
    },
    jackpotAdd: async (n, seed) =>
      tx(() => {
        q.jackpotInit.run(seed);
        q.jackpotAdd.run(n);
        return Number(q.jackpotGet.get().pool);
      }),
    // Havuzu kazananlara eşit böl (kalan ilk kazanana), havuzu tohuma döndür; hepsi tek işlemde
    jackpotPay: async (userIds, seed) =>
      tx(() => {
        q.jackpotInit.run(seed);
        const amount = Number(q.jackpotGet.get().pool);
        const each = Math.floor(amount / userIds.length);
        const rest = amount - each * userIds.length;
        userIds.forEach((id, i) => q.addChips.run(each + (i === 0 ? rest : 0), id, 0));
        q.jackpotSet.run(seed);
        return { amount, each, pool: seed };
      }),
    setAdmin: async (userId, flag) => {
      q.setAdmin.run(flag ? 1 : 0, userId);
    },
    // Şifre değişince eski oturumlar kapanır
    setPassword: async (userId, salt, hash) => {
      q.setPassword.run(salt, hash, userId);
      q.deleteSessionsOf.run(userId);
    },
    // Jeton ekle/çıkar. Bakiye eksiye düşecekse işlem yapılmaz ve false döner.
    addChips: async (userId, delta) => Number(q.addChips.run(delta, userId, delta).changes) === 1,

    // Bota karşı tur bitti: yeni jeton miktarı + istatistik (win | lose | push)
    async applyRound(userId, chips, outcome) {
      q.applyRound.run(
        chips,
        outcome === 'win' ? 1 : 0,
        outcome === 'lose' ? 1 : 0,
        outcome === 'push' ? 1 : 0,
        userId
      );
    },

    // Günlük jeton: gün numarası (dayKey) daha önce alınmadıysa ekler; alınmışsa null döner
    async claimDaily(userId, dayKey, amount) {
      return tx(() => {
        if (Number(q.claimDaily.run(amount, dayKey, userId, dayKey).changes) !== 1) return null;
        return q.userById.get(userId);
      });
    },

    // Jetonu biten oyuncuya çek: bakiye eşiğin altındaysa ekler (tek komutla, iki istek aynı anda gelse bile bir kez)
    async claimRefill(userId, threshold, amount) {
      return tx(() => {
        if (Number(q.claimRefill.run(amount, userId, threshold).changes) !== 1) return null;
        return q.userById.get(userId);
      });
    },

    // Liderlik tablosu: en çok jetonu olanlar
    async topPlayers(limit) {
      return q.top.all(limit).map((r) => ({ ...r, chips: Number(r.chips), played: Number(r.played), won: Number(r.won) }));
    },

    // ---- Online masa emaneti ----

    // Bahsi jetondan düş ve emanete al (ikisi birlikte). Güncel kullanıcı satırını döndürür; jeton yetmezse null.
    async stake(userId, amount) {
      return tx(() => {
        if (Number(q.addChips.run(-amount, userId, -amount).changes) !== 1) return null;
        q.escrowAdd.run(userId, amount, bootId);
        q.touch.run(bootId, Date.now());
        return q.userById.get(userId);
      });
    },
    // Tur bitti: kazancı yatır, emaneti kapat, istatistiği yaz (hepsi birlikte). Güncel satırı döndürür.
    async settle(userId, payout, outcome) {
      return tx(() => {
        if (payout > 0) q.addChips.run(payout, userId, payout);
        q.escrowDel.run(userId);
        q.recordResult.run(outcome === 'win' ? 1 : 0, outcome === 'lose' ? 1 : 0, outcome === 'push' ? 1 : 0, userId);
        return q.userById.get(userId);
      });
    },
    // Tur başlamadan bahsi geri al. Güncel satırı döndürür.
    async refundEscrow(userId) {
      return tx(() => {
        refund(userId);
        return q.userById.get(userId);
      });
    },

    // "Hayattayım" bilgisini güncelle
    async beat() {
      q.touch.run(bootId, Date.now());
    },
    // Ölmüş sunuculardan kalan emanetleri iade et. Henüz ölü sayılmayanları "pending" olarak bildirir.
    async sweepOrphans(staleMs) {
      return tx(() => {
        const limit = Date.now() - staleMs;
        const rows = q.orphans.all(bootId, limit);
        for (const r of rows) refund(Number(r.user_id));
        q.deleteStaleInstances.run(bootId, limit);
        return { refunded: rows.length, pending: Number(q.foreignEscrow.get(bootId).n) };
      });
    },
    // Düzgün kapanış: kendi emanetlerini iade et, kaydını sil
    async refundOwn() {
      return tx(() => {
        const rows = q.ownEscrow.all(bootId);
        for (const r of rows) refund(Number(r.user_id));
        q.deleteInstance.run(bootId);
        return rows.length;
      });
    },
  };
}

module.exports = { openDb, createStore };
