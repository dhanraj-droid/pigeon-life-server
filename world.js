/* Pigeon Life server - authoritative shared world state (clock + weather).
 * The server owns the time of day and the weather. Clients receive snapshots
 * and only render them. Admin commands change this state; the state is saved
 * to the persistent store and restored when the server restarts. */

import {
  DAY_SECONDS,
  WEATHER_TYPES,
  clamp,
  isFiniteNumber
} from './rules.js';

const TRANSITION_MS = 4500;      /* js/weather.js: transition takes 4.5 s */
const WEATHER_LABELS = {
  clear: 'Clear',
  cloudy: 'Cloudy',
  windy: 'Windy',
  rain: 'Rain',
  thunderstorm: 'Thunderstorm'
};

export class WorldState {
  constructor(store, options = {}) {
    this.store = store;
    this.random = options.random || Math.random;
    this.now = options.now || (() => Date.now());

    this.time = 9;               /* hours, 0 - 24 */
    this.auto = true;
    this.paused = false;
    this.speed = 1;

    this.weather = {
      current: 'clear',
      from: 'clear',
      to: 'clear',
      startedAt: 0,
      auto: true,
      intensity: 1,
      timerMs: 0,
      windAngle: 0.7,
      thunderSeq: 0,
      nextThunderAt: 0
    };

    this.dirty = false;
    this.lastSaveAt = 0;
    this.lastTickAt = this.now();
    this.lastSnapshot = null;
  }

  /* ------------------------------------------------------------ startup -- */

  async load() {
    const saved = this.store ? await this.store.load() : null;
    if (!saved || typeof saved !== 'object') {
      this.weather.timerMs = this.randomTimer();
      return false;
    }

    const now = this.now();
    const elapsedMs = isFiniteNumber(saved.savedAt) ? clamp(now - saved.savedAt, 0, 24 * 3600 * 1000) : 0;

    if (isFiniteNumber(saved.time)) this.time = ((saved.time % 24) + 24) % 24;
    this.auto = saved.auto !== false;
    this.paused = saved.paused === true;
    if (isFiniteNumber(saved.speed)) this.speed = clamp(saved.speed, 0.1, 20);

    const w = saved.weather || {};
    const current = WEATHER_TYPES.indexOf(w.current) >= 0 ? w.current : 'clear';
    this.weather.current = current;
    this.weather.from = current;
    this.weather.to = current;
    this.weather.startedAt = 0;
    this.weather.auto = w.auto !== false;
    if (isFiniteNumber(w.intensity)) this.weather.intensity = clamp(w.intensity, 0, 1);
    this.weather.timerMs = isFiniteNumber(w.timerMs) ? clamp(w.timerMs, 0, 600000) : this.randomTimer();
    this.weather.thunderSeq = isFiniteNumber(w.thunderSeq) ? w.thunderSeq : 0;

    /* time keeps moving while the server was down, exactly as it would have */
    if (this.auto && !this.paused && elapsedMs > 0) {
      this.time = this.advanceTime(this.time, elapsedMs / 1000);
    }
    if (this.weather.auto && elapsedMs > 0) {
      this.weather.timerMs = Math.max(0, this.weather.timerMs - elapsedMs);
    }

    this.lastTickAt = now;
    return true;
  }

  randomTimer() {
    return 70000 + this.random() * 100000;   /* js/weather.js: rand(70, 170) seconds */
  }

  advanceTime(time, seconds) {
    let next = (time + (seconds / DAY_SECONDS) * 24 * this.speed) % 24;
    if (next < 0) next += 24;
    return next;
  }

  /* --------------------------------------------------------------- tick -- */

  tick() {
    const now = this.now();
    const dtMs = clamp(now - this.lastTickAt, 0, 5000);
    this.lastTickAt = now;
    const dtSec = dtMs / 1000;
    const w = this.weather;

    if (this.auto && !this.paused && dtMs > 0) {
      this.time = this.advanceTime(this.time, dtSec);
    }

    /* finish a weather transition */
    if (w.to !== w.from || w.current !== w.to) {
      if (w.startedAt > 0 && now - w.startedAt >= TRANSITION_MS) {
        w.current = w.to;
        w.from = w.to;
        w.startedAt = 0;
      }
    }

    /* automatic weather changes */
    if (w.auto) {
      w.timerMs -= dtMs;
      if (w.timerMs <= 0) {
        const choices = WEATHER_TYPES.filter((type) => type !== w.to);
        const next = choices[Math.floor(this.random() * choices.length) % choices.length];
        this.startTransition(next, now);
        w.timerMs = this.randomTimer();
        this.markDirty();
      }
    }

    /* thunder and lightning during a storm (the server decides when) */
    const stormy = w.to === 'thunderstorm' && this.transition(now) > 0.5;
    if (stormy) {
      if (!w.nextThunderAt) w.nextThunderAt = now + 2500 + this.random() * 5000;
      if (now >= w.nextThunderAt) {
        w.thunderSeq += 1;
        w.nextThunderAt = now + 4000 + this.random() * 8000;
      }
    } else {
      w.nextThunderAt = 0;
    }

    /* wind direction drifts slowly and is shared by everyone */
    w.windAngle = 0.7 + 0.45 * Math.sin(now / 45000);

    if (this.dirty && now - this.lastSaveAt > 1000) this.save();
  }

  startTransition(type, now) {
    const w = this.weather;
    if (WEATHER_TYPES.indexOf(type) < 0) return;
    if (type === w.to) { w.auto = false; return; }
    w.from = w.current;
    w.to = type;
    w.startedAt = now || this.now();
  }

