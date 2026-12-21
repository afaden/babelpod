/*
  Test-only stand-in for `arecord`, used by tests/streaming/run.js.

  BabelPod spawns `arecord` to read its input. The streaming test puts a
  wrapper for this script first on PATH, so the server's production code runs
  unchanged while "recording" a looped stereo test tone (1 kHz left, 1.5 kHz
  right, see audio.js) in real time. Nothing in index.js knows about it.
*/
const { SAMPLE_RATE, BYTES_PER_FRAME, generateTone } = require('./audio');

const tone = generateTone(10);
const startedAt = process.hrtime.bigint();
let framesWritten = 0;
let position = 0;

setInterval(() => {
  const elapsedSeconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
  let framesDue = Math.floor(elapsedSeconds * SAMPLE_RATE) - framesWritten;
  while (framesDue > 0) {
    const bytesLeftInTone = tone.length - position;
    const bytes = Math.min(framesDue * BYTES_PER_FRAME, bytesLeftInTone);
    process.stdout.write(tone.subarray(position, position + bytes));
    position = (position + bytes) % tone.length;
    framesWritten += bytes / BYTES_PER_FRAME;
    framesDue -= bytes / BYTES_PER_FRAME;
  }
}, 10);

process.stdout.on('error', () => process.exit(0));
