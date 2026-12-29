// Fully synthesised sound effects (no downloads, works offline on LAN).
let ctx: AudioContext | null = null;
let noiseBuf: AudioBuffer | null = null;

export function unlockAudio() {
  if (!ctx) {
    ctx = new AudioContext();
    noiseBuf = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }
  void ctx.resume();
}

function noise(dur: number, freq: number, gain: number, type: BiquadFilterType = "lowpass", delay = 0, sweepTo?: number) {
  if (!ctx || !noiseBuf) return;
  const t = ctx.currentTime + delay;
  const src = ctx.createBufferSource();
  src.buffer = noiseBuf;
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.setValueAtTime(freq, t);
  if (sweepTo) f.frequency.exponentialRampToValueAtTime(sweepTo, t + dur);
  const g = ctx.createGain();
  g.gain.setValueAtTime(gain, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  src.connect(f).connect(g).connect(ctx.destination);
  src.start(t, Math.random());
  src.stop(t + dur);
}

function tone(from: number, to: number, dur: number, gain: number, type: OscillatorType = "sine", delay = 0) {
  if (!ctx) return;
  const t = ctx.currentTime + delay;
  const o = ctx.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(from, t);
  o.frequency.exponentialRampToValueAtTime(to, t + dur);
  const g = ctx.createGain();
  g.gain.setValueAtTime(gain, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  o.connect(g).connect(ctx.destination);
  o.start(t);
  o.stop(t + dur);
}

export const sfx = {
  rifle() {
    noise(0.55, 5000, 0.9, "lowpass", 0, 200);
    tone(160, 35, 0.3, 0.8);
    noise(0.05, 3000, 0.3, "highpass", 0.5);
    noise(0.07, 2500, 0.35, "bandpass", 0.75);
  },
  pistol() {
    noise(0.22, 6000, 0.7, "lowpass", 0, 500);
    tone(220, 55, 0.14, 0.55);
  },
  empty() { noise(0.04, 3500, 0.4, "bandpass"); },
  reload() {
    noise(0.07, 2000, 0.45, "bandpass", 0.1);
    noise(0.09, 1400, 0.5, "bandpass", 0.75);
    noise(0.05, 4000, 0.45, "bandpass", 1.2);
  },
  swing() { noise(0.25, 500, 0.45, "bandpass", 0, 2500); },
  slash() { noise(0.18, 1800, 0.6, "lowpass", 0, 250); tone(120, 50, 0.12, 0.4); },
  hit() { tone(1400, 900, 0.07, 0.25, "square"); },
  headshot() { tone(2400, 2300, 0.25, 0.25, "triangle"); tone(1600, 1500, 0.2, 0.2, "triangle", 0.03); },
  hurt() { tone(170, 70, 0.25, 0.6, "sawtooth"); noise(0.15, 900, 0.5); },
  kill() { [660, 880, 1320].forEach((f, i) => tone(f, f, 0.18, 0.2, "triangle", i * 0.09)); },
  pin() { tone(3200, 2800, 0.08, 0.2, "square"); noise(0.06, 3000, 0.3, "bandpass", 0.12); },
  boom() { noise(1.6, 1800, 1, "lowpass", 0, 60); tone(90, 25, 0.9, 1); },
  smoke() { noise(2.5, 2500, 0.3, "bandpass", 0, 900); },
  bandage() { for (let i = 0; i < 6; i++) noise(0.22, 2200, 0.16, "bandpass", i * 0.45); },
  recon() { tone(300, 1500, 0.8, 0.3, "sine"); tone(1500, 1500, 0.5, 0.15, "sine", 0.8); },
};
