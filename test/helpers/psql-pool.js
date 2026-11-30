/*
 * SADECE TEST İÇİN: "pg" paketi olmayan ortamda gerçek bir Postgres'e psql üzerinden bağlanan
 * küçük bir Pool benzeri. pool.query / pool.connect / client.query / client.release / pool.end sunar.
 * Not: row_to_json kullandığı için BIGINT'ler sayı olarak döner (gerçek pg yazı döndürür); mapUser ikisini de karşılar.
 */
'use strict';
const { spawn } = require('node:child_process');

const lit = (v) => {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  return "'" + String(v).replace(/'/g, "''") + "'";
};

function inline(text, params) {
  if (!params || !params.length) return text;
  return text.replace(/\$(\d+)/g, (m, n) => lit(params[Number(n) - 1]));
}

function wrap(sql) {
  const s = sql.trim().replace(/;+\s*$/, '');
  if (/^(select|with)\b/i.test(s) || /\breturning\b/i.test(s)) {
    return 'WITH q AS (' + s + ') SELECT row_to_json(q) FROM q;';
  }
  return s + ';';
}

class PsqlClient {
  constructor(db, schema) {
    this.proc = spawn('bash', ['-c', `exec psql -X -q -A -t -v ON_ERROR_STOP=0 -v VERBOSITY=verbose -d ${db} 2>&1`]);
    this.buf = '';
    this.seq = 0;
    this.waiter = null;
    this.chain = Promise.resolve();
    this.proc.stdout.on('data', (d) => {
      this.buf += d.toString();
      this._check();
    });
    this.ready = this._run(`SET search_path TO ${schema}, public;`, false);
  }
  _check() {
    if (!this.waiter) return;
    const m = this.waiter.mark;
    const i = this.buf.indexOf(m + '\n');
    if (i < 0) return;
    const out = this.buf.slice(0, i);
    this.buf = this.buf.slice(i + m.length + 1);
    const w = this.waiter;
    this.waiter = null;
    w.resolve(out);
  }
  _run(sql, rows) {
    const job = this.chain.then(
      () =>
        new Promise((resolve) => {
          const mark = '@@END' + ++this.seq + '@@';
          this.waiter = { mark, resolve };
          this.proc.stdin.write(sql + '\n\\echo ' + mark + '\n');
        })
    );
    this.chain = job.catch(() => {});
    return job.then((out) => {
      const lines = out.split('\n').filter((l) => l.trim());
      const err = lines.find((l) => /^ERROR:/.test(l));
      if (err) {
        const m = err.match(/^ERROR:\s+(\w+):\s*(.*)$/);
        const e = new Error(m ? m[2] : err);
        e.code = m ? m[1] : undefined;
        throw e;
      }
      const res = [];
      if (rows) for (const l of lines) if (l[0] === '{') res.push(JSON.parse(l));
      return { rows: res, rowCount: res.length };
    });
  }
  async query(text, params) {
    await this.ready;
    const sql = inline(text, params);
    const hasParams = params && params.length;
    return this._run(hasParams || /^\s*(select|with)\b/i.test(sql) ? wrap(sql) : /;\s*$/.test(sql) ? sql : sql + ';', !!(hasParams || /^\s*(select|with)\b/i.test(sql)));
  }
  release() {
    this.pool._release(this);
  }
  kill() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

class PsqlPool {
  constructor(db, schema, max = 5) {
    this.db = db;
    this.schema = schema;
    this.max = max;
    this.idle = [];
    this.all = [];
    this.waiting = [];
  }
  on() {}
  async connect() {
    if (this.idle.length) return this.idle.pop();
    if (this.all.length < this.max) {
      const c = new PsqlClient(this.db, this.schema);
      c.pool = this;
      this.all.push(c);
      return c;
    }
    return new Promise((resolve) => this.waiting.push(resolve));
  }
  _release(c) {
    const w = this.waiting.shift();
    if (w) w(c);
    else this.idle.push(c);
  }
  async query(text, params) {
    const c = await this.connect();
    try {
      return await c.query(text, params);
    } finally {
      c.release();
    }
  }
  async end() {
    this.all.forEach((c) => c.kill());
    this.all = [];
    this.idle = [];
  }
}

module.exports = { PsqlPool };
