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

// Sends one unsolicited packet of the advertisement's current records, with the
// cache-flush bit. A TTL of 0 is a goodbye (RFC 6762 § 10.1); otherwise it is an
// announcement, so browsers replace cached records now rather than when they
// expire (RFC 6762 § 8.4).
function sendRecords(advertisement, ttlSeconds) {
  // Private mdns-js path, safe while the lockfile pins mdns-js 1.0.3:
  // re-check it on any mdns-js upgrade.
  const { buildANPacket } = require('mdns-js/lib/packetfactory');
  advertisement.networking.send(buildANPacket.apply(advertisement, [ttlSeconds]));
}
const announce = (advertisement) => sendRecords(advertisement, ANNOUNCEMENT_TTL_SECONDS);
const sayGoodbye = (advertisement) => sendRecords(advertisement, 0);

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

// Renames the running advertisement in place. In mdns-js 1.0.3, stop() filters
// its list of published services the wrong way round, so a stopped
// advertisement keeps answering queries, and its goodbye closes the sockets
// every advertisement shares; a stop() and a new advertisement would leave the
// old and new names both advertised. The instance name is options.name plus
// nameSuffix (added after a probe conflict), and every answer is built from
// alias, which only a probe recomputes, so this sets all three. A published
// advertisement says goodbye to the old name, then announces the new one; one
// still probing publishes the new name when it finishes. The new name is not
// probed for conflicts: mdns-js offers no way to probe a running advertisement.
function renameAdvertisement(advertisement, name, { sendGoodbye = sayGoodbye, sendAnnouncement = announce } = {}) {
  if (!advertisement) return false;
  const published = advertisement.status === PUBLISHED_STATUS;
  if (published) sendGoodbye(advertisement);
  advertisement.options.name = name;
  advertisement.nameSuffix = '';
  // Same alias as mdns-js's buildQDPacket (lib/packetfactory.js); re-check on any mdns-js upgrade.
  advertisement.alias = `${name}.${advertisement.serviceType}.${advertisement.options.domain || 'local'}`;
  if (published) sendAnnouncement(advertisement);
  return true;
}

// BABELPOD_DISABLE_MDNS_ADVERTISE turns the advertisement off only when it is
// exactly '1'; any other value, or none, advertises as usual.
const isAdvertisingDisabled = (switchValue) => switchValue === '1';

module.exports = { babelpodTxtRecord, updateAdvertisedTxtRecord, renameAdvertisement, isAdvertisingDisabled };
