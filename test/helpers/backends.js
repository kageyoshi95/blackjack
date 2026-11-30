// Testlerin kullandığı veritabanını seçer: varsayılan SQLite (bellekte), BJ_TEST_DB=pg ile yerel Postgres.
'use strict';
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const USE_PG = process.env.BJ_TEST_DB === 'pg';
const PG_DB = process.env.BJ_TEST_PGDATABASE || 'bjtest';

function makeBackend() {
  if (!USE_PG) {
    const { openDb, createStore } = require('../../server/db.js');
    const db = openDb(':memory:');
    return {
      name: 'sqlite',
      staleMs: 200,
      store: createStore(db),
      another: () => createStore(db, { bootId: crypto.randomUUID() }),
      close: async () => {},
    };
  }
  const { createPgStore } = require('../../server/pgdb.js');
  const { PsqlPool } = require('./psql-pool.js');
  const schema = 't_' + crypto.randomBytes(6).toString('hex');
  execFileSync('psql', ['-X', '-q', '-d', PG_DB, '-c', 'CREATE SCHEMA ' + schema]);
  const pool = new PsqlPool(PG_DB, schema);
  return {
    name: 'postgres',
    staleMs: 200,
    store: createPgStore(pool),
    another: () => createPgStore(pool, { bootId: crypto.randomUUID() }),
    close: async () => {
      await pool.end();
      try {
        execFileSync('psql', ['-X', '-q', '-d', PG_DB, '-c', 'DROP SCHEMA ' + schema + ' CASCADE']);
      } catch (e) {}
    },
  };
}

module.exports = { makeBackend, USE_PG };
