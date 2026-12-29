// Çalıştırmak için:  node --test
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { createApp } = require('../server/server.js');

const { makeBackend, USE_PG } = require('./helpers/backends.js');

// BJ_TEST_DB=pg ise API testleri de gerçek Postgres üzerinde çalışır
async function startServer() {
  const backend = makeBackend();
  const server = createApp(USE_PG ? { store: backend.store, storeIsRemote: true } : { dbFile: ':memory:' });
  await server.ready;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, backend, base: 'http://127.0.0.1:' + server.address().port };
}

// Çerezleri tutan basit istemci (tarayıcı gibi)
function client(base) {
  let cookie = '';
  async function req(method, url, body, extraHeaders) {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, extraHeaders || {});
    if (cookie) headers.cookie = cookie;
    const res = await fetch(base + url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) {
      const kv = c.split(';')[0];
      if (kv.startsWith('sid=')) cookie = kv === 'sid=' ? '' : kv;
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (e) {}
    return { status: res.status, json, headers: res.headers, text };
  }
  return { req, setCookie: (c) => (cookie = c), getCookie: () => cookie };
}

async function withServer(fn) {
  const { server, backend, base } = await startServer();
  try {
    await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await backend.close();
  }
}

async function register(c, name, pw) {
  return c.req('POST', '/api/register', { username: name, password: pw || 'sifre123' });
}

// Turu "stand" ile bitirir
async function finishRound(c, res) {
  while (res.json.round && (res.json.round.phase === 'player' || res.json.round.phase === 'insurance')) {
    const action = res.json.round.phase === 'insurance' ? 'decline' : 'stand';
    res = await c.req('POST', '/api/bot/action', { action });
    assert.strictEqual(res.status, 200);
  }
  return res;
}

test('kayıt: geçersiz kullanıcı adı ve şifre reddedilir', () =>
  withServer(async (base) => {
    const c = client(base);
    assert.strictEqual((await register(c, 'ab')).status, 400);
    assert.strictEqual((await register(c, 'bosluk var')).status, 400);
    assert.strictEqual((await register(c, 'gecerli', '123')).status, 400);
    assert.strictEqual((await c.req('POST', '/api/register', { username: 123, password: {} })).status, 400);
  }));

test('kayıt: başarılı, 1000 jeton, oturum çerezi HttpOnly', () =>
  withServer(async (base) => {
    const c = client(base);
    const r = await register(c, 'Ahmet');
    assert.strictEqual(r.status, 201);
    assert.strictEqual(r.json.user.name, 'Ahmet');
    assert.strictEqual(r.json.user.chips, 1000);
    assert.deepStrictEqual(r.json.user.stats, { played: 0, won: 0, lost: 0, draw: 0 });
    const sc = r.headers.getSetCookie()[0];
    assert.match(sc, /HttpOnly/);
    assert.match(sc, /SameSite=Lax/);
    assert.strictEqual((await c.req('GET', '/api/me')).status, 200);
  }));

test('aynı kullanıcı adı (büyük/küçük harf fark etmez) tekrar alınamaz', () =>
  withServer(async (base) => {
    assert.strictEqual((await register(client(base), 'Mehmet')).status, 201);
    assert.strictEqual((await register(client(base), 'mehmet')).status, 409);
  }));

test('şifre veritabanında düz metin olarak saklanmaz', async () => {
  const { openDb, createStore } = require('../server/db.js');
  const { hashPassword, verifyPassword } = require('../server/auth.js');
  const { salt, hash } = await hashPassword('gizli-sifre');
  assert.ok(!hash.includes('gizli'));
  assert.strictEqual(await verifyPassword('gizli-sifre', salt, hash), true);
  assert.strictEqual(await verifyPassword('yanlis', salt, hash), false);
  const store = createStore(openDb(':memory:'));
  await store.createUser({ username: 'x', passSalt: salt, passHash: hash, chips: 1 });
  const row = await store.findUserByName('x');
  assert.ok(row.pass_hash !== 'gizli-sifre' && !row.pass_hash.includes('gizli'));
});

test('giriş: yanlış şifre 401, doğru şifre çerez verir', () =>
  withServer(async (base) => {
    await register(client(base), 'Ayse', 'dogru-sifre');
    const c = client(base);
    assert.strictEqual((await c.req('POST', '/api/login', { username: 'Ayse', password: 'yanlis!!' })).status, 401);
    assert.strictEqual((await c.req('POST', '/api/login', { username: 'yokkullanici', password: 'abcdef' })).status, 401);
    assert.strictEqual((await c.req('GET', '/api/me')).status, 401);
    const ok = await c.req('POST', '/api/login', { username: 'ayse', password: 'dogru-sifre' });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual((await c.req('GET', '/api/me')).status, 200);
  }));

test('5 hatalı denemeden sonra giriş geçici olarak kilitlenir', () =>
  withServer(async (base) => {
    await register(client(base), 'Kilitli', 'dogru-sifre');
    const c = client(base);
    for (let i = 0; i < 5; i++) {
      assert.strictEqual((await c.req('POST', '/api/login', { username: 'Kilitli', password: 'yanlis-' + i })).status, 401);
    }
    // doğru şifre bile artık 429
    const r = await c.req('POST', '/api/login', { username: 'Kilitli', password: 'dogru-sifre' });
    assert.strictEqual(r.status, 429);
  }));

