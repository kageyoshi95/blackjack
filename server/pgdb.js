/*
 * Veritabanı katmanı, Postgres sürümü (canlıda, örn. Neon).
 * server/db.js ile AYNI arayüzü sunar; sunucunun geri kalanı hangisinin çalıştığını bilmez.
 *
 * Not: Postgres BIGINT değerlerini JavaScript'e "yazı" olarak verir. Bu yüzden her satır
 * mapUser ile sayıya çevrilir.
 */
'use strict';

const crypto = require('node:crypto');

const num = (v) => (v === null || v === undefined ? v : Number(v));

function mapUser(r) {
  if (!r) return r;
  return {
    ...r,
    id: num(r.id),
    chips: num(r.chips),
    played: num(r.played),
    won: num(r.won),
    lost: num(r.lost),
    draw: num(r.draw),
    created_at: num(r.created_at),
    last_daily: num(r.last_daily),
  };
}

function createPgPool(connectionString) {
  const { Pool } = require('pg'); // sadece canlıda gerekir (npm install ile gelir)
  const pool = new Pool({
    connectionString,
    max: 5,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 15000,
  });
  // Boştaki bağlantı kopsa (Neon uyku) sunucu çökmesin
  pool.on('error', (e) => console.error('Veritabanı bağlantı hatası:', e.message));
  return pool;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id           BIGSERIAL PRIMARY KEY,
    username     TEXT NOT NULL,
    display_name TEXT NOT NULL,
    pass_salt    TEXT NOT NULL,
    pass_hash    TEXT NOT NULL,
    chips        BIGINT NOT NULL DEFAULT 1000,
    played       BIGINT NOT NULL DEFAULT 0,
    won          BIGINT NOT NULL DEFAULT 0,
    lost         BIGINT NOT NULL DEFAULT 0,
    draw         BIGINT NOT NULL DEFAULT 0,
    theme        TEXT,
    created_at   BIGINT NOT NULL,
    last_daily   BIGINT NOT NULL DEFAULT 0,
    is_admin     INTEGER NOT NULL DEFAULT 0
  );
  ALTER TABLE users ADD COLUMN IF NOT EXISTS last_daily BIGINT NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin INTEGER NOT NULL DEFAULT 0;
  CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower ON users (lower(username));

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS escrow (
    user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    amount  BIGINT NOT NULL DEFAULT 0 CHECK (amount >= 0),
    boot_id TEXT
  );

  CREATE TABLE IF NOT EXISTS instances (
    boot_id   TEXT PRIMARY KEY,
    last_seen BIGINT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS jackpot (
    id   INTEGER PRIMARY KEY CHECK (id = 1),
    pool BIGINT NOT NULL
  );
`;

function createPgStore(pool, options) {
  const bootId = (options && options.bootId) || crypto.randomUUID();

  const query = (text, params) => pool.query(text, params);

  // Birden fazla işlemi ya hep birlikte ya hiç yapmak için (tek bağlantı üzerinde)
  async function withTx(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      try {
        await client.query('ROLLBACK');
      } catch (e2) {
        /* bağlantı zaten kopmuş olabilir */
      }
      throw e;
    } finally {
      client.release();
    }
  }

  // Emanetteki jetonu sahibine geri ver (işlem içinde çağrılır)
  async function refund(c, userId) {
    const del = await c.query('DELETE FROM escrow WHERE user_id = $1 RETURNING amount', [userId]);
    const amount = del.rows.length ? num(del.rows[0].amount) : 0;
    if (amount > 0) {
      await c.query('UPDATE users SET chips = chips + $1::bigint WHERE id = $2 RETURNING id', [amount, userId]);
    }
    return amount;
  }

  const touchSql = `INSERT INTO instances (boot_id, last_seen) VALUES ($1, $2)
                    ON CONFLICT (boot_id) DO UPDATE SET last_seen = EXCLUDED.last_seen`;

  return {
    bootId,
    async init() {
      await query(SCHEMA);
    },
    async close() {
      try {
        await pool.end();
      } catch (e) {}
    },

    async createUser({ username, passSalt, passHash, chips }) {
      const r = await query(
        `INSERT INTO users (username, display_name, pass_salt, pass_hash, chips, created_at)
         VALUES ($1, $1, $2, $3, $4::bigint, $5::bigint) RETURNING id`,
        [username, passSalt, passHash, chips, Date.now()]
      );
      return num(r.rows[0].id);
    },
    async findUserByName(name) {
      const r = await query('SELECT * FROM users WHERE lower(username) = lower($1)', [name]);
      return mapUser(r.rows[0]);
    },
    async findUserById(id) {
      const r = await query('SELECT * FROM users WHERE id = $1', [id]);
      return mapUser(r.rows[0]);
    },

    async createSession(userId, tokenHash, expiresAt) {
      await query('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3::bigint) RETURNING token_hash', [
        tokenHash,
        userId,
        expiresAt,
      ]);
    },
    async findUserBySession(tokenHash) {
      const r = await query(
        `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND s.expires_at > $2::bigint`,
        [tokenHash, Date.now()]
      );
      return mapUser(r.rows[0]);
    },
    async deleteSession(tokenHash) {
      await query('DELETE FROM sessions WHERE token_hash = $1 RETURNING token_hash', [tokenHash]);
    },
    async purgeExpiredSessions() {
      await query('DELETE FROM sessions WHERE expires_at <= $1::bigint RETURNING token_hash', [Date.now()]);
    },

    async setChips(userId, chips) {
      await query('UPDATE users SET chips = $1::bigint WHERE id = $2 RETURNING id', [chips, userId]);
    },
    async setTheme(userId, themeJson) {
      await query('UPDATE users SET theme = $1 WHERE id = $2 RETURNING id', [themeJson, userId]);
    },
    async jackpotGet(seed) {
      await query('INSERT INTO jackpot (id, pool) VALUES (1, $1::bigint) ON CONFLICT (id) DO NOTHING RETURNING id', [seed]);
      const r = await query('SELECT pool FROM jackpot WHERE id = 1');
      return num(r.rows[0].pool);
    },
    async jackpotAdd(n, seed) {
      return withTx(async (c) => {
        await c.query('INSERT INTO jackpot (id, pool) VALUES (1, $1::bigint) ON CONFLICT (id) DO NOTHING RETURNING id', [seed]);
        const r = await c.query('UPDATE jackpot SET pool = pool + $1::bigint WHERE id = 1 RETURNING pool', [n]);
        return num(r.rows[0].pool);
      });
    },
    // Havuzu kazananlara eşit böl (kalan ilk kazanana), havuzu tohuma döndür; hepsi tek işlemde
    async jackpotPay(userIds, seed) {
      return withTx(async (c) => {
        await c.query('INSERT INTO jackpot (id, pool) VALUES (1, $1::bigint) ON CONFLICT (id) DO NOTHING RETURNING id', [seed]);
        const r = await c.query('SELECT pool FROM jackpot WHERE id = 1 FOR UPDATE');
        const amount = num(r.rows[0].pool);
        const each = Math.floor(amount / userIds.length);
        const rest = amount - each * userIds.length;
        for (let i = 0; i < userIds.length; i++) {
          await c.query('UPDATE users SET chips = chips + $1::bigint WHERE id = $2 RETURNING id', [each + (i === 0 ? rest : 0), userIds[i]]);
        }
        await c.query('UPDATE jackpot SET pool = $1::bigint WHERE id = 1 RETURNING pool', [seed]);
        return { amount, each, pool: seed };
      });
    },
    async setAdmin(userId, flag) {
      await query('UPDATE users SET is_admin = $1::int WHERE id = $2 RETURNING id', [flag ? 1 : 0, userId]);
    },
    async setPassword(userId, salt, hash) {
      await query('UPDATE users SET pass_salt = $1, pass_hash = $2 WHERE id = $3 RETURNING id', [salt, hash, userId]);
      await query('DELETE FROM sessions WHERE user_id = $1 RETURNING user_id', [userId]);
    },
    async addChips(userId, delta) {
      const r = await query(
        'UPDATE users SET chips = chips + $1::bigint WHERE id = $2 AND chips + $1::bigint >= 0 RETURNING id',
        [delta, userId]
      );
      return r.rows.length === 1;
    },

    async applyRound(userId, chips, outcome) {
      await query(
        `UPDATE users SET chips = $1::bigint, played = played + 1,
           won = won + $2::bigint, lost = lost + $3::bigint, draw = draw + $4::bigint
         WHERE id = $5 RETURNING id`,
        [chips, outcome === 'win' ? 1 : 0, outcome === 'lose' ? 1 : 0, outcome === 'push' ? 1 : 0, userId]
      );
    },

    async claimDaily(userId, dayKey, amount) {
      const r = await query(
        `UPDATE users SET chips = chips + $1::bigint, last_daily = $2::bigint
         WHERE id = $3 AND last_daily < $2::bigint RETURNING *`,
        [amount, dayKey, userId]
      );
      return r.rows.length ? mapUser(r.rows[0]) : null;
    },

    // Jetonu biten oyuncuya çek: bakiye eşiğin altındaysa ekler (tek komutla, iki istek aynı anda gelse bile bir kez)
    async claimRefill(userId, threshold, amount) {
      const r = await query(
        'UPDATE users SET chips = chips + $1::bigint WHERE id = $2 AND chips < $3::bigint RETURNING *',
        [amount, userId, threshold]
      );
      return r.rows.length ? mapUser(r.rows[0]) : null;
    },

    async topPlayers(limit) {
      const r = await query(
        'SELECT id, display_name, chips, played, won FROM users ORDER BY chips DESC, id ASC LIMIT $1::int',
        [limit]
      );
      return r.rows.map((x) => ({ ...x, id: num(x.id), chips: num(x.chips), played: num(x.played), won: num(x.won) }));
    },

    // ---- Online masa emaneti (db.js ile aynı davranış) ----

    async stake(userId, amount) {
      return withTx(async (c) => {
        const r = await c.query(
          'UPDATE users SET chips = chips - $1::bigint WHERE id = $2 AND chips >= $1::bigint RETURNING *',
          [amount, userId]
        );
        if (!r.rows.length) return null;
        await c.query(
          `INSERT INTO escrow (user_id, amount, boot_id) VALUES ($1, $2::bigint, $3)
           ON CONFLICT (user_id) DO UPDATE SET amount = escrow.amount + EXCLUDED.amount, boot_id = EXCLUDED.boot_id
           RETURNING user_id`,
          [userId, amount, bootId]
        );
        await c.query(touchSql + ' RETURNING boot_id', [bootId, Date.now()]);
        return mapUser(r.rows[0]);
      });
    },
    async settle(userId, payout, outcome) {
      return withTx(async (c) => {
        const r = await c.query(
          `UPDATE users SET chips = chips + $1::bigint, played = played + 1,
             won = won + $3::bigint, lost = lost + $4::bigint, draw = draw + $5::bigint
           WHERE id = $2 RETURNING *`,
          [payout, userId, outcome === 'win' ? 1 : 0, outcome === 'lose' ? 1 : 0, outcome === 'push' ? 1 : 0]
        );
        await c.query('DELETE FROM escrow WHERE user_id = $1 RETURNING user_id', [userId]);
        return mapUser(r.rows[0]);
      });
    },
    async refundEscrow(userId) {
      return withTx(async (c) => {
        await refund(c, userId);
        const r = await c.query('SELECT * FROM users WHERE id = $1', [userId]);
        return mapUser(r.rows[0]);
      });
    },

    async beat() {
      await query(touchSql + ' RETURNING boot_id', [bootId, Date.now()]);
    },
    async sweepOrphans(staleMs) {
      return withTx(async (c) => {
        const limit = Date.now() - staleMs;
        const rows = await c.query(
          `SELECT e.user_id FROM escrow e LEFT JOIN instances i ON i.boot_id = e.boot_id
           WHERE e.boot_id IS NULL
              OR (e.boot_id <> $1 AND (i.last_seen IS NULL OR i.last_seen <= $2::bigint))
           FOR UPDATE OF e`,
          [bootId, limit]
        );
        for (const r of rows.rows) await refund(c, num(r.user_id));
        await c.query('DELETE FROM instances WHERE boot_id <> $1 AND last_seen <= $2::bigint RETURNING boot_id', [bootId, limit]);
        const pend = await c.query(
          'SELECT COUNT(*) AS n FROM escrow WHERE boot_id IS NOT NULL AND boot_id <> $1',
          [bootId]
        );
        return { refunded: rows.rows.length, pending: num(pend.rows[0].n) };
      });
    },
    async refundOwn() {
      return withTx(async (c) => {
        const rows = await c.query('SELECT user_id FROM escrow WHERE boot_id = $1 FOR UPDATE', [bootId]);
        for (const r of rows.rows) await refund(c, num(r.user_id));
        await c.query('DELETE FROM instances WHERE boot_id = $1 RETURNING boot_id', [bootId]);
        return rows.rows.length;
      });
    },
  };
}

module.exports = { createPgStore, createPgPool, SCHEMA };
