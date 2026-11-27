// box breather — sound, built on the browser's Web Audio API (no libraries).
// Silent until a session starts. A session plays a Radigue-style drone that slowly fades in:
//   • an FM pair: carrier on A2, modulator a perfect fifth above it but starting 312 cents
//     sharp, gliding in a smooth arc into a pure fifth by the session's end
//   • a ring-mod pair on the same tuning (carrier × modulator), mixed 50/50 with the FM pair
//   • circular FM between the pairs: the FM pair's output modulates the ring pair's modulator,
//     and the ring pair's output modulates the FM pair's carrier
//   • a 60 bpm heartbeat: once a second a low-pass filter very gently dips the drone
//   • a low-pass over the whole mix to shave off the highs
//   • mid-side width that breathes with the box: widens on the in-breath, holds wide,
//     collapses to mono on the out-breath, holds mono

const SOUND = {
  A: 110,                // A2, Hz — the carriers
  FIFTH: 3 / 2,          // modulators' final ratio to the carrier: a pure (just) perfect fifth
  DETUNE_CENTS: 312,     // modulators start this far sharp of the fifth
  FM_INDEX: 0.5,         // shallow FM: peak frequency deviation = index × carrier Hz
  MOD_MIX: 0.35,         // how much of the FM modulator is heard directly alongside the FM
  RING_MIX: 1.55,        // ring pair level: as loud as the FM pair (50/50), so left and right
                         // are even at full width (measured across the whole session)
  CROSS_FM: 0.75,        // circular FM depth each way: peak deviation = this × carrier Hz
  TONE_LP: 700,          // Hz, low-pass over the whole mix (12 dB/oct) to shave off the highs
  DRONE_LEVEL: 0.24,
  DRONE_FADE_IN: 24,     // s — one full breath cycle
  DRONE_FADE_OUT: 5,     // s

  // heartbeat duck: two cascaded low-passes (24 dB/oct)
  DUCK_OPEN: 2000,       // Hz, cutoff between beats (well above the drone's partials)
  DUCK_CLOSED: 415,      // Hz, cutoff at the bottom of each beat: ~0.5 dB dip, barely there
  DUCK_ATTACK: 0.04,     // s to close
  DUCK_RELEASE: 0.22,    // s to open again

  // breathing stereo: side level relative to mid at full width (1 would put the FM pair
  // hard left and the ring pair hard right)
  MAX_WIDTH: 0.95,
};

// ------------------------------------------------------------------ builders
// Takes any BaseAudioContext so it can be rendered offline for checks.

