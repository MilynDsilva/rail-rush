/** Synthesised game audio (no sound files): air horn chord, diesel rumble, rail clacks, chimes. */
export class Sfx {
  private ctx?: AudioContext;
  private master?: GainNode;
  private hornGain?: GainNode;
  private engineGain?: GainNode;
  private engineOsc?: OscillatorNode;
  private rumbleGain?: GainNode;
  private noise?: AudioBuffer;
  muted = false;

  /** Must be called from a user gesture. */
  unlock(): void {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => undefined);
      return;
    }
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    const ctx = (this.ctx = new AC());
    this.master = ctx.createGain();
    this.master.gain.value = this.muted ? 0 : 0.7;
    this.master.connect(ctx.destination);

    const len = ctx.sampleRate * 2;
    this.noise = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = this.noise.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;

    // horn: three detuned sawtooth voices (a classic diesel air-horn chord) through a band filter
    this.hornGain = ctx.createGain();
    this.hornGain.gain.value = 0;
    const hf = ctx.createBiquadFilter();
    hf.type = 'lowpass';
    hf.frequency.value = 2200;
    hf.Q.value = 0.7;
    this.hornGain.connect(hf).connect(this.master);
    for (const f of [277.2, 349.2, 415.3]) {
      for (const det of [-4, 4]) {
        const o = ctx.createOscillator();
        o.type = 'sawtooth';
        o.frequency.value = f;
        o.detune.value = det;
        const g = ctx.createGain();
        g.gain.value = 0.06;
        o.connect(g).connect(this.hornGain);
        o.start();
      }
    }

    // engine: low sawtooth + lowpass; rumble: filtered noise scaled by speed
    this.engineOsc = ctx.createOscillator();
    this.engineOsc.type = 'sawtooth';
    this.engineOsc.frequency.value = 38;
    const ef = ctx.createBiquadFilter();
    ef.type = 'lowpass';
    ef.frequency.value = 180;
    this.engineGain = ctx.createGain();
    this.engineGain.gain.value = 0;
    this.engineOsc.connect(ef).connect(this.engineGain).connect(this.master);
    this.engineOsc.start();

    const rn = ctx.createBufferSource();
    rn.buffer = this.noise;
    rn.loop = true;
    const rf = ctx.createBiquadFilter();
    rf.type = 'lowpass';
    rf.frequency.value = 260;
    this.rumbleGain = ctx.createGain();
    this.rumbleGain.gain.value = 0;
    rn.connect(rf).connect(this.rumbleGain).connect(this.master);
    rn.start();
  }

  setMuted(m: boolean): void {
    this.muted = m;
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(m ? 0 : 0.7, this.ctx.currentTime, 0.05);
  }

  horn(on: boolean): void {
    if (!this.ctx || !this.hornGain) return;
    const t = this.ctx.currentTime;
    this.hornGain.gain.cancelScheduledValues(t);
    this.hornGain.gain.setTargetAtTime(on ? 0.55 : 0, t, on ? 0.03 : 0.12);
  }

  /** notch −5..8, speed m/s */
  engine(notch: number, speed: number, active: boolean): void {
    if (!this.ctx || !this.engineGain || !this.engineOsc || !this.rumbleGain) return;
    const t = this.ctx.currentTime;
    const p = Math.max(0, notch) / 8;
    this.engineOsc.frequency.setTargetAtTime(34 + p * 30 + speed * 0.15, t, 0.4);
    this.engineGain.gain.setTargetAtTime(active ? 0.1 + p * 0.22 : 0, t, 0.3);
    this.rumbleGain.gain.setTargetAtTime(active ? Math.min(0.5, speed / 40) * 0.6 : 0, t, 0.3);
  }

  clack(speed: number): void {
    if (!this.ctx) return;
    const gap = Math.min(0.25, 2.6 / Math.max(speed, 1));
    this.burst(0, 0.05, 900, 0.35);
    this.burst(gap, 0.05, 900, 0.3);
  }

  click(): void {
    this.tone(1400, 0.03, 0.12, 'square');
  }

  warn(): void {
    this.tone(880, 0.12, 0.18, 'square');
    this.tone(660, 0.12, 0.18, 'square', 0.15);
  }

  chime(): void {
    [659, 784, 988].forEach((f, i) => this.tone(f, 0.35, 0.18, 'sine', i * 0.16));
  }

  crash(): void {
    this.burst(0, 1.4, 500, 1.0);
    this.burst(0.05, 0.9, 2400, 0.4);
  }

  private tone(f: number, dur: number, vol: number, type: OscillatorType, delay = 0): void {
    if (!this.ctx || !this.master) return;
    const t = this.ctx.currentTime + delay;
    const o = this.ctx.createOscillator();
    o.type = type;
    o.frequency.value = f;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g).connect(this.master);
    o.start(t);
    o.stop(t + dur + 0.05);
  }

  private burst(delay: number, dur: number, freq: number, vol: number): void {
    if (!this.ctx || !this.master || !this.noise) return;
    const t = this.ctx.currentTime + delay;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noise;
    const f = this.ctx.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = freq;
    f.Q.value = 1.2;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    src.connect(f).connect(g).connect(this.master);
    src.start(t, Math.random());
    src.stop(t + dur + 0.05);
  }

  dispose(): void {
    this.ctx?.close().catch(() => undefined);
    this.ctx = undefined;
  }
}
