import { expect, it } from "vite-plus/test";
import { PcmResampler } from "./pcmResampler";

it.each([44_100, 24_000])("resamples a %i Hz capture to a clean 16 kHz tone", (sampleRate) => {
  const hz = 1_000;
  const input = Float32Array.from(
    { length: sampleRate },
    (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / sampleRate),
  );
  const output = new PcmResampler(sampleRate).push(input).slice(800, -800);
  const sin = (i: number) => Math.sin((2 * Math.PI * hz * i) / 16_000);
  const cos = (i: number) => Math.cos((2 * Math.PI * hz * i) / 16_000);
  let a = 0;
  let b = 0;
  output.forEach((sample, i) => {
    a += (sample * sin(i) * 2) / output.length;
    b += (sample * cos(i) * 2) / output.length;
  });
  let residual = 0;
  let total = 0;
  output.forEach((sample, i) => {
    residual += (sample - (a * sin(i) + b * cos(i))) ** 2;
    total += sample ** 2;
  });
  expect(10 * Math.log10(residual / total)).toBeLessThan(-60);
});
