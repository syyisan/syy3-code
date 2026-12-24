const TARGET_RATE = 16_000;
const FIR_TAPS = 63;
// Power-of-2 ring buffer lets the FIR inner loop mask with `& 63` instead of integer `%`.
const HISTORY_SIZE = 64;
const HISTORY_MASK = HISTORY_SIZE - 1;
const PHASES = 64;

/** Low-pass before downsampling, preserving filter and sample phase across capture blocks. */
export class PcmResampler {
  private readonly phases: Float32Array;
  private readonly history = new Float32Array(HISTORY_SIZE);
  private position = 0;
  private phase = 0;
  private readonly ratio: number;

  constructor(sampleRate: number) {
    if (sampleRate < TARGET_RATE)
      throw new Error("Microphone sample rate must be at least 16 kHz.");
    this.ratio = sampleRate / TARGET_RATE;
    const downsampling = sampleRate > TARGET_RATE;
    // Windowed-sinc low-pass sampled at PHASES fractional delays, so each output is filtered at
    // its exact position between input samples. Every row spans all 64 history slots: shifting
    // the 63-tap kernel by a fraction of a sample moves its support one slot later.
    this.phases = new Float32Array(downsampling ? (PHASES + 1) * HISTORY_SIZE : 0);
    if (!downsampling) return;
    const middle = (FIR_TAPS - 1) / 2;
    const cutoff = 7_200 / sampleRate;
    for (let phase = 0; phase <= PHASES; phase++) {
      const row = phase * HISTORY_SIZE;
      let sum = 0;
      for (let tap = 0; tap < HISTORY_SIZE; tap++) {
        const x = tap - middle - phase / PHASES;
        if (Math.abs(x) > middle) continue;
        const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
        const window = 0.54 + 0.46 * Math.cos((Math.PI * x) / middle);
        this.phases[row + tap] = sinc * window;
        sum += sinc * window;
      }
      for (let tap = 0; tap < HISTORY_SIZE; tap++) this.phases[row + tap]! /= sum;
    }
  }

  push(samples: Float32Array): Float32Array {
    // A passthrough still clamps: browsers can deliver samples slightly past ±1.
    if (this.phases.length === 0) return samples.map((sample) => Math.max(-1, Math.min(1, sample)));
    const output: number[] = [];
    for (const sample of samples) {
      this.history[this.position] = sample;
      this.phase += 1;
      if (this.phase >= this.ratio) {
        this.phase -= this.ratio;
        // The output instant lies `this.phase` input samples before the newest one.
        const offset = this.phase * PHASES;
        const lower = Math.floor(offset);
        const blend = offset - lower;
        const row = lower * HISTORY_SIZE;
        let value = 0;
        for (let tap = 0; tap < HISTORY_SIZE; tap++) {
          const low = this.phases[row + tap]!;
          const coefficient = low + (this.phases[row + HISTORY_SIZE + tap]! - low) * blend;
          value += this.history[(this.position - tap) & HISTORY_MASK]! * coefficient;
        }
        output.push(Math.max(-1, Math.min(1, value)));
      }
      this.position = (this.position + 1) & HISTORY_MASK;
    }
    return Float32Array.from(output);
  }

  flush(): Float32Array {
    return this.phases.length === 0
      ? new Float32Array()
      : this.push(new Float32Array(HISTORY_SIZE - 1));
  }
}
