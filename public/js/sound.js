/*
 * Ses efektleri. Dosya kullanılmaz: sesler tarayıcının Web Audio özelliğiyle anlık üretilir.
 * Tarayıcılar sesi ancak kullanıcı sayfaya ilk dokunduktan sonra çalmaya izin verir.
 */
(function () {
  'use strict';

  let ctx = null;
  let muted = false;
  try {
    muted = localStorage.getItem('bj-muted') === '1';
  } catch (e) {
    /* depolama kapalı olabilir */
  }

  function audio() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try {
        ctx = new AC();
      } catch (e) {
        return null;
      }
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }

  // Basit bir nota: frekans, başlangıç (sn), süre (sn), dalga, ses seviyesi
  function tone(c, freq, at, dur, type, vol, slideTo) {
    const o = c.createOscillator();
    const g = c.createGain();
    o.type = type || 'sine';
    o.frequency.setValueAtTime(freq, at);
    if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, at + dur);
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(vol, at + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    o.connect(g).connect(c.destination);
    o.start(at);
    o.stop(at + dur + 0.02);
  }

  // Kısa "fışş" sesi (kart sürtmesi)
  function noise(c, at, dur, vol, freq) {
    const len = Math.max(1, Math.floor(c.sampleRate * dur));
    const buf = c.createBuffer(1, len, c.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const src = c.createBufferSource();
    src.buffer = buf;
    const f = c.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = freq;
    const g = c.createGain();
    g.gain.value = vol;
    src.connect(f).connect(g).connect(c.destination);
    src.start(at);
  }

  const SOUNDS = {
    card: (c, t) => {
      noise(c, t, 0.07, 0.5, 2600);
      tone(c, 160, t, 0.05, 'sine', 0.12);
    },
    flip: (c, t) => noise(c, t, 0.09, 0.45, 3200),
    chip: (c, t) => {
      tone(c, 1900, t, 0.05, 'triangle', 0.18);
      tone(c, 2500, t + 0.045, 0.06, 'triangle', 0.14);
    },
    win: (c, t) => {
      [523, 659, 784].forEach((f, i) => tone(c, f, t + i * 0.11, 0.25, 'triangle', 0.22));
    },
    blackjack: (c, t) => {
      [523, 659, 784, 1047].forEach((f, i) => tone(c, f, t + i * 0.1, 0.3, 'triangle', 0.24));
      tone(c, 2093, t + 0.42, 0.35, 'sine', 0.1);
    },
    lose: (c, t) => tone(c, 330, t, 0.45, 'sawtooth', 0.1, 150),
    push: (c, t) => {
      tone(c, 440, t, 0.15, 'sine', 0.18);
      tone(c, 440, t + 0.18, 0.15, 'sine', 0.18);
    },
    turn: (c, t) => {
      tone(c, 880, t, 0.14, 'sine', 0.2);
      tone(c, 1175, t + 0.12, 0.2, 'sine', 0.2);
    },
    chat: (c, t) => tone(c, 720, t, 0.09, 'sine', 0.12),
  };

  window.BJSound = {
    // delayMs: sesi bu kadar ms sonra çal (kart animasyonuyla eşleşsin diye)
    play(name, delayMs) {
      if (muted || !SOUNDS[name]) return;
      const c = audio();
      if (!c || c.state !== 'running') return;
      try {
        SOUNDS[name](c, c.currentTime + (delayMs || 0) / 1000);
      } catch (e) {
        /* ses hatası oyunu bozmasın */
      }
    },
    isMuted: () => muted,
    setMuted(v) {
      muted = !!v;
      try {
        localStorage.setItem('bj-muted', muted ? '1' : '0');
      } catch (e) {
        /* önemli değil */
      }
    },
    // İlk dokunuşta ses motorunu uyandır
    unlock: audio,
  };

  const unlock = () => {
    audio();
    window.removeEventListener('pointerdown', unlock);
    window.removeEventListener('keydown', unlock);
  };
  window.addEventListener('pointerdown', unlock);
  window.addEventListener('keydown', unlock);
})();