test('çıkış oturumu geçersiz kılar (eski çerezle girilemez)', () =>
  withServer(async (base) => {
    const c = client(base);
    await register(c, 'Cikis');
    const oldCookie = c.getCookie();
    assert.strictEqual((await c.req('POST', '/api/logout', {})).status, 200);
    assert.strictEqual((await c.req('GET', '/api/me')).status, 401);
    c.setCookie(oldCookie);
    assert.strictEqual((await c.req('GET', '/api/me')).status, 401);
  }));

test('giriş yapmadan oyun API\'si kullanılamaz', () =>
  withServer(async (base) => {
    const c = client(base);
    assert.strictEqual((await c.req('POST', '/api/bot/deal', { bet: 10 })).status, 401);
    assert.strictEqual((await c.req('POST', '/api/bot/action', { action: 'hit' })).status, 401);
    assert.strictEqual((await c.req('PUT', '/api/theme', { theme: {} })).status, 401);
  }));

test('POST application/json olmadan reddedilir (CSRF savunması)', () =>
  withServer(async (base) => {
    const c = client(base);
    const r = await c.req('POST', '/api/login', undefined, { 'Content-Type': 'text/plain' });
    assert.strictEqual(r.status, 415);
  }));

test('tur: jeton ve istatistik sunucuda doğru güncellenir', () =>
  withServer(async (base) => {
    const c = client(base);
    await register(c, 'Oyuncu');
    let chips = 1000;
    let played = 0;
    for (let i = 0; i < 12; i++) {
      let res = await c.req('POST', '/api/bot/deal', { bet: 50 });
      assert.strictEqual(res.status, 200);
      res = await finishRound(c, res);
      const r = res.json.round;
      assert.strictEqual(r.phase, 'finished');
      chips += r.net;
      played += 1;
      assert.strictEqual(res.json.user.chips, chips, 'jeton = önceki + net');
      assert.strictEqual(res.json.user.stats.played, played);
      const s = res.json.user.stats;
      assert.strictEqual(s.played, s.won + s.lost + s.draw);
    }
  }));

test('krupiyenin kapalı kartı tur bitene kadar tarayıcıya gönderilmez', () =>
  withServer(async (base) => {
    const c = client(base);
    await register(c, 'Gizli');
    let found = false;
    for (let i = 0; i < 40 && !found; i++) {
      const res = await c.req('POST', '/api/bot/deal', { bet: 10 });
      if (res.json.round.phase === 'player' || res.json.round.phase === 'insurance') {
        found = true;
        const hole = res.json.round.dealer[1];
        assert.strictEqual(hole.hidden, true);
        assert.strictEqual(hole.rank, undefined);
        assert.strictEqual(hole.suit, undefined);
        assert.ok(!res.text.includes('"shoe"'));
        // sayfa yenilenince (me) de gizli kalmalı ve tur devam etmeli
        const me = await c.req('GET', '/api/me');
        assert.strictEqual(me.json.round.rid, res.json.round.rid);
        assert.strictEqual(me.json.round.dealer[1].rank, undefined);
        await finishRound(c, res);
      } else {
        // blackjack yüzünden anında bitti
        assert.strictEqual(res.json.round.dealerHidden, false);
      }
    }
    assert.ok(found, 'devam eden tur bulunamadı');
  }));

test('hile denemeleri: geçersiz bahis, fazla bahis, çift tur, turu yokken hamle', () =>
  withServer(async (base) => {
    const c = client(base);
    await register(c, 'Hileci');
    assert.strictEqual((await c.req('POST', '/api/bot/action', { action: 'hit' })).status, 400);
    for (const bet of [0, -50, 5, 10.5, '100', null, 99999999, 1001]) {
      const r = await c.req('POST', '/api/bot/deal', { bet });
      assert.strictEqual(r.status, 400, 'bet=' + JSON.stringify(bet));
    }
    // yeterli jeton yokken
    let res;
    for (let i = 0; i < 40; i++) {
      res = await c.req('POST', '/api/bot/deal', { bet: 10 });
      if (res.json.round.phase === 'player' || res.json.round.phase === 'insurance') break;
    }
    if (res.json.round.phase === 'player' || res.json.round.phase === 'insurance') {
      assert.strictEqual((await c.req('POST', '/api/bot/deal', { bet: 10 })).status, 400); // zaten tur var
      assert.strictEqual((await c.req('POST', '/api/bot/action', { action: 'noclip' })).status, 400);
      await finishRound(c, res);
    }
  }));

test('jeton yenileme sadece jeton bitince çalışır', () =>
  withServer(async (base) => {
    const c = client(base);
    await register(c, 'Fakir');
    assert.strictEqual((await c.req('POST', '/api/bot/refill', {})).status, 400);
  }));

test('tema kaydedilir, geçersiz tema reddedilir', () =>
  withServer(async (base) => {
    const c = client(base);
    await register(c, 'Renkli');
    const theme = { preset: 'custom', felt: '#004400', accent: '#ffcc00', back: '#112233' };
    const ok = await c.req('PUT', '/api/theme', { theme });
    assert.strictEqual(ok.status, 200);
    assert.deepStrictEqual((await c.req('GET', '/api/me')).json.user.theme, theme);
    for (const bad of [{ ...theme, felt: 'red' }, { ...theme, preset: '<script>' }, { ...theme, back: '#12345' }, null]) {
      assert.strictEqual((await c.req('PUT', '/api/theme', { theme: bad })).status, 400);
    }
  }));

