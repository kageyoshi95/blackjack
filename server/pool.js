'use strict';
/*
 * Bilardo düellosu: iki oyuncu karşılıklı jeton koyar, kazanan ikisini de alır.
 * - Meydan okuyan bahsini hemen emanete koyar (iptalde iade), rakip katılınca o da koyar.
 * - Vuruşu sunucu simüle eder (billiards.js). İstemciler yalnızca kaydı oynatır.
 * - Süre sınırı (varsayılan 40 sn): geçerse faul, 3 kez üst üste geçerse hükmen yenilgi.
 * - Bağlantı koparsa 60 sn bekler, dönmezse hükmen yenilgi.
 */
const B = require('./billiards');
const crypto = require('node:crypto');

const { GameError } = require('./botgame');

class PoolError extends GameError {}

const DEFAULT_STAKES = [5000, 10000, 25000, 50000];
const DEFAULT_TIMING = {
  turnMs: 40000,
  graceMs: 60000,
  waitingGraceMs: 90000,
  waitingMaxMs: 15 * 60 * 1000,
  animPadMs: 600,
  startDelayMs: 1500,
  tickMs: 1000,
};

function createPoolManager(store, opts = {}) {
  const stakes = opts.stakes || DEFAULT_STAKES;
  const timing = Object.assign({}, DEFAULT_TIMING, opts.timing || {});
  const rng = opts.rng || ((n) => crypto.randomInt(0, n));
  const onUser = opts.onUser || (() => {}); // (userId, row) güncel jeton bilgisi
  const matches = new Map(); // id -> match
  const byUser = new Map(); // userId -> match
  let nextId = 1;
  let queue = Promise.resolve();
  let closed = false;

  const exec = (fn) => {
    const p = queue.then(fn);
    queue = p.catch(() => {});
    return p;
  };

  function viewOf(m, userId) {
    const you = m.players.findIndex((p) => p && p.userId === userId);
    return {
      id: m.id,
      stake: m.stake,
      status: m.status,
      you,
      players: m.players.map((p, i) => (p ? { name: p.name, connected: p.connected, group: m.groups[i], timeouts: p.timeouts } : null)),
      turn: m.turn,
      ballInHand: m.ballInHand,
      breakShot: m.breakShot,
      balls: m.balls.map((b) => ({ id: b.id, x: b.x, y: b.y, potted: b.potted })),
      readyAt: m.readyAt,
      deadline: m.deadline,
      now: Date.now(),
      seq: m.seq,
      winner: m.winner,
      endReason: m.endReason,
      message: m.message,
      pot: m.stake * 2,
    };
  }

  function send(m, event, payloadFor) {
    for (const c of [...m.clients]) {
      try {
        c.res.write('event: ' + event + '\ndata: ' + JSON.stringify(payloadFor(c.userId)) + '\n\n');
      } catch (e) {
        m.clients.delete(c);
      }
    }
  }
  const broadcast = (m) => send(m, 'state', (uid) => viewOf(m, uid));

  async function refundPlayer(userId) {
    const row = await store.refundEscrow(userId);
    onUser(userId, row);
  }

  function drop(m) {
    matches.delete(m.id);
    for (const p of m.players) if (p && byUser.get(p.userId) === m) byUser.delete(p.userId);
  }

  async function finish(m, winnerIdx, reason) {
    if (m.status === 'finished') return;
    m.status = 'finished';
    m.winner = winnerIdx;
    m.endReason = reason;
    m.deadline = null;
    const loserIdx = 1 - winnerIdx;
    const w = m.players[winnerIdx];
    const l = m.players[loserIdx];
    try {
      onUser(w.userId, await store.settle(w.userId, m.stake * 2, 'win'));
      onUser(l.userId, await store.settle(l.userId, 0, 'lose'));
    } catch (e) {
      console.error('Bilardo ödeme hatası:', e);
    }
    drop(m);
    broadcast(m);
    setTimeout(() => m.clients.forEach((c) => { try { c.res.end(); } catch (e) {} }), 1500).unref();
  }

  async function cancel(m, text) {
    if (m.status !== 'waiting') return;
    m.status = 'finished';
    m.endReason = text || 'Meydan okuma iptal edildi.';
    const host = m.players[0];
    try {
      await refundPlayer(host.userId);
    } catch (e) {
      console.error(e);
    }
    drop(m);
    broadcast(m);
    m.clients.forEach((c) => { try { c.res.end(); } catch (e) {} });
  }

  function startMatch(m) {
    m.balls = B.newRack(rng);
    m.status = 'playing';
    m.turn = rng(2); // açılışı kim yapar
    m.groups = [null, null];
    m.ballInHand = 'head';
    m.breakShot = true;
    m.readyAt = Date.now() + timing.startDelayMs;
    m.deadline = m.readyAt + timing.turnMs;
    m.message = m.players[m.turn].name + ' açılış vuruşunu yapıyor.';
  }

  function remaining(m, g) {
    return m.balls.filter((b) => !b.potted && b.id !== 0 && B.groupOf(b.id) === g).length;
  }

  const api = {
    stakes,
    timing,
    matchOf: (userId) => byUser.get(userId) || null,
    inMatch: (userId) => byUser.has(userId),
    hasStakes: () => [...matches.values()].some((m) => m.status === 'waiting' || m.status === 'playing'),

    list(userId) {
      const open = [];
      for (const m of matches.values()) {
        if (m.status !== 'waiting') continue;
        const host = m.players[0];
        if (!host.connected) continue;
        open.push({ id: m.id, host: host.name, stake: m.stake, mine: host.userId === userId });
      }
      const mine = byUser.get(userId);
      return { challenges: open, stakes, matchId: mine ? mine.id : null };
    },

    create: (user, stake) =>
      exec(async () => {
        if (byUser.has(user.id)) throw new PoolError('Zaten bir bilardo maçındasın.');
        if (!stakes.includes(stake)) throw new PoolError('Geçersiz bahis.');
        const row = await store.stake(user.id, stake);
        if (!row) throw new PoolError('Bu bahis için yeterli jetonun yok.');
        onUser(user.id, row);
        const m = {
          id: 'p' + nextId++,
          stake,
          status: 'waiting',
          players: [{ userId: user.id, name: user.display_name || user.name, connected: false, lastSeen: Date.now(), timeouts: 0 }, null],
          clients: new Set(),
          balls: B.newRack(rng),
          groups: [null, null],
          turn: 0,
          ballInHand: 'head',
          breakShot: true,
          readyAt: 0,
          deadline: null,
          seq: 0,
          winner: null,
          endReason: null,
          message: '',
          createdAt: Date.now(),
        };
        matches.set(m.id, m);
        byUser.set(user.id, m);
        return { id: m.id };
      }),

    join: (user, id) =>
      exec(async () => {
        const m = matches.get(id);
        if (!m || m.status !== 'waiting') throw new PoolError('Bu meydan okuma artık yok.');
        if (byUser.has(user.id)) throw new PoolError('Zaten bir bilardo maçındasın.');
        if (m.players[0].userId === user.id) throw new PoolError('Kendi meydan okumana katılamazsın.');
        const row = await store.stake(user.id, m.stake);
        if (!row) throw new PoolError('Bu bahis için yeterli jetonun yok.');
        onUser(user.id, row);
        m.players[1] = { userId: user.id, name: user.display_name || user.name, connected: false, lastSeen: Date.now(), timeouts: 0 };
        byUser.set(user.id, m);
        startMatch(m);
        broadcast(m);
        return { id: m.id };
      }),

    // Bekleyen meydan okumayı iptal et ya da maçtan çekil (hükmen yenilgi)
    leave: (userId) =>
      exec(async () => {
        const m = byUser.get(userId);
        if (!m) return;
        if (m.status === 'waiting') return cancel(m, 'Meydan okuma iptal edildi.');
        const idx = m.players.findIndex((p) => p && p.userId === userId);
        await finish(m, 1 - idx, m.players[idx].name + ' maçtan çekildi.');
      }),

    shoot: (userId, shot) =>
      exec(async () => {
        const m = byUser.get(userId);
        if (!m || m.status !== 'playing') throw new PoolError('Aktif bir maçın yok.');
        const idx = m.players.findIndex((p) => p.userId === userId);
        if (idx !== m.turn) throw new PoolError('Sıra sende değil.');
        if (Date.now() < m.readyAt) throw new PoolError('Önceki vuruş henüz bitmedi.');
        if (!shot || !Number.isFinite(shot.angle) || !Number.isFinite(shot.power)) throw new PoolError('Geçersiz vuruş.');
        const power = Math.max(0.03, Math.min(1, shot.power));
        const cue = m.balls.find((b) => b.id === 0);
        if (m.ballInHand) {
          const c = shot.cue;
          if (!c || !B.validCuePlacement(m.balls, c.x, c.y, m.ballInHand)) throw new PoolError(m.ballInHand === 'head' ? 'Beyaz topu açılış çizgisinin gerisine koy.' : 'Beyaz topu buraya koyamazsın.');
          cue.x = c.x;
          cue.y = c.y;
          cue.potted = false;
        }
        const startCue = { x: cue.x, y: cue.y };
        const pre = { balls: m.balls.map((b) => ({ id: b.id, x: b.x, y: b.y, potted: b.potted })), groups: m.groups, turn: m.turn, breakShot: m.breakShot };
        const sim = B.simulate(m.balls, shot.angle, power);
        const verdict = B.judge(pre, sim);
        m.balls = sim.balls.map((b) => ({ id: b.id, x: b.x, y: b.y, potted: b.potted }));
        const cueNow = m.balls.find((b) => b.id === 0);
        if (cueNow.potted) {
          cueNow.potted = false;
          cueNow.x = B.HEAD_X;
          cueNow.y = B.H / 2;
        }
        if (verdict.respot8) {
          const eight = m.balls.find((b) => b.id === 8);
          eight.potted = false;
          let x = B.FOOT.x;
          const free = (px) => m.balls.every((b) => b.id === 8 || b.potted || Math.hypot(b.x - px, b.y - B.FOOT.y) >= 2 * B.R + 0.5);
          while (!free(x) && x < B.W - B.R) x += 25;
          eight.x = x;
          eight.y = B.FOOT.y;
        }
        const me = m.players[idx];
        me.timeouts = 0;
        m.groups = verdict.next.groups;
        m.breakShot = false;
        m.seq++;
        const animMs = Math.round((sim.frames / 60) * 1000) + timing.animPadMs;
        m.readyAt = Date.now() + animMs;
        const who = me.name;
        if (verdict.winner != null) {
          m.message = verdict.reason;
          m.lastShot = { seq: m.seq, by: idx, angle: shot.angle, power, cue: startCue, sim: { frames: sim.frames, track: sim.track, events: sim.events }, foul: verdict.foul, reason: verdict.reason, potted: sim.potted };
          const shotMsg = m.lastShot;
          send(m, 'shot', () => shotMsg);
          await finish(m, verdict.winner, verdict.reason);
          return { ok: true };
        }
        m.turn = verdict.next.turn;
        m.ballInHand = verdict.next.ballInHand;
        m.deadline = m.readyAt + timing.turnMs;
        m.message = verdict.foul
          ? 'Faul: ' + verdict.reason + ' ' + m.players[m.turn].name + ' beyaz topu istediği yere koyacak.'
          : m.turn === idx
            ? who + ' sırasını sürdürüyor.'
            : 'Sıra ' + m.players[m.turn].name + ' oyuncusunda.';
        m.lastShot = { seq: m.seq, by: idx, angle: shot.angle, power, cue: startCue, sim: { frames: sim.frames, track: sim.track, events: sim.events }, foul: verdict.foul, reason: verdict.reason, potted: sim.potted };
        const shotMsg = m.lastShot;
        send(m, 'shot', () => shotMsg);
        broadcast(m);
        return { ok: true };
      }),

    subscribe(userId, res) {
      const m = byUser.get(userId);
      if (!m) throw new PoolError('Bir maçta değilsin.');
      const client = { res, userId };
      m.clients.add(client);
      const p = m.players.find((x) => x && x.userId === userId);
      p.connected = true;
      res.on('close', () => {
        m.clients.delete(client);
        if (![...m.clients].some((c) => c.userId === userId)) {
          p.connected = false;
          p.lastSeen = Date.now();
          if (m.status !== 'finished') broadcast(m);
        }
      });
      try {
        res.write('event: state\ndata: ' + JSON.stringify(viewOf(m, userId)) + '\n\n');
        if (m.lastShot) res.write('event: shotlog\ndata: ' + JSON.stringify({ seq: m.lastShot.seq }) + '\n\n');
      } catch (e) {
        m.clients.delete(client);
      }
      broadcast(m);
    },

    view: (userId) => {
      const m = byUser.get(userId);
      return m ? viewOf(m, userId) : null;
    },

    // Süre ve bağlantı denetimi (saniyede bir)
    tick: () =>
      exec(async () => {
        const now = Date.now();
        for (const m of [...matches.values()]) {
          if (m.status === 'waiting') {
            const host = m.players[0];
            if (!host.connected && now - host.lastSeen > timing.waitingGraceMs) await cancel(m, 'Meydan okuyan ayrıldı.');
            else if (now - m.createdAt > timing.waitingMaxMs) await cancel(m, 'Meydan okuma süresi doldu.');
            continue;
          }
          if (m.status !== 'playing') continue;
          const gone = m.players.map((p) => !p.connected && now - p.lastSeen > timing.graceMs);
          if (gone[0] || gone[1]) {
            const loser = gone[m.turn] ? m.turn : gone[0] ? 0 : 1;
            await finish(m, 1 - loser, m.players[loser].name + ' bağlantısını kaybetti.');
            continue;
          }
          if (m.deadline && now > m.deadline) {
            const p = m.players[m.turn];
            p.timeouts++;
            if (p.timeouts >= 3) {
              await finish(m, 1 - m.turn, p.name + ' üst üste 3 kez süreyi kaçırdı.');
              continue;
            }
            const prev = m.turn;
            m.turn = 1 - m.turn;
            m.ballInHand = 'any';
            m.breakShot = false;
            m.readyAt = now;
            m.deadline = now + timing.turnMs;
            m.message = m.players[prev].name + ' süreyi kaçırdı (faul). ' + m.players[m.turn].name + ' beyaz topu istediği yere koyabilir.';
            m.seq++;
            broadcast(m);
          }
        }
      }),

    shutdown() {
      closed = true;
      clearInterval(timer);
      for (const m of matches.values()) m.clients.forEach((c) => { try { c.res.end(); } catch (e) {} });
    },
  };

  const timer = setInterval(() => { if (!closed) api.tick().catch((e) => console.error('Bilardo denetim hatası:', e)); }, timing.tickMs);
  if (timer.unref) timer.unref();
  return api;
}

module.exports = { createPoolManager, PoolError, DEFAULT_STAKES };
