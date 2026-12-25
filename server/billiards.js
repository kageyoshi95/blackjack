'use strict';
/*
 * 8 top bilardo: fizik ve kurallar (saf fonksiyonlar, sunucu otoriter).
 * Masa 1000 x 500 birim, top yarıçapı 12. Vuruşu sunucu baştan sona simüle eder ve
 * 60 kare/sn'lik bir kayıt üretir; istemci yalnızca bu kaydı oynatır, hile yapamaz.
 * Top numaraları: 0 = beyaz, 1-7 düz, 8 siyah, 9-15 çizgili.
 */

const W = 1000;
const H = 500;
const R = 12;
const POCKETS = [
  { x: 0, y: 0, r: 30 },
  { x: W, y: 0, r: 30 },
  { x: 0, y: H, r: 30 },
  { x: W, y: H, r: 30 },
  { x: W / 2, y: -4, r: 25 },
  { x: W / 2, y: H + 4, r: 25 },
];
const DT = 1 / 480;
const FRAME_EVERY = 8; // 60 kare/sn
const MAX_STEPS = 480 * 25; // en fazla 25 sn
const MAX_SPEED = 2800;
const DECEL = 330; // sabit sürtünme (birim/sn²)
const DAMP = 0.35; // hıza orantılı sönüm (1/sn)
const STOP_SPEED = 6;
const E_BALL = 0.95;
const E_WALL = 0.78;
const HEAD_X = 250; // açılış çizgisi
const FOOT = { x: 700, y: 250 };

const groupOf = (id) => (id === 0 ? 'cue' : id === 8 ? 'eight' : id < 8 ? 'solid' : 'stripe');

// rng(n): 0..n-1 arası tam sayı
function newRack(rng) {
  const rows = [];
  const dx = R * 2 * Math.cos(Math.PI / 6) + 0.5;
  const dy = R * 2 + 0.2;
  for (let i = 0; i < 5; i++) for (let j = 0; j <= i; j++) rows.push({ x: FOOT.x + i * dx, y: FOOT.y + (j - i / 2) * dy, i, j });
  // 8 ortada (3. sıra, 2. top); arka sıranın iki köşesi biri düz biri çizgili
  const pool = [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15];
  const shuffle = (a) => {
    for (let k = a.length - 1; k > 0; k--) {
      const t = rng(k + 1);
      [a[k], a[t]] = [a[t], a[k]];
    }
    return a;
  };
  shuffle(pool);
  const solids = pool.filter((n) => n < 8);
  const stripes = pool.filter((n) => n > 8);
  const cornerA = rng(2) ? solids.pop() : stripes.pop();
  const cornerB = groupOf(cornerA) === 'solid' ? stripes.pop() : solids.pop();
  const rest = shuffle(solids.concat(stripes));
  const balls = [{ id: 0, x: HEAD_X, y: H / 2, vx: 0, vy: 0, potted: false }];
  let ri = 0;
  for (const p of rows) {
    let id;
    if (p.i === 2 && p.j === 1) id = 8;
    else if (p.i === 4 && p.j === 0) id = cornerA;
    else if (p.i === 4 && p.j === 4) id = cornerB;
    else id = rest[ri++];
    balls.push({ id, x: p.x, y: p.y, vx: 0, vy: 0, potted: false });
  }
  return balls;
}

const cloneBalls = (balls) => balls.map((b) => ({ id: b.id, x: b.x, y: b.y, vx: 0, vy: 0, potted: b.potted }));