test('kullanıcılar birbirinin verisini göremez', () =>
  withServer(async (base) => {
    const a = client(base);
    const b = client(base);
    await register(a, 'Birinci');
    await register(b, 'Ikinci');
    await finishRound(a, await a.req('POST', '/api/bot/deal', { bet: 100 }));
    const meB = await b.req('GET', '/api/me');
    assert.strictEqual(meB.json.user.name, 'Ikinci');
    assert.strictEqual(meB.json.user.stats.played, 0);
    assert.strictEqual(meB.json.user.chips, 1000);
  }));

test('statik dosyalar: ana sayfa gelir, dizin dışına çıkılamaz', () =>
  withServer(async (base) => {
    const home = await fetch(base + '/');
    assert.strictEqual(home.status, 200);
    assert.match(await home.text(), /Blackjack/);
    assert.strictEqual(home.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(home.headers.get('content-security-policy'));
    assert.strictEqual((await fetch(base + '/js/engine.js')).status, 200);
    assert.strictEqual((await fetch(base + '/yok.html')).status, 404);
    // fetch yolu normalize ettiği için ham HTTP ile dene
    for (const p of ['/../server/db.js', '/..%2fserver/db.js', '/%2e%2e/server/auth.js', '/js/%00']) {
      const status = await new Promise((resolve, reject) => {
        const url = new URL(base);
        http
          .get({ host: url.hostname, port: url.port, path: p }, (res) => {
            res.resume();
            resolve(res.statusCode);
          })
          .on('error', reject);
      });
      assert.ok(status === 404 || status === 400, p + ' -> ' + status);
    }
  }));

// ---------- Online uçlar ----------

test('online: giriş yapmadan lobi, katılma ve canlı akış kullanılamaz', () =>
  withServer(async (base) => {
    const c = client(base);
    assert.strictEqual((await c.req('GET', '/api/online/tables')).status, 401);
    assert.strictEqual((await c.req('POST', '/api/online/join', { table: 't1' })).status, 401);
    assert.strictEqual((await c.req('POST', '/api/online/bet', { amount: 10 })).status, 401);
    assert.strictEqual((await c.req('POST', '/api/online/action', { action: 'hit' })).status, 401);
    assert.strictEqual((await c.req('GET', '/api/online/stream')).status, 401);
  }));

test('online: geçersiz masa, masada değilken bahis/hamle/akış reddedilir', () =>
  withServer(async (base) => {
    const c = client(base);
    await register(c, 'Gezgin');
    for (const table of ['t99999', '../x', 5, null, 't1; drop']) {
      assert.strictEqual((await c.req('POST', '/api/online/join', { table })).status, 400, JSON.stringify(table));
    }
    assert.strictEqual((await c.req('POST', '/api/online/join', { table: 't9' })).status, 400);
    assert.strictEqual((await c.req('POST', '/api/online/bet', { amount: 10 })).status, 400);
    assert.strictEqual((await c.req('POST', '/api/online/action', { action: 'hit' })).status, 400);
    assert.strictEqual((await c.req('GET', '/api/online/stream')).status, 409);
    const lobby = await c.req('GET', '/api/online/tables');
    assert.strictEqual(lobby.json.tables.filter((x) => x.kind === 'blackjack').length, 4);
    assert.strictEqual(lobby.json.tables.filter((x) => x.kind === 'roulette').length, 1);
    assert.strictEqual(lobby.json.tableId, null);
  }));

test('online: masadayken bot oynanamaz; bot turu sürerken masaya oturulamaz', () =>
  withServer(async (base) => {
    const c = client(base);
    await register(c, 'Cifte');
    const j = await c.req('POST', '/api/online/join', { table: 't1' });
    assert.strictEqual(j.status, 200);
    assert.strictEqual((await c.req('GET', '/api/me')).json.tableId, 't1');
    assert.strictEqual((await c.req('POST', '/api/bot/deal', { bet: 10 })).status, 400);
    assert.strictEqual((await c.req('POST', '/api/online/leave', {})).status, 200);
    assert.strictEqual((await c.req('GET', '/api/me')).json.tableId, null);

    // bot turu başlat (blackjack ile anında bitmeyen bir tur bulana kadar)
    let res;
    for (let i = 0; i < 40; i++) {
      res = await c.req('POST', '/api/bot/deal', { bet: 10 });
      if (res.json.round.phase === 'player' || res.json.round.phase === 'insurance') break;
    }
    if (res.json.round.phase === 'player' || res.json.round.phase === 'insurance') {
      assert.strictEqual((await c.req('POST', '/api/online/join', { table: 't1' })).status, 400);
      await finishRound(c, res);
    }
  }));

test('online: çıkış yapınca koltuk boşalır, iki kullanıcı lobide birbirini görür', () =>
  withServer(async (base) => {
    const a = client(base);
    const b = client(base);
    await register(a, 'Sol');
    await register(b, 'Sag');
    await a.req('POST', '/api/online/join', { table: 't2' });
    await b.req('POST', '/api/online/join', { table: 't2' });
    let lobby = await a.req('GET', '/api/online/tables');
    assert.strictEqual(lobby.json.tables.find((t) => t.id === 't2').players, 2);
    await a.req('POST', '/api/logout', {});
    lobby = await b.req('GET', '/api/online/tables');
    assert.strictEqual(lobby.json.tables.find((t) => t.id === 't2').players, 1);
  }));

test('sunucu tur ortasında yeniden başlarsa masadaki bahis iade edilir (gerçek dosya veritabanı)', async () => {
  const os = require('node:os');
  const path = require('node:path');
  const fs = require('node:fs');
  const file = path.join(os.tmpdir(), 'bj-restart-' + process.pid + '-' + Date.now() + '.db');
  const start = async () => {
    const server = createApp({ dbFile: file });
    await server.ready;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, base: 'http://127.0.0.1:' + server.address().port };
  };
  const stop = (server) => new Promise((resolve) => server.close(resolve));

  try {
    let s = await start();
    assert.strictEqual(s.server.refundedAtStart, 0);
    const c = client(s.base);
    await register(c, 'Kazazede');
    assert.strictEqual((await c.req('POST', '/api/online/join', { table: 't1' })).status, 200);
    assert.strictEqual((await c.req('POST', '/api/online/bet', { amount: 100 })).status, 200);
    const me = await c.req('GET', '/api/me');
    assert.strictEqual(me.json.user.chips, 900, 'bahis emanette, jetondan düşülmüş');
    await stop(s.server); // tur ortasında "çökme"

    s = await start();
    assert.strictEqual(s.server.refundedAtStart, 1);
    const c2 = client(s.base);
    const login = await c2.req('POST', '/api/login', { username: 'Kazazede', password: 'sifre123' });
    assert.strictEqual(login.status, 200);
    assert.strictEqual(login.json.user.chips, 1000, 'bahis iade edildi');
    assert.strictEqual(login.json.tableId, null, 'masa bellekten gitti, koltuk yok');
    await stop(s.server);

    s = await start();
    assert.strictEqual(s.server.refundedAtStart, 0, 'üçüncü açılışta iade yok');

    // Düzgün kapanış (güncelleme / SIGTERM): bahis hemen iade edilir
    const c3 = client(s.base);
    await c3.req('POST', '/api/login', { username: 'Kazazede', password: 'sifre123' });
    await c3.req('POST', '/api/online/join', { table: 't1' });
    await c3.req('POST', '/api/online/bet', { amount: 200 });
    assert.strictEqual((await c3.req('GET', '/api/me')).json.user.chips, 800);
    await s.server.shutdown();
    s = await start();
    assert.strictEqual(s.server.refundedAtStart, 0, 'düzgün kapanışta iade zaten yapılmıştı');
    const c4 = client(s.base);
    const l4 = await c4.req('POST', '/api/login', { username: 'Kazazede', password: 'sifre123' });
    assert.strictEqual(l4.json.user.chips, 1000);
    await stop(s.server);
  } finally {
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.unlinkSync(file + suffix);
      } catch (e) {}
    }
  }
});