// duration: seconds until the modulators reach the pure fifth (the session length)
// breath: seconds per breath phase (in, hold, out, hold), so width follows the box
function buildDrone(ctx, dest, at, duration, breath = 6) {
  const { A } = SOUND;
  const fifth = A * SOUND.FIFTH;

  // modulator pitch: smooth arc from the fifth +312 cents down to the pure fifth
  // over the whole session (cosine ease: drifts gently at first, settles softly)
  const steps = Math.max(2, Math.ceil(duration * 2));
  const curve = new Float32Array(steps);
  for (let s = 0; s < steps; s++) {
    const u = s / (steps - 1);
    const cents = SOUND.DETUNE_CENTS * (1 + Math.cos(Math.PI * u)) / 2;
    curve[s] = fifth * Math.pow(2, cents / 1200);
  }
  const gliding = () => {
    const o = ctx.createOscillator();
    o.type = 'sine';
    o.frequency.value = curve[0];
    o.frequency.setValueCurveAtTime(curve, at, duration);
    return o;
  };
  const gain = (v) => {
    const g = ctx.createGain();
    g.gain.value = v;
    return g;
  };

  // --- FM pair: modulator output (scaled to Hz of deviation) adds to carrier frequency
  const carrier = ctx.createOscillator();
  carrier.type = 'sine';
  carrier.frequency.value = A;
  const mod = gliding();
  mod.connect(gain(SOUND.FM_INDEX * A)).connect(carrier.frequency);

  const fmOut = gain(1);
  carrier.connect(fmOut);
  mod.connect(gain(SOUND.MOD_MIX)).connect(fmOut);

  // --- ring pair: the modulator drives a gain of 0, so the output is carrier × modulator —
  // only the sum and difference tones (110 ± modulator Hz) are heard
  const ringCarrier = ctx.createOscillator();
  // a cosine (sine shifted 90°): otherwise the ring's sum/difference tones start exactly
  // out of phase with the FM pair's sidebands at the same pitches, and partly cancel them
  ringCarrier.setPeriodicWave(
    ctx.createPeriodicWave(new Float32Array([0, 1]), new Float32Array([0, 0]), { disableNormalization: true })
  );
  ringCarrier.frequency.value = A;
  const ringMod = gliding();
  const ring = gain(0);
  ringMod.connect(ring.gain);
  const ringOut = gain(SOUND.RING_MIX);
  ringCarrier.connect(ring).connect(ringOut);

  // --- circular FM: FM pair → ring modulator's pitch, ring pair → FM carrier's pitch.
  // Web Audio only allows a feedback loop through a delay; one render block (~3 ms) is inaudible.
  const loopDelay = () => {
    const d = ctx.createDelay(0.1);
    d.delayTime.value = 128 / ctx.sampleRate;
    return d;
  };
  fmOut.connect(loopDelay()).connect(gain(SOUND.CROSS_FM * A)).connect(ringMod.frequency);
  ringOut.connect(loopDelay()).connect(gain((SOUND.CROSS_FM * A) / SOUND.RING_MIX)).connect(carrier.frequency);

  // --- filters, one chain per pair so they stay separate for the mid-side stage:
  // heartbeat (two low-passes eased down once a second, then back open) and tone
  const filterChain = (input) => {
    let node = input;
    for (let n = 0; n < 2; n++) {
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.Q.value = -3.01; // dB: Butterworth, no resonant bump at the cutoff
      lp.frequency.setValueAtTime(SOUND.DUCK_OPEN, at);
      for (let k = 1; k < duration; k++) {
        const t = at + k;
        lp.frequency.setValueAtTime(SOUND.DUCK_OPEN, t);
        lp.frequency.exponentialRampToValueAtTime(SOUND.DUCK_CLOSED, t + SOUND.DUCK_ATTACK);
        lp.frequency.exponentialRampToValueAtTime(SOUND.DUCK_OPEN, t + SOUND.DUCK_ATTACK + SOUND.DUCK_RELEASE);
      }
      node = node.connect(lp);
    }
    const tone = ctx.createBiquadFilter();
    tone.type = 'lowpass';
    tone.Q.value = -3.01;
    tone.frequency.value = SOUND.TONE_LP;
    return node.connect(tone);
  };
  const fmF = filterChain(fmOut);
  const ringF = filterChain(ringOut);

  // --- mid-side: mid = FM + ring, side = FM − ring.  L = mid + side, R = mid − side.
  // Mid and side gains follow cos θ / sin θ, so loudness stays steady as the field opens.
  const midG = gain(1);
  const sideG = gain(0);
  fmF.connect(midG);
  ringF.connect(midG);
  fmF.connect(sideG);
  ringF.connect(gain(-1)).connect(sideG);

  const merger = ctx.createChannelMerger(2);
  midG.connect(merger, 0, 0);
  midG.connect(merger, 0, 1);
  sideG.connect(merger, 0, 0);
  sideG.connect(gain(-1)).connect(merger, 0, 1);

  // width follows the box: in-breath widens, hold, out-breath collapses, hold
  const thetaMax = Math.atan(SOUND.MAX_WIDTH);
  const ease = (u) => (1 - Math.cos(Math.PI * u)) / 2; // same ease as the border
  const ramp = (from, to, fn) => {
    const c = new Float32Array(48);
    for (let s = 0; s < c.length; s++) c[s] = fn(from + (to - from) * ease(s / (c.length - 1)));
    return c;
  };
  // (plain .value, not setValueAtTime: an event at the same instant a curve starts can throw)
  midG.gain.value = 1;
  sideG.gain.value = 0;
  for (let t0 = 0; t0 < duration; t0 += breath * 4) {
    const open = at + t0, close = at + t0 + breath * 2;
    if (t0 + breath <= duration) {
      midG.gain.setValueCurveAtTime(ramp(0, thetaMax, Math.cos), open, breath);
      sideG.gain.setValueCurveAtTime(ramp(0, thetaMax, Math.sin), open, breath);
    }
    if (t0 + breath * 3 <= duration) {
      midG.gain.setValueCurveAtTime(ramp(thetaMax, 0, Math.cos), close, breath);
      sideG.gain.setValueCurveAtTime(ramp(thetaMax, 0, Math.sin), close, breath);
    }
  }

  // slow fade-in, shaped (u²) so it creeps up out of silence instead of jumping in
  const level = ctx.createGain();
  const fade = new Float32Array(64);
  for (let s = 0; s < fade.length; s++) {
    const u = s / (fade.length - 1);
    fade[s] = SOUND.DRONE_LEVEL * u * u;
  }
  level.gain.value = 0;
  level.gain.setValueCurveAtTime(fade, at, SOUND.DRONE_FADE_IN);

  merger.connect(level).connect(dest);
  const oscs = [carrier, mod, ringCarrier, ringMod];
  for (const o of oscs) o.start(at);

  return { oscs, level };
}

// ------------------------------------------------------------------ live engine

const Sound = (() => {
  let ctx = null;
  let master = null;
  let drone = null;

  function ensure() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = 0.9;
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -6;
      limiter.knee.value = 6;
      limiter.ratio.value = 8;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.25;
      master.connect(limiter).connect(ctx.destination);
    }
    return ctx;
  }

  // browsers only allow audio to start from a user gesture; call from tap handlers
  function unlock() {
    if (ctx && ctx.state === 'suspended') ctx.resume();
  }

  // durationSec: session length (modulators reach the pure fifth at the end)
  // breathSec: one breath phase, so the stereo width moves with the box
  function start(durationSec, breathSec) {
    if (!ensure()) return;
    unlock();
    stop(0.05);
    drone = buildDrone(ctx, master, ctx.currentTime + 0.05, durationSec, breathSec);
  }

  function stop(fadeSec = SOUND.DRONE_FADE_OUT) {
    if (!ctx || !drone) return;
    const now = ctx.currentTime;
    const { oscs, level } = drone;
    const from = level.gain.value;
    level.gain.cancelScheduledValues(now);
    level.gain.setValueAtTime(from, now);
    level.gain.linearRampToValueAtTime(0, now + fadeSec);
    for (const o of oscs) o.stop(now + fadeSec + 0.1);
    drone = null;
  }

  return { start, stop, unlock };
})();