// Vuruşu simüle et. balls: [{id,x,y,potted}], angle (radyan), power (0..1)
function simulate(ballsIn, angle, power) {
  const balls = cloneBalls(ballsIn);
  const byId = new Map(balls.map((b) => [b.id, b]));
  const cue = byId.get(0);
  const sp = Math.max(0.03, Math.min(1, power)) * MAX_SPEED;
  cue.vx = Math.cos(angle) * sp;
  cue.vy = Math.sin(angle) * sp;

  const active = () => balls.filter((b) => !b.potted);
  const track = new Map(balls.map((b) => [b.id, [[b.x, b.y]]]));
  const potAt = new Map();
  const potted = [];
  const events = [];
  let firstHit = null;
  let contact = false;
  let railAfterContact = false;
  let frame = 0;
  let step = 0;

  const ev = (type, strength) => {
    if (events.length >= 160) return;
    const last = events[events.length - 1];
    if (last && last[0] === frame && last[1] === type && type !== 2) return;
    events.push([frame, type, Math.max(1, Math.min(100, Math.round(strength * 100)))]);
  };

  while (step < MAX_STEPS) {
    step++;
    const act = active();
    let moving = false;
    for (const b of act) {
      b.x += b.vx * DT;
      b.y += b.vy * DT;
      const s = Math.hypot(b.vx, b.vy);
      if (s > 0) {
        const ns = s - (DECEL + DAMP * s) * DT;
        if (ns < STOP_SPEED) {
          b.vx = 0;
          b.vy = 0;
        } else {
          b.vx *= ns / s;
          b.vy *= ns / s;
          moving = true;
        }
      }
    }
    // top-top çarpışması
    for (let i = 0; i < act.length; i++) {
      for (let j = i + 1; j < act.length; j++) {
        const a = act[i];
        const b = act[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d2 = dx * dx + dy * dy;
        if (d2 >= 4 * R * R || d2 === 0) continue;
        const d = Math.sqrt(d2);
        const nx = dx / d;
        const ny = dy / d;
        const push = (2 * R - d) / 2;
        a.x -= nx * push;
        a.y -= ny * push;
        b.x += nx * push;
        b.y += ny * push;
        const vn = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
        if (vn < 0) {
          const j2 = (-(1 + E_BALL) * vn) / 2;
          a.vx -= j2 * nx;
          a.vy -= j2 * ny;
          b.vx += j2 * nx;
          b.vy += j2 * ny;
          ev(0, Math.abs(vn) / 1500);
          if (!contact && (a.id === 0 || b.id === 0)) {
            contact = true;
            firstHit = a.id === 0 ? b.id : a.id;
          }
        }
      }
    }
    // cep ve bant
    for (const b of act) {
      let inPocket = false;
      for (const p of POCKETS) {
        if (Math.hypot(b.x - p.x, b.y - p.y) < p.r) {
          inPocket = true;
          break;
        }
      }
      if (inPocket) {
        b.potted = true;
        b.vx = 0;
        b.vy = 0;
        potted.push(b.id);
        potAt.set(b.id, frame + 1);
        ev(2, 0.5);
        continue;
      }
      let rail = false;
      const sp0 = Math.hypot(b.vx, b.vy);
      if (b.x < R) { b.x = R; b.vx = Math.abs(b.vx) * E_WALL; rail = true; }
      else if (b.x > W - R) { b.x = W - R; b.vx = -Math.abs(b.vx) * E_WALL; rail = true; }
      if (b.y < R) { b.y = R; b.vy = Math.abs(b.vy) * E_WALL; rail = true; }
      else if (b.y > H - R) { b.y = H - R; b.vy = -Math.abs(b.vy) * E_WALL; rail = true; }
      if (rail && sp0 > 20) {
        ev(1, sp0 / 1800);
        if (contact) railAfterContact = true;
      }
    }
    if (step % FRAME_EVERY === 0) {
      frame++;
      for (const b of balls) track.get(b.id).push(b.potted ? null : [b.x, b.y]);
    }
    if (!moving) break;
  }
  // son kare
  frame++;
  for (const b of balls) track.get(b.id).push(b.potted ? null : [b.x, b.y]);

  // kaydı sıkıştır: sadece hareket eden toplar, 0.1 hassasiyetle (tam sayı, onda biri birim)
  const out = {};
  const q = (v) => Math.round(v * 10);
  for (const b of balls) {
    const t = track.get(b.id);
    const first = t[0];
    let s = -1;
    for (let k = 1; k < t.length; k++) {
      const cur = t[k];
      if (!cur || cur[0] !== first[0] || cur[1] !== first[1]) { s = k - 1; break; }
    }
    if (s < 0) continue;
    const p = [];
    let e = t.length - 1;
    let potFrame = potAt.has(b.id) ? potAt.get(b.id) : null;
    if (potFrame != null) e = Math.min(e, potFrame - 1);
    while (e > s && t[e] && t[e - 1] && t[e][0] === t[e - 1][0] && t[e][1] === t[e - 1][1]) e--;
    for (let k = s; k <= e; k++) {
      const c = t[k] || t[k - 1];
      p.push(q(c[0]), q(c[1]));
    }
    out[b.id] = { s, p };
    if (potFrame != null) out[b.id].pot = potFrame;
  }
  return {
    frames: frame + 1,
    track: out,
    events,
    firstHit,
    potted,
    railAfterContact,
    balls: balls.map((b) => ({ id: b.id, x: Math.round(b.x * 10) / 10, y: Math.round(b.y * 10) / 10, potted: b.potted })),
  };
}

// Kural motoru. st: { balls, groups:[g0,g1], turn, breakShot }, res: simulate sonucu.
// Döner: { foul, reason, winner (0/1|null), next:{turn, ballInHand, groups}, respot8 }
function judge(st, res) {
  const me = st.turn;
  const opp = 1 - me;
  const groups = st.groups.slice();
  const myGroup = groups[me];
  const remaining = (g) => st.balls.filter((b) => !b.potted && b.id !== 0 && groupOf(b.id) === g).length;
  const pottedObj = res.potted.filter((id) => id !== 0);
  const scratch = res.potted.includes(0);
  let foul = false;
  let reason = '';
  const setFoul = (r) => { if (!foul) reason = r; foul = true; };

  if (scratch) setFoul('Beyaz top cebe girdi.');
  if (res.firstHit == null) setFoul('Hiçbir topa değmedi.');
  else if (myGroup) {
    const need = remaining(myGroup) === 0 ? 'eight' : myGroup;
    if (groupOf(res.firstHit) !== need) setFoul(need === 'eight' ? 'Önce 8 numaralı topa vurmalıydın.' : 'Önce kendi grubundaki topa vurmalıydın.');
  } else if (res.firstHit === 8) setFoul('Açık masada ilk vuruş 8 numaraya olamaz.');
  if (!foul && pottedObj.length === 0 && !res.railAfterContact) setFoul('Vuruştan sonra hiçbir top banda değmedi.');

  let respot8 = false;
  if (pottedObj.includes(8)) {
    if (st.breakShot && !scratch) {
      respot8 = true; // açılışta 8 girerse yerine konur, oyun devam
    } else if (st.breakShot) {
      respot8 = true;
    } else {
      const cleared = !!myGroup && remaining(myGroup) === 0;
      const winner = cleared && !foul ? me : opp;
      return {
        foul, winner, respot8: false, groups,
        reason: winner === me ? 'Siyah topu cebe soktu.' : (foul ? reason + ' 8 numara girdi: kaybettin.' : '8 numara erken girdi: kaybettin.'),
        next: { turn: me, ballInHand: null, groups },
      };
    }
  }
  const objPots = pottedObj.filter((id) => id !== 8);
  if (!myGroup && !foul && objPots.length) {
    const g = groupOf(objPots[0]);
    groups[me] = g;
    groups[opp] = g === 'solid' ? 'stripe' : 'solid';
  }
  let turn = me;
  let ballInHand = null;
  if (foul) {
    turn = opp;
    ballInHand = 'any';
  } else if (!objPots.some((id) => groupOf(id) === groups[me])) {
    turn = opp;
  }
  return { foul, reason, winner: null, respot8, groups, next: { turn, ballInHand, groups } };
}

// Beyaz topu serbest koyma kontrolü
function validCuePlacement(balls, x, y, mode) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (x < R || x > W - R || y < R || y > H - R) return false;
  if (mode === 'head' && x > HEAD_X) return false;
  for (const b of balls) {
    if (b.id === 0 || b.potted) continue;
    if (Math.hypot(b.x - x, b.y - y) < 2 * R + 0.5) return false;
  }
  return true;
}

module.exports = { W, H, R, POCKETS, HEAD_X, FOOT, MAX_SPEED, groupOf, newRack, simulate, judge, validCuePlacement };