test('/healthz veritabanına dokunmadan "ok" döner', () =>
  withServer(async (base) => {
    const r = await client(base).req('GET', '/healthz');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.text, 'ok');
  }));

test('çevrimiçi masadayken bot oyunu ve jeton yenileme reddedilir', () =>
  withServer(async (base) => {
    const c = client(base);
    await register(c, 'Masada');
    assert.strictEqual((await c.req('POST', '/api/online/join', { table: 't1' })).status, 200);
    assert.strictEqual((await c.req('POST', '/api/bot/deal', { bet: 10 })).status, 400);
    assert.strictEqual((await c.req('POST', '/api/bot/refill', {})).status, 400);
  }));

test('liderlik tablosu: giriş ister, sıralar ve kendini işaretler', () =>
  withServer(async (base) => {
    assert.strictEqual((await client(base).req('GET', '/api/leaderboard')).status, 401);
    const a = client(base);
    const b = client(base);
    await register(a, 'Birinci');
    await register(b, 'Ikinci');
    // Ikinci bir tur oynayıp jetonunu değiştirsin
    const d = await b.req('POST', '/api/bot/deal', { bet: 100 });
    await finishRound(b, d);
    const r = await a.req('GET', '/api/leaderboard');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.players.length, 2);
    assert.deepStrictEqual(r.json.players.map((p) => p.rank), [1, 2]);
    assert.strictEqual(r.json.players.filter((p) => p.you).length, 1);
    assert.strictEqual(r.json.players.find((p) => p.you).name, 'Birinci');
    assert.ok(r.json.players[0].chips >= r.json.players[1].chips);
  }));

test('günlük jeton: gün başına bir kez, ertesi gün yeniden, masadayken alınamaz', async () => {
  let clock = Date.UTC(2026, 10, 30, 12, 0, 0);
  const backend = makeBackend();
  const server = createApp(
    USE_PG ? { store: backend.store, storeIsRemote: true, now: () => clock } : { dbFile: ':memory:', now: () => clock }
  );
  await server.ready;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const c = client(base);
    const reg = await register(c, 'Gunluk');
    assert.strictEqual(reg.json.user.dailyAvailable, true);
    assert.strictEqual(reg.json.user.dailyChips, 1000);

    await c.req('POST', '/api/online/join', { table: 't1' });
    assert.strictEqual((await c.req('POST', '/api/daily', {})).status, 400, 'masadayken alınamaz');
    await c.req('POST', '/api/online/leave', {});

    const r1 = await c.req('POST', '/api/daily', {});
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r1.json.user.chips, 2000);
    assert.strictEqual(r1.json.user.dailyAvailable, false);
    assert.strictEqual((await c.req('POST', '/api/daily', {})).status, 400, 'aynı gün ikinci kez yok');

    clock += 24 * 3600 * 1000; // ertesi gün
    assert.strictEqual((await c.req('GET', '/api/me')).json.user.dailyAvailable, true);
    assert.strictEqual((await c.req('POST', '/api/daily', {})).json.user.chips, 3000);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await backend.close();
  }
});

