/*
 * 3D görünümlü rulet çarkı (canvas, kütüphanesiz).
 * Çark yatık bir kamerayla (oblik izdüşüm) çizilir: ahşap kase, pirinç halka, dönen cepler,
 * merkez kule ve gerçek bir top. Oyun sonucu sunucudan gelir; burası yalnızca gösterir.
 *   const w = Wheel3D.create(canvas, { order, red })
 *   w.rest(rotDeg, inPocketIdx|null)   anında göster (top cepte ya da kenarda)
 *   w.spin({ from, to, idx, ms })      from/to: çark derecesi, idx: kazanan cebin sırası
 *   w.stop()                           animasyonu bırak
 */
(function () {
  'use strict';
  const TILT = (52 * Math.PI) / 180; // kameranın eğimi
  const SIN = Math.sin(TILT);
  const COS = Math.cos(TILT);
  const TAU = Math.PI * 2;
  const R_OUT = 205;
  const deg = (d) => (d * Math.PI) / 180;
  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  const easeOut = (t) => 1 - Math.pow(1 - t, 3.2);
  const smooth = (t) => t * t * (3 - 2 * t);
  const wrap180 = (d) => ((((d + 180) % 360) + 360) % 360) - 180;

  function create(canvas, cfg) {
    const ORDER = cfg.order;
    const RED = cfg.red;
    const N = ORDER.length;
    const ANG = 360 / N;
    const c = canvas.getContext('2d');
    let W = 0, H = 0, dpr = 1;
    const st = { rot: 0, ball: null, zoom: 0, raf: 0 };

    function resize() {
      const w = canvas.clientWidth || 340;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = w;
      H = Math.round(w * 0.88);
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      draw();
    }

    // Zemin düzlemini (x sağ, y kameraya doğru) yükseklik z'de ekrana oturtur
    function plane(z, s, cx, cy) {
      c.setTransform(dpr * s, 0, 0, dpr * s * SIN, dpr * cx, dpr * (cy - z * COS * s));
    }
    function screen(x, y, z, s, cx, cy) {
      return [cx + x * s, cy + (y * SIN - z * COS) * s];
    }
    function grad(r0, r1, stops) {
      const g = c.createRadialGradient(0, 0, r0, 0, 0, r1);
      stops.forEach((p) => g.addColorStop(p[0], p[1]));
      return g;
    }
    function disc(r, fill) { c.beginPath(); c.arc(0, 0, r, 0, TAU); c.fillStyle = fill; c.fill(); }
    function ring(r1, r2, fill) {
      c.beginPath(); c.arc(0, 0, r2, 0, TAU); c.arc(0, 0, r1, 0, TAU, true);
      c.fillStyle = fill; c.fill('evenodd');
    }

    function sideWall(r, zTop, zBot, s, cx, cy, stops) {
      const a = screen(-r, 0, zTop, s, cx, cy);
      const b = screen(r, 0, zTop, s, cx, cy);
      const g = c.createLinearGradient(a[0], 0, b[0], 0);
      stops.forEach((p) => g.addColorStop(p[0], p[1]));
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.beginPath();
      for (let i = 0; i <= 40; i++) {
        const t = (i / 40) * Math.PI;
        const p = screen(r * Math.cos(t), r * Math.sin(t), zTop, s, cx, cy);
        i ? c.lineTo(p[0], p[1]) : c.moveTo(p[0], p[1]);
      }
      for (let i = 40; i >= 0; i--) {
        const t = (i / 40) * Math.PI;
        const p = screen(r * Math.cos(t), r * Math.sin(t), zBot, s, cx, cy);
        c.lineTo(p[0], p[1]);
      }
      c.closePath(); c.fillStyle = g; c.fill();
    }

    function ballPos(b) {
      // b: { a (derece, saat yönü, 0 = ön), r, z }
      const a = deg(b.a);
      return { x: b.r * Math.sin(a), y: b.r * Math.cos(a), z: b.z };
    }

    function draw() {
      if (!W) return;
      const s = (W / (2 * (R_OUT + 14))) * (1 + 0.1 * st.zoom);
      const cx = W / 2;
      const cy = H * 0.5 + 8 * s;
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, W, H);

      // yer gölgesi
      plane(-16, s, cx, cy);
      disc(R_OUT + 12, grad(R_OUT - 20, R_OUT + 22, [[0, 'rgba(0,0,0,.55)'], [1, 'rgba(0,0,0,0)']]));

      // dış kase yan duvarı ve üst yüzey
      sideWall(R_OUT, 20, -14, s, cx, cy, [[0, '#1d1209'], [0.25, '#5a3920'], [0.5, '#7a5230'], [0.75, '#4a2f1a'], [1, '#170e07']]);
      plane(20, s, cx, cy);
      ring(158, R_OUT, grad(150, R_OUT, [[0, '#4a2c16'], [0.5, '#6b4526'], [1, '#2f1c0e']]));
      c.lineWidth = 2.2; c.strokeStyle = '#c9a24a';
      c.beginPath(); c.arc(0, 0, R_OUT - 1, 0, TAU); c.stroke();
      c.lineWidth = 1.2; c.strokeStyle = 'rgba(255,225,150,.55)';
      c.beginPath(); c.arc(0, 0, 160, 0, TAU); c.stroke();

      // top yolu (hafif eğimli, lake)
      plane(14, s, cx, cy);
      ring(126, 158, grad(126, 158, [[0, '#120a05'], [0.45, '#2a1810'], [1, '#4a2c16']]));
      // yoldaki ışık yansıması
      c.lineWidth = 3; c.strokeStyle = 'rgba(255,255,255,.07)';
      c.beginPath(); c.arc(0, 0, 150, deg(200), deg(330)); c.stroke();

      // pirinç iç halka
      plane(11, s, cx, cy);
      ring(121, 127, grad(121, 127, [[0, '#8a6a22'], [0.5, '#f0d27a'], [1, '#8a6a22']]));

      // dönen çark
      plane(8, s, cx, cy);
      c.save();
      c.rotate(-deg(st.rot));
      const rO = 121, rI = 80;
      for (let i = 0; i < N; i++) {
        const n = ORDER[i];
        // ön tarafa (a=0) göre cep: açı saat yönünde, 0 = ekranın altı (+y)
        const a0 = deg(-ANG / 2 + i * ANG);
        const a1 = deg(ANG / 2 + i * ANG);
        // ekrandaki +y'ye göre: x=r sin(a), y=r cos(a) → canvas açısı = 90° - a
        c.beginPath();
        c.arc(0, 0, rO, Math.PI / 2 - a1, Math.PI / 2 - a0);
        c.arc(0, 0, rI, Math.PI / 2 - a0, Math.PI / 2 - a1, true);
        c.closePath();
        c.fillStyle = n === 0 ? '#14783c' : RED.has(n) ? '#b3211a' : '#151515';
        c.fill();
        c.lineWidth = 0.9; c.strokeStyle = '#d8b04a'; c.stroke();
      }
      // cep derinliği gölgesi
      ring(rI, rO, grad(rI, rO, [[0, 'rgba(0,0,0,.35)'], [0.35, 'rgba(0,0,0,0)'], [0.85, 'rgba(0,0,0,0)'], [1, 'rgba(0,0,0,.28)']]));
      // sayılar
      c.fillStyle = '#f5f1e6';
      c.font = '600 9px Inter, system-ui, sans-serif';
      c.textAlign = 'center'; c.textBaseline = 'middle';
      for (let i = 0; i < N; i++) {
        const a = deg(i * ANG);
        c.save();
        c.rotate(Math.PI / 2 - a);
        c.translate(rI + 11, 0);
        c.rotate(Math.PI / 2);
        c.fillText(String(ORDER[i]), 0, 0);
        c.restore();
      }
      // iç ahşap halka
      ring(60, rI, grad(60, rI, [[0, '#2a190d'], [0.5, '#5b3a20'], [1, '#3a2312']]));
      c.lineWidth = 1.4; c.strokeStyle = '#c9a24a';
      c.beginPath(); c.arc(0, 0, rI, 0, TAU); c.stroke();
      // koni
      disc(60, grad(8, 60, [[0, '#e9d8b0'], [0.25, '#8a6a3a'], [0.7, '#3d2614'], [1, '#1f130a']]));
      for (let k = 0; k < 4; k++) { // koni üzerinde ışık parlaması
        c.save(); c.rotate(deg(k * 90 + 20));
        c.fillStyle = 'rgba(255,240,200,.07)';
        c.beginPath(); c.moveTo(0, 0); c.arc(0, 0, 58, 0, deg(24)); c.closePath(); c.fill();
        c.restore();
      }
      c.restore();

      // merkez kule (yükseltilmiş)
      sideWall(11, 36, 14, s, cx, cy, [[0, '#6b5217'], [0.45, '#f6e29a'], [1, '#6b5217']]);
      plane(36, s, cx, cy);
      disc(11, grad(0, 11, [[0, '#fff3c4'], [0.6, '#d8b04a'], [1, '#8a6a22']]));
      c.save(); c.rotate(-deg(st.rot));
      c.lineCap = 'round';
      c.strokeStyle = '#d8b04a'; c.lineWidth = 3.6;
      c.beginPath(); c.moveTo(-30, 0); c.lineTo(30, 0); c.moveTo(0, -30); c.lineTo(0, 30); c.stroke();
      c.strokeStyle = '#fff1b8'; c.lineWidth = 1.2;
      c.beginPath(); c.moveTo(-30, -.8); c.lineTo(30, -.8); c.moveTo(-.8, -30); c.lineTo(-.8, 30); c.stroke();
      [[-30, 0], [30, 0], [0, -30], [0, 30]].forEach((p) => {
        c.beginPath(); c.arc(p[0], p[1], 3.4, 0, TAU); c.fillStyle = '#f0d27a'; c.fill();
      });
      c.restore();

      // top
      if (st.ball) {
        const p = ballPos(st.ball);
        // gölge zeminde
        plane(st.ball.base, s, cx, cy);
        c.beginPath(); c.ellipse(p.x + 2, p.y + 1, 6, 5, 0, 0, TAU);
        c.fillStyle = 'rgba(0,0,0,.4)'; c.fill();
        c.setTransform(dpr, 0, 0, dpr, 0, 0);
        const q = screen(p.x, p.y, p.z + 5, s, cx, cy);
        const rad = 5.6 * s;
        const g = c.createRadialGradient(q[0] - rad * 0.35, q[1] - rad * 0.4, rad * 0.1, q[0], q[1], rad);
        g.addColorStop(0, '#ffffff'); g.addColorStop(0.55, '#e4e4e0'); g.addColorStop(1, '#8c8c88');
        c.beginPath(); c.arc(q[0], q[1], rad, 0, TAU); c.fillStyle = g; c.fill();
      }
    }

    function stop() {
      if (st.raf) cancelAnimationFrame(st.raf);
      st.raf = 0;
    }

    function rest(rotDeg, idx) {
      stop();
      st.rot = rotDeg;
      st.zoom = 0;
      if (idx === null || idx === undefined) {
        st.ball = { a: 0, r: 143, z: 14, base: 14 };
      } else {
        st.ball = { a: rotDeg + idx * ANG, r: 100, z: 8, base: 8 };
      }
      draw();
    }

    function spin(o) {
      stop();
      const t0 = performance.now();
      const ms = Math.max(2500, o.ms);
      const dropDur = Math.min(2200, ms * 0.32);
      const T1 = ms - dropDur; // topun dış yolda döndüğü süre
      const rotAt = (t) => o.from + (o.to - o.from) * easeOut(clamp01(t / ms));
      const pocketAbs = (t) => rotAt(t) + o.idx * ANG;
      // Top çarktan bağımsız, saat yönünün tersine döner ve yavaşlar (hız hiç 0'a inmez, düşmeden önce ~200°/s)
      const revs = 5 + Math.random() * 2.5;
      const sweep = revs * 360;
      const wEnd = 200; // °/s
      const k = (sweep - (wEnd * T1) / 1000) / (T1 * T1);
      const lead = 30 + Math.random() * 150;
      const aEnd = pocketAbs(T1) + lead; // düşme anında cebe göre rastgele konum
      const freeA = (t) => {
        const rem = T1 - t;
        return aEnd + (wEnd * rem) / 1000 + k * rem * rem;
      };
      const rel0 = lead + 360; // cebe göre başlangıç farkı: top (saat yönü tersine) bir tur daha dönüp cebe oturur
      function frame(now) {
        const t = Math.min(ms, now - t0);
        st.rot = rotAt(t);
        st.zoom = smooth(clamp01(t / 900)) * (1 - smooth(clamp01((t - (ms - 1400)) / 1000)));
        if (t < T1) {
          const near = clamp01((t - (T1 - 1500)) / 1500);
          st.ball = { a: freeA(t), r: 143 - 4 * near, z: 14, base: 14 };
        } else {
          const kk = clamp01((t - T1) / dropDur);
          const fall = smooth(clamp01((kk - 0.1) / 0.55));
          const hop = kk > 0.5 ? Math.abs(Math.sin((kk - 0.5) * Math.PI * 5)) * (1 - kk) * 13 : 0;
          const wob = kk > 0.5 ? Math.sin(kk * 30) * (1 - kk) * 3 : 0;
          const rel = rel0 * Math.pow(1 - kk, 1.8);
          st.ball = {
            a: pocketAbs(t) + rel,
            r: 139 + (100 - 139) * fall + wob,
            z: 14 + (8 - 14) * fall + hop,
            base: 14 + (8 - 14) * fall,
          };
        }
        draw();
        if (t < ms) st.raf = requestAnimationFrame(frame);
        else st.raf = 0;
      }
      st.raf = requestAnimationFrame(frame);
    }

    window.addEventListener('resize', resize);
    resize();
    return { rest, spin, stop, resize, redraw: draw };
  }

  window.Wheel3D = { create };
})();
