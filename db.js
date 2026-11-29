/*
 * Veritabanı (SQLite). Node.js'in kendi içindeki node:sqlite modülü kullanılır,
 * ekstra bir şey kurmak gerekmez.
 */
'use strict';

const { DatabaseSync } = require('node:sqlite');

function openDb(file) {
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
      created_at   INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );

    -- Online masada bahse konulmuş ama henüz sonuçlanmamış jetonlar (emanet).
    -- Sunucu tur ortasında kapanırsa açılışta bu jetonlar sahiplerine iade edilir.
    CREATE TABLE IF NOT EXISTS escrow (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      amount  INTEGER NOT NULL DEFAULT 0 CHECK (amount >= 0)
    );
  `);
  return db;
}

// Tüm SQL sorguları burada toplanır; server.js SQL bilmek zorunda kalmaz.
function createStore(db) {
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
    addChips: db.prepare('UPDATE users SET chips = chips + ? WHERE id = ? AND chips + ? >= 0'),
    recordResult: db.prepare(
      'UPDATE users SET played = played + 1, won = won + ?, lost = lost + ?, draw = draw + ? WHERE id = ?'
    ),
    escrowAdd: db.prepare(
      `INSERT INTO escrow (user_id, amount) VALUES (?, ?)
       ON CONFLICT(user_id) DO UPDATE SET amount = amount + excluded.amount`
    ),
    escrowGet: db.prepare('SELECT amount FROM escrow WHERE user_id = ?'),
    escrowDel: db.prepare('DELETE FROM escrow WHERE user_id = ?'),
    escrowAll: db.prepare('SELECT user_id, amount FROM escrow'),
    applyRound: db.prepare(
      `UPDATE users SET chips = ?, played = played + 1,
         won = won + ?, lost = lost + ?, draw = draw + ?
       WHERE id = ?`
    ),
  };

  // Birden fazla işlemi ya hep birlikte ya hiç yapmak için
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
    createUser({ username, passSalt, passHash, chips }) {
      const info = q.insertUser.run(username, username, passSalt, passHash, chips, Date.now());
      return Number(info.lastInsertRowid);
    },
    findUserByName: (name) => q.userByName.get(name),
    findUserById: (id) => q.userById.get(id),
    createSession: (userId, tokenHash, expiresAt) => q.insertSession.run(tokenHash, userId, expiresAt),
    findUserBySession: (tokenHash) => q.sessionUser.get(tokenHash, Date.now()),
    deleteSession: (tokenHash) => q.deleteSession.run(tokenHash),
    purgeExpiredSessions: () => q.purgeSessions.run(Date.now()),
    setChips: (userId, chips) => q.setChips.run(chips, userId),
    setTheme: (userId, themeJson) => q.setTheme.run(themeJson, userId),
    // Jeton ekle/çıkar. Bakiye eksiye düşecekse işlem yapılmaz ve false döner.
    addChips(userId, delta) {
      return Number(q.addChips.run(delta, userId, delta).changes) === 1;
    },
    // Sadece istatistik (online masa: jetonlar addChips ile ayrıca işlenir)
    recordResult(userId, outcome) {
      q.recordResult.run(outcome === 'win' ? 1 : 0, outcome === 'lose' ? 1 : 0, outcome === 'push' ? 1 : 0, userId);
    },
    // Online masa: bahsi jetondan düş ve emanete al (ikisi birlikte). Jeton yetmezse false.
    stake(userId, amount) {
      return tx(() => {
        if (Number(q.addChips.run(-amount, userId, -amount).changes) !== 1) return false;
        q.escrowAdd.run(userId, amount);
        return true;
      });
    },
    // Online masa: tur bitti. Kazancı yatır, emaneti kapat, istatistiği yaz (hepsi birlikte).
    settle(userId, payout, outcome) {
      tx(() => {
        if (payout > 0) q.addChips.run(payout, userId, payout);
        q.escrowDel.run(userId);
        q.recordResult.run(outcome === 'win' ? 1 : 0, outcome === 'lose' ? 1 : 0, outcome === 'push' ? 1 : 0, userId);
      });
    },
    // Bahsi iade et (tur başlamadan masadan ayrılma)
    refundEscrow: (userId) => tx(() => refund(userId)),
    // Açılışta: yarım kalmış turlardaki tüm bahisleri iade et. İade edilen oyuncu sayısını döndürür.
    refundAllEscrow() {
      return tx(() => {
        const rows = q.escrowAll.all();
        for (const r of rows) refund(Number(r.user_id));
        return rows.length;
      });
    },
    // Tur bitince: yeni jeton miktarı + istatistik (win | lose | push)
    applyRound(userId, chips, outcome) {
      q.applyRound.run(
        chips,
        outcome === 'win' ? 1 : 0,
        outcome === 'lose' ? 1 : 0,
        outcome === 'push' ? 1 : 0,
        userId
      );
    },
  };
}

module.exports = { openDb, createStore };