test('sohbet: masada olmayan yazamaz, masadaki yazar', () =>
  withServer(async (base) => {
    const c = client(base);
    await register(c, 'Sohbetci');
    assert.strictEqual((await c.req('POST', '/api/online/chat', { text: 'selam' })).status, 400);
    await c.req('POST', '/api/online/join', { table: 't1' });
    assert.strictEqual((await c.req('POST', '/api/online/chat', { text: '<b>selam</b>' })).status, 200);
    assert.strictEqual((await client(base).req('POST', '/api/online/chat', { text: 'x' })).status, 401);
  }));

test('sigorta (bota karşı): As açıkken sorulur, hamleler kilitli, jeton hesabı tutar', () =>
  withServer(async (base) => {
    const c = client(base);
    await register(c, 'Sigortaci');
    let chips = 1000;
    let seen = 0;
    for (let i = 0; i < 150 && seen < 3; i++) {
      let res = await c.req('POST', '/api/bot/deal', { bet: 10 });
      const round = res.json.round;
      if (round.phase === 'insurance') {
        seen++;
        assert.strictEqual(round.insurance.cost, 5);
        assert.strictEqual(round.dealer[1].hidden, true, 'kapalı kart sızmamalı');
        assert.strictEqual((await c.req('POST', '/api/bot/action', { action: 'hit' })).status, 400);
        res = await c.req('POST', '/api/bot/action', { action: seen === 1 ? 'decline' : 'insure' });
        assert.strictEqual(res.status, 200);
        assert.notStrictEqual(res.json.round.phase, 'insurance');
      }
      res = await finishRound(c, res);
      chips += res.json.round.net;
      assert.strictEqual(res.json.user.chips, chips, 'jeton = önceki + net (sigorta dahil)');
    }
    assert.ok(seen >= 1, '150 elde As açık gelmedi (olasılık çok düşük)');
  }));

// Jetonu bitirmek için veritabanına doğrudan yazan sunucu
async function withServerAndStore(fn) {
  const backend = makeBackend();
  const server = createApp({ store: backend.store, storeIsRemote: USE_PG });
  await server.ready;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn('http://127.0.0.1:' + server.address().port, backend.store);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await backend.close();
  }
}

test('çek: jetonu biten ana menüden 500 jeton alır; jetonu olan alamaz; eşzamanlı iki istekten biri geçer', () =>
  withServerAndStore(async (base, store) => {
    const c = client(base);
    await register(c, 'Cekci');
    let me = await c.req('GET', '/api/me');
    assert.strictEqual(me.json.user.refillAvailable, false);
    assert.strictEqual((await c.req('POST', '/api/refill', {})).status, 400, 'jetonu olana verilmez');

    const id = (await store.findUserByName('Cekci')).id;
    await store.setChips(id, 0);
    me = await c.req('GET', '/api/me');
    assert.strictEqual(me.json.user.refillAvailable, true);
    assert.strictEqual(me.json.user.refillChips, 500);

    const [r1, r2] = await Promise.all([c.req('POST', '/api/refill', {}), c.req('POST', '/api/refill', {})]);
    assert.deepStrictEqual([r1.status, r2.status].sort(), [200, 400]);
    me = await c.req('GET', '/api/me');
    assert.strictEqual(me.json.user.chips, 500);
    assert.strictEqual(me.json.user.refillAvailable, false);
  }));

test('çek: masadayken (blackjack ya da rulet) alınamaz', () =>
  withServerAndStore(async (base, store) => {
    const c = client(base);
    await register(c, 'Masaci');
    const id = (await store.findUserByName('Masaci')).id;
    await store.setChips(id, 0);
    assert.strictEqual((await c.req('POST', '/api/online/join', { table: 'r1' })).status, 200);
    assert.strictEqual((await c.req('POST', '/api/refill', {})).status, 400);
    assert.strictEqual((await c.req('POST', '/api/online/leave', {})).status, 200);
    assert.strictEqual((await c.req('POST', '/api/refill', {})).status, 200);
  }));

test('rulet: API ile masaya katıl, bahis yap, geçersiz bahisler 400 döner', () =>
  withServer(async (base) => {
    const c = client(base);
    await register(c, 'Ruletci');
    assert.strictEqual((await c.req('POST', '/api/online/roulette', { action: 'bet', type: 'red', amount: 10 })).status, 400, 'masada değil');
    const j = await c.req('POST', '/api/online/join', { table: 'r1' });
    assert.strictEqual(j.status, 200);
    assert.strictEqual(j.json.tableId, 'r1');
    for (const body of [
      { action: 'bet', type: 'red', amount: 5 },
      { action: 'bet', type: 'red', amount: 1.5 },
      { action: 'bet', type: 'red', amount: '10' },
      { action: 'bet', type: 'straight', value: 40, amount: 10 },
      { action: 'bet', type: 'nope', amount: 10 },
      { action: 'bet', type: 'red', amount: 99999 },
      { action: 'zzz' },
      {},
    ]) {
      assert.strictEqual((await c.req('POST', '/api/online/roulette', body)).status, 400, JSON.stringify(body));
    }
    assert.strictEqual((await c.req('POST', '/api/online/roulette', { action: 'bet', type: 'red', amount: 50 })).status, 200);
    assert.strictEqual((await c.req('POST', '/api/online/roulette', { action: 'undo' })).status, 200);
    const lobby = await c.req('GET', '/api/online/tables');
    assert.strictEqual(lobby.json.tableId, 'r1');
    assert.strictEqual(lobby.json.tables.find((x) => x.id === 'r1').players, 1);
    // blackjack uç noktaları rulet masasında reddedilir
    assert.strictEqual((await c.req('POST', '/api/online/bet', { amount: 10 })).status, 400);
    assert.strictEqual((await c.req('POST', '/api/online/action', { action: 'hit' })).status, 400);
  }));

