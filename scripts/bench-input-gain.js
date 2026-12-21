#!/usr/bin/env node
// Times software input gain plus level measurement on 60 s of stereo 44.1 kHz
// audio, in the 4096-byte chunks arecord delivers, and prints ms per second of
// audio. Usage: node scripts/bench-input-gain.js [seconds]
const { applyGain, applyGainRamp, measureSamples, decibelsToLinearGain, GAIN_RAMP_SAMPLES } = require('../lib/inputGain');

const SAMPLE_RATE = 44100;
const CHANNELS = 2;
const CHUNK_BYTES = 4096;
const seconds = Number(process.argv[2]) || 60;

const totalBytes = seconds * SAMPLE_RATE * CHANNELS * 2;
const audio = Buffer.alloc(totalBytes);
for (let offset = 0; offset < totalBytes; offset += 2) {
  audio.writeInt16LE(Math.round(8000 * Math.sin(offset / 2 * 0.05) + (Math.random() - 0.5) * 2000), offset);
}
const chunks = [];
for (let offset = 0; offset < totalBytes; offset += CHUNK_BYTES) chunks.push(audio.subarray(offset, offset + CHUNK_BYTES));

function run(label, processChunk) {
  const started = process.hrtime.bigint();
  let sink = 0;
  chunks.forEach((chunk, index) => {
    const output = processChunk(chunk, index);
    sink += measureSamples(output).sumOfSquares > 0 ? 1 : 0;
  });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  console.log(`${label.padEnd(40)} ${(elapsedMs / seconds).toFixed(3)} ms per second of audio (${elapsedMs.toFixed(0)} ms total${sink < 0 ? '!' : ''})`);
}

const gain = decibelsToLinearGain(12);
console.log(`${seconds} s stereo ${SAMPLE_RATE} Hz, ${CHUNK_BYTES}-byte chunks, node ${process.version}, ${process.arch}`);
run('unity gain + measure', (chunk) => applyGain(chunk, 1));
run('12 dB gain + measure', (chunk) => applyGain(chunk, gain));
// Worst case: a ramp is always in progress (retriggered every GAIN_RAMP_SAMPLES samples)
const rampChunks = Math.ceil(GAIN_RAMP_SAMPLES / (CHUNK_BYTES / 2));
run('continuous ramp + measure', (chunk, index) => {
  const phase = Math.floor(index / rampChunks) % 2 === 0;
  return applyGainRamp(chunk, phase ? 1 : gain, phase ? gain : 1);
});
