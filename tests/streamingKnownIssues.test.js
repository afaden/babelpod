/*
  Known BabelPod bugs found by the streaming test (tests/streaming/run.js). Each test is
  skipped until its bug is fixed; enable it then, and drop the matching workaround and
  TODO in run.js. Both need a receiver that records what BabelPod sends it, which the
  streaming job provides, so each test here states the behaviour to assert and is run by
  the streaming job once enabled (see the issue for the evidence).
*/

describe('known issues', () => {
  // https://github.com/benlachman/babelpod/issues/58
  test.skip('setVolume sent while an AirPlay session is still connecting reaches the receiver (#58)', () => {
    // Streaming job, airplay1: emit setOutput, then setVolume { value: 100 } straight away
    // (no waiting), and expect the receiver's decoded tone at -15.01 dBFS +/- 1 dB,
    // i.e. the receiver logged a volume of 0 dB, not only the initial -15 dB.
    throw new Error('enable together with the removal of the TODO(#58) ordering in tests/streaming/run.js');
  });

  // https://github.com/benlachman/babelpod/issues/59
  test.skip('a session that failed on a link-local address is retried on the IPv4 address (#59)', () => {
    // Streaming job: select the receiver as soon as it is discovered, without waiting for an
    // IPv4 address, and expect audio to arrive once the IPv4 record is announced.
    throw new Error('enable together with the removal of the TODO(#59) wait in tests/streaming/run.js');
  });
});