// ---------- Admin ----------

async function withAdminServer(fn) {
  const backend = makeBackend();
  const server = createApp({ store: backend.store, storeIsRemote: USE_PG, adminUsername: 'patron', adminPassword: 'gizli1234' });
  await server.ready;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn('http://127.0.0.1:' + server.address().port, backend.store);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await backend.close();
  }
}

test('admin: ortam ayarından hesap açılır, giriş yapar, admin görünür; normal kullanıcı admin değildir', () =>
  withAdminServer(async (base) => {
    const a = client(base);
    assert.strictEqual((await a.req('POST', '/api/login', { username: 'patron', password: 'yanlis123' })).status, 401);
    const ok = await a.req('POST', '/api/login', { username: 'patron', password: 'gizli1234' });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.json.user.admin, true);

    const u = client(base);
    await register(u, 'Normal');
    const me = await u.req('GET', '/api/me');
    assert.strictEqual(me.json.user.admin, false);
    assert.strictEqual((await u.req('POST', '/api/admin/kick', { name: 'patron' })).status, 403, 'normal kullanıcı atamaz');
    assert.strictEqual((await client(base).req('POST', '/api/admin/kick', { name: 'x' })).status, 401);
  }));

test('admin: kullanıcı adını başkası önceden aldıysa admin sahibi hesabı devralır; yeniden başlatmada şifre eşitlenir', async () => {
  const backend = makeBackend();
  try {
    await backend.store.init();
    // Birisi "patron" adını önceden kaydetmiş
    const { hashPassword } = require('../server/auth.js');
    const h = await hashPassword('baskasinin1');
    await backend.store.createUser({ username: 'Patron', passSalt: h.salt, passHash: h.hash, chips: 1000 });
    const server = createApp({ store: backend.store, storeIsRemote: USE_PG, adminUsername: 'patron', adminPassword: 'gizli1234' });
    await server.ready;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const c = client('http://127.0.0.1:' + server.address().port);
    assert.strictEqual((await c.req('POST', '/api/login', { username: 'patron', password: 'baskasinin1' })).status, 401);
    const ok = await c.req('POST', '/api/login', { username: 'patron', password: 'gizli1234' });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.json.user.admin, true);
    await new Promise((resolve) => server.close(resolve));
  } finally {
    await backend.close();
  }
});

test('admin: masadaki oyuncuyu API ile atar; atılan geri giremez; masada olmayan 404', () =>
  withAdminServer(async (base) => {
    const a = client(base);
    await a.req('POST', '/api/login', { username: 'patron', password: 'gizli1234' });
    const u = client(base);
    await register(u, 'Atilacak');
    assert.strictEqual((await a.req('POST', '/api/admin/kick', { name: 'Atilacak' })).status, 404);
    assert.strictEqual((await u.req('POST', '/api/online/join', { table: 't1' })).status, 200);
    assert.strictEqual((await a.req('POST', '/api/admin/kick', { name: 'atilacak' })).status, 200);
    const again = await u.req('POST', '/api/online/join', { table: 't1' });
    assert.strictEqual(again.status, 400);
    assert.match(again.json.error, /Admin seni masadan attı/);
    assert.strictEqual((await a.req('POST', '/api/admin/kick', { name: '' })).status, 400);
  }));

// ---------- Slot makinesi ----------

const SLOTS = require('../server/slots.js');
// Şeritteki sembolün ilk sırasını verir; sabit zar: her makara için bir sıra
const at = (sym) => SLOTS.STRIP.indexOf(sym);
async function withSlotServer(indices, fn) {
  const backend = makeBackend();
  let i = 0;
  const server = createApp({ store: backend.store, storeIsRemote: USE_PG, slotRng: () => indices[i++ % indices.length] });
  await server.ready;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn('http://127.0.0.1:' + server.address().port, backend.store);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await backend.close();
  }
}

test('slot: kurallar (3 aynı, kiraz, hiçbiri, jackpot yalnız en yüksek bahisle)', () => {
  const ev = (r, bet = 10) => SLOTS.evaluate(r, bet);
  assert.strictEqual(ev(['lemon', 'lemon', 'lemon']).multiplier, 6);
  assert.strictEqual(ev(['cherry', 'cherry', 'cherry']).multiplier, 8);
  assert.strictEqual(ev(['cherry', 'cherry', 'bell']).multiplier, 2);
  assert.strictEqual(ev(['bell', 'cherry', 'lemon']).multiplier, 1);
  assert.strictEqual(ev(['bell', 'lemon', 'bar']).multiplier, 0);
  assert.strictEqual(ev(['seven', 'seven', 'seven'], 10).multiplier, 100);
  assert.strictEqual(ev(['seven', 'seven', 'seven'], 10).jackpot, false);
  assert.strictEqual(ev(['seven', 'seven', 'seven'], 100).jackpot, true);
  assert.strictEqual(SLOTS.STRIP.length, 20);
  // geri dönüş oranı ev lehine: tüm 8000 kombinasyonun ortalaması 1'in altında
  let ret = 0;
  for (const a of SLOTS.STRIP) for (const b of SLOTS.STRIP) for (const c of SLOTS.STRIP) ret += ev([a, b, c], 10).multiplier;
  const rtp = ret / SLOTS.STRIP.length ** 3;
  assert.ok(rtp > 0.85 && rtp < 0.97, 'RTP ' + rtp);
});