  transition(now) {
    const w = this.weather;
    if (w.from === w.to) return 1;
    const at = now || this.now();
    return clamp((at - w.startedAt) / TRANSITION_MS, 0, 1);
  }

  /* ---------------------------------------------------------- snapshots -- */

  snapshot() {
    const w = this.weather;
    return {
      time: this.time,
      auto: this.auto,
      paused: this.paused,
      speed: this.speed,
      weather: {
        current: w.current,
        from: w.from,
        to: w.to,
        transition: this.transition(),
        auto: w.auto,
        intensity: w.intensity,
        windAngle: w.windAngle,
        thunderSeq: w.thunderSeq
      }
    };
  }

  /* ------------------------------------------------------------ changes -- */

  setTime(hours) {
    if (!isFiniteNumber(hours)) return;
    this.time = ((hours % 24) + 24) % 24;
    this.markDirty();
  }

  setWeather(type) {
    if (WEATHER_TYPES.indexOf(type) < 0) return false;
    const w = this.weather;
    w.auto = false;
    if (type === w.to && w.from === w.to) return true;
    this.startTransition(type, this.now());
    this.markDirty();
    return true;
  }

  setWeatherAuto(on) {
    const w = this.weather;
    w.auto = !!on;
    if (w.auto) w.timerMs = this.randomTimer();
    this.markDirty();
  }

  setIntensity(value) {
    if (!isFiniteNumber(value)) return;
    this.weather.intensity = clamp(value, 0, 1);
    this.markDirty();
  }

  triggerThunder() {
    this.weather.thunderSeq += 1;
    this.markDirty();
  }

  /* Admin commands use the same text as the single-player admin panel. */
  applyCommand(raw) {
    const cmd = String(raw || '').trim();
    const w = this.weather;
    let m;

    if (cmd === '/time day') { this.setTime(12); this.auto = true; this.paused = false; this.markDirty(); return { ok: true, msg: 'Time set to midday.' }; }
    if (cmd === '/time night') { this.setTime(22); this.auto = true; this.paused = false; this.markDirty(); return { ok: true, msg: 'Time set to night.' }; }
    if (cmd === '/time pause') { this.paused = true; this.markDirty(); return { ok: true, msg: 'Time paused.' }; }
    if (cmd === '/time resume') { this.paused = false; this.auto = true; this.markDirty(); return { ok: true, msg: 'Time resumed.' }; }
    if (cmd === '/time auto') { this.auto = true; this.paused = false; this.markDirty(); return { ok: true, msg: 'Automatic time.' }; }
    if ((m = cmd.match(/^\/time speed ([0-9.]+)$/))) {
      const v = Number(m[1]);
      if (!Number.isFinite(v) || v < 0.1 || v > 20) return { ok: false, msg: 'Speed must be between 0.1 and 20.' };
      this.speed = clamp(v, 0.1, 20);
      this.markDirty();
      return { ok: true, msg: 'Time speed set to ' + v + 'x.' };
    }
    if ((m = cmd.match(/^\/time (\d{1,2}):?(\d{2})?$/))) {
      const hh = Number(m[1]);
      const mm = m[2] ? Number(m[2]) : 0;
      if (hh > 23 || mm > 59) return { ok: false, msg: 'Invalid time.' };
      this.setTime(hh + mm / 60);
      this.auto = true;
      this.paused = false;
      this.markDirty();
      return { ok: true, msg: 'Time set.' };
    }

    if ((m = cmd.match(/^\/weather (clear|cloudy|windy|rain|thunderstorm)$/))) {
      this.setWeather(m[1]);
      return { ok: true, msg: 'Weather set to ' + WEATHER_LABELS[m[1]] + '.' };
    }
    if (cmd === '/weather auto') {
      this.setWeatherAuto(!w.auto);
      return { ok: true, msg: 'Automatic weather ' + (w.auto ? 'on.' : 'off.') };
    }
    if ((m = cmd.match(/^\/weather intensity ([0-9.]+)$/))) {
      const v = Number(m[1]);
      if (!Number.isFinite(v) || v < 0 || v > 1) return { ok: false, msg: 'Intensity must be between 0 and 1.' };
      this.setIntensity(v);
      return { ok: true, msg: 'Weather intensity set to ' + v.toFixed(2) + '.' };
    }
    if (cmd === '/weather thunder') {
      this.triggerThunder();
      return { ok: true, msg: 'Thunder triggered.' };
    }

    return { ok: false, msg: 'Unknown command. Try /time day, night, pause, resume, auto, speed 2, /weather rain, auto, thunder.' };
  }

  markDirty() {
    this.dirty = true;
  }

  /* --------------------------------------------------------- persistence -- */

  serialize() {
    const w = this.weather;
    return {
      format: 'pigeonlife-world',
      version: 1,
      savedAt: this.now(),
      time: this.time,
      auto: this.auto,
      paused: this.paused,
      speed: this.speed,
      weather: {
        /* if the server stops in the middle of a change, keep the new weather */
        current: w.to,
        auto: w.auto,
        intensity: w.intensity,
        timerMs: Math.max(0, w.timerMs),
        thunderSeq: w.thunderSeq
      }
    };
  }

  async save() {
    this.dirty = false;
    this.lastSaveAt = this.now();
    if (this.store) await this.store.save(this.serialize());
  }
}

export { WEATHER_LABELS, TRANSITION_MS };
