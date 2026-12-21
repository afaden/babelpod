// The TXT record of BabelPod's own `_babelpod._tcp` advertisement, and an
// in-place update for it (see API.md § "Service Discovery").

// mdns-js's own record TTL (dns-js DNSRecord.TTL), used for its announcements.
const ANNOUNCEMENT_TTL_SECONDS = 3600;
// mdns-js marks an advertisement that has finished probing and is published.
const PUBLISHED_STATUS = 3;

// `auth` tells clients whether to pair before connecting. authMode is already
// normalised to 'off' or 'required'; anything else advertises 'required', so a
// client never skips pairing on a box that might refuse it.
function babelpodTxtRecord({ unitId, authMode }) {
  return {
    info: 'A BabelPod audio server',
    id: unitId,
    auth: authMode === 'off' ? 'off' : 'required'
  };
}

// Sends one unsolicited announcement of the advertisement's current records,
// with the cache-flush bit, so browsers replace a cached TXT record now rather
// than when it expires (RFC 6762 § 8.4).
function announce(advertisement) {
  // Private mdns-js path, safe while the lockfile pins mdns-js 1.0.3:
  // re-check it on any mdns-js upgrade.
  const { buildANPacket } = require('mdns-js/lib/packetfactory');
  advertisement.networking.send(buildANPacket.apply(advertisement, [ANNOUNCEMENT_TTL_SECONDS]));
}

// mdns-js has no call to change a published TXT record, and its stop() leaves
// the stopped advertisement answering queries, so a restart would advertise the
// old and new records side by side. It builds every answer from
// advertisement.options.txt, so replacing that changes all later answers; a
// published advertisement also announces the change at once. One that is
// still probing publishes the new record when it finishes.
function updateAdvertisedTxtRecord(advertisement, txtRecord, { sendAnnouncement = announce } = {}) {
  if (!advertisement) return false;
  advertisement.options.txt = txtRecord;
  if (advertisement.status === PUBLISHED_STATUS) sendAnnouncement(advertisement);
  return true;
}

module.exports = { babelpodTxtRecord, updateAdvertisedTxtRecord };