test('slot: çevirme jeton ve istatistik günceller; kazanç ödenir; geçersiz bahis ve yetmeyen jeton reddedilir', () =>
  withSlotServer([at('lemon'), at('lemon'), at('lemon')], async (base, store) => {
    const c = client(base);
    await register(c, 'Slotcu');
    assert.strictEqual((await c.req('POST', '/api/slots/spin', { bet: 7 })).status, 400);
    assert.strictEqual((await c.req('POST', '/api/slots/spin', { bet: '10' })).status, 400);
    const r = await c.req('POST', '/api/slots/spin', { bet: 50 });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.json.reels, ['lemon', 'lemon', 'lemon']);
    assert.strictEqual(r.json.payout, 300);
    assert.strictEqual(r.json.net, 250);
    assert.strictEqual(r.json.user.chips, 1250);
    const id = (await store.findUserByName('Slotcu')).id;
    await store.setChips(id, 5);
    assert.strictEqual((await c.req('POST', '/api/slots/spin', { bet: 10 })).status, 400, 'yetmiyor');
    assert.strictEqual((await c.req('GET', '/api/me')).json.user.chips, 5, 'reddedilen çevirme jeton düşmez');
    assert.strictEqual((await client(base).req('POST', '/api/slots/spin', { bet: 10 })).status, 401);
  }));

test('slot: kaybedilen bahis havuzu besler; 100 jetonla 7-7-7 havuzun hepsini alır, havuz tohuma döner', async () => {
  const seq = [at('bell'), at('lemon'), at('bar'), at('seven'), at('seven'), at('seven')];
  await withSlotServer(seq, async (base) => {
    const c = client(base);
    await register(c, 'Jackpotcu');
    const lose = await c.req('POST', '/api/slots/spin', { bet: 100 }); // bell lemon bar: kayıp, ev 100 kazandı -> +3
    assert.strictEqual(lose.json.payout, 0);
    assert.strictEqual(lose.json.pool, 1003);
    const win = await c.req('POST', '/api/slots/spin', { bet: 100 }); // seven x3
    assert.strictEqual(win.json.jackpot, true);
    assert.strictEqual(win.json.payout, 1003);
    assert.strictEqual(win.json.user.chips, 1000 - 100 - 100 + 1003);
    assert.strictEqual(win.json.pool, 1000);
    const info = await c.req('GET', '/api/slots');
    assert.strictEqual(info.json.pool, 1000);
    assert.deepStrictEqual(info.json.bets, [10, 25, 50, 100]);
  });
});

test('slot: masadayken oynanamaz; eşzamanlı çevirmelerde jeton tam olarak başarılı çevirme kadar düşer', () =>
  withSlotServer([at('bell'), at('lemon'), at('bar')], async (base) => {
    const c = client(base);
    await register(c, 'Masalici');
    assert.strictEqual((await c.req('POST', '/api/online/join', { table: 't1' })).status, 200);
    assert.strictEqual((await c.req('POST', '/api/slots/spin', { bet: 10 })).status, 400);
    await c.req('POST', '/api/online/leave', {});
    const rs = await Promise.all([c.req('POST', '/api/slots/spin', { bet: 10 }), c.req('POST', '/api/slots/spin', { bet: 10 })]);
    assert.ok(rs.every((x) => x.status === 200 || x.status === 400));
    const ok = rs.filter((x) => x.status === 200).length;
    assert.ok(ok >= 1);
    assert.strictEqual((await c.req('GET', '/api/me')).json.user.chips, 1000 - 10 * ok, 'her başarılı çevirme tam bir kez düştü');
  }));

test('slot makineleri: 5 ve 7 makara kuralları, bahis listesi makineye göre, geri dönüş ~%92', () => {
  const m5 = (r, b = 100) => SLOTS.evaluate(r, b, 'm5');
  assert.strictEqual(m5(['lemon', 'lemon', 'lemon', 'bar', 'bar']).multiplier, 6);
  assert.strictEqual(m5(['lemon', 'lemon', 'lemon', 'lemon', 'bar']).multiplier, 30);
  assert.strictEqual(m5(['bar', 'lemon', 'lemon', 'lemon', 'lemon']).multiplier, 0, 'soldan başlamayan dizi ödemez');
  assert.strictEqual(m5(['cherry', 'cherry', 'bar', 'bar', 'bar']).multiplier, 2);
  assert.strictEqual(m5(['cherry', 'bar', 'bar', 'bar', 'bar']).multiplier, 1);
  assert.strictEqual(m5(['seven', 'seven', 'seven', 'seven', 'bar'], 1000).jackpot, true);
  assert.strictEqual(m5(['seven', 'seven', 'seven', 'seven', 'bar'], 500).jackpot, false);
  assert.strictEqual(m5(['seven', 'seven', 'seven', 'bar', 'bar'], 1000).jackpot, false);
  assert.strictEqual(SLOTS.spin(null, 'm7').length, 7);
  assert.deepStrictEqual(SLOTS.MACHINES.m7.bets, [500, 1000, 2500, 5000]);
  for (const id of ['m3', 'm5', 'm7']) {
    const r = SLOTS.theoreticalRtp(id);
    assert.ok(r > 0.88 && r < 0.95, id + ' RTP ' + r);
    assert.strictEqual(SLOTS.MACHINES[id].strip.length, 20);
  }
});

