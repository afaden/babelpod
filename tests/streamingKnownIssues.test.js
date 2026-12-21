/*
  Known BabelPod bugs found by the streaming test (tests/streaming/run.js). These are
  placeholders, skipped until the bug is fixed: they need a receiver that records what
  BabelPod sends it, which only the streaming job provides, so each one states the
  behaviour the streaming job must assert. Remove the placeholder when the fix lands and
  drop the matching workaround and TODO in run.js (see the issue for the evidence).
*/

describe('known issues', () => {
  // https://github.com/benlachman/babelpod/issues/59
  test.skip('a session that failed on a link-local address is retried on the IPv4 address (#59)', () => {
    // Streaming job: select the receiver as soon as it is discovered, without waiting for an
    // IPv4 address, and expect audio to arrive once the IPv4 record is announced.
    throw new Error('enable together with the removal of the TODO(#59) wait in tests/streaming/run.js');
  });
});