test('slot: 5 makaralı makine çevirir, makineye özgü bahis ister, bilinmeyen makine reddedilir', () =>
  withSlotServer([3, 3, 3, 16, 16], // m5 şeridinde: indeks 3 = lemon, 16 = bar
   async (base, store) => {
    const c = client(base);
    await register(c, 'Megacu');
    const info = await c.req('GET', '/api/slots');
    assert.strictEqual(info.json.machines.length, 3);
    assert.strictEqual((await c.req('POST', '/api/slots/spin', { machine: 'm9', bet: 100 })).status, 400);
    assert.strictEqual((await c.req('POST', '/api/slots/spin', { machine: 'm5', bet: 10 })).status, 400, 'm3 bahsi m5te geçersiz');
    const r = await c.req('POST', '/api/slots/spin', { machine: 'm5', bet: 100 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.reels.length, 5);
    assert.strictEqual(r.json.payout, 600); // 3 limon = 6x
    assert.strictEqual(r.json.user.chips, 1000 - 100 + 600);
  }));

test('admin: jeton ekleme yalnız adminde çalışır, tutar denetlenir', () =>
  withAdminServer(async (base) => {
    const a = client(base);
    await a.req('POST', '/api/login', { username: 'patron', password: 'gizli1234' });
    const u = client(base);
    await register(u, 'Normal');
    assert.strictEqual((await u.req('POST', '/api/admin/grant', { name: 'Normal', amount: 100 })).status, 403);
    const before = (await a.req('GET', '/api/me')).json.user.chips;
    const r = await a.req('POST', '/api/admin/grant', { amount: 5000 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.user.chips, before + 5000, 'ad boşsa kendine ekler');
    const r2 = await a.req('POST', '/api/admin/grant', { name: 'Normal', amount: 2500 });
    assert.strictEqual(r2.status, 200);
    assert.strictEqual((await u.req('GET', '/api/me')).json.user.chips, r2.json.chips);
    assert.strictEqual((await a.req('POST', '/api/admin/grant', { name: 'Normal', amount: -5 })).status, 400);
    assert.strictEqual((await a.req('POST', '/api/admin/grant', { name: 'Normal', amount: 'x' })).status, 400);
    assert.strictEqual((await a.req('POST', '/api/admin/grant', { name: 'yokboyle', amount: 5 })).status, 404);
  }));

async function withTransferServer(minPlayed, fn) {
  const backend = makeBackend();
  const old = process.env.TRANSFER_MIN_PLAYED;
  process.env.TRANSFER_MIN_PLAYED = String(minPlayed);
  const server = createApp({ store: backend.store, storeIsRemote: USE_PG });
  if (old === undefined) delete process.env.TRANSFER_MIN_PLAYED; else process.env.TRANSFER_MIN_PLAYED = old;
  await server.ready;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn('http://127.0.0.1:' + server.address().port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await backend.close();
  }
}

test('transfer: az tur oynayan gönderemez', () =>
  withTransferServer(10, async (base) => {
    const a = client(base), b = client(base);
    await register(a, 'Gonderen'); await register(b, 'Alici');
    const r = await a.req('POST', '/api/transfer', { name: 'Alici', amount: 100 });
    assert.strictEqual(r.status, 400);
    assert.match(r.json.error, /tur oynamış/);
  }));

test('transfer: jeton gider, sınırlar denetlenir, kendine ve olmayan kullanıcıya gönderilemez', () =>
  withTransferServer(0, async (base) => {
    const a = client(base), b = client(base);
    await register(a, 'Gonderen'); await register(b, 'Alici');
    const r = await a.req('POST', '/api/transfer', { name: 'alici', amount: 300 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.user.chips, 700);
    assert.strictEqual((await b.req('GET', '/api/me')).json.user.chips, 1300);
    assert.strictEqual((await a.req('POST', '/api/transfer', { name: 'Alici', amount: 50 })).status, 400, 'en az 100');
    assert.strictEqual((await a.req('POST', '/api/transfer', { name: 'Alici', amount: 12.5 })).status, 400, 'tam sayı');
    assert.strictEqual((await a.req('POST', '/api/transfer', { name: 'Alici', amount: -500 })).status, 400);
    assert.strictEqual((await a.req('POST', '/api/transfer', { name: 'Alici', amount: 5000 })).status, 400, 'bakiye yetmez');
    assert.strictEqual((await a.req('POST', '/api/transfer', { name: 'Gonderen', amount: 100 })).status, 400, 'kendine');
    assert.strictEqual((await a.req('POST', '/api/transfer', { name: 'Yokkk', amount: 100 })).status, 404);
    assert.strictEqual((await b.req('GET', '/api/me')).json.user.chips, 1300, 'değişmedi');
    assert.strictEqual((await client(base).req('POST', '/api/transfer', { name: 'Alici', amount: 100 })).status, 401);
  }));
