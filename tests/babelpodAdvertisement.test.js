const { babelpodTxtRecord, updateAdvertisedTxtRecord, renameAdvertisement, isAdvertisingDisabled } = require('../lib/babelpodAdvertisement');

describe('babelpodTxtRecord', () => {
  test('keeps the existing keys and adds auth from authMode', () => {
    expect(babelpodTxtRecord({ unitId: '0123456789abcdef', authMode: 'off' }))
      .toEqual({ info: 'A BabelPod audio server', id: '0123456789abcdef', auth: 'off' });
    expect(babelpodTxtRecord({ unitId: '0123456789abcdef', authMode: 'required' }).auth).toBe('required');
  });

  test('advertises required for anything but off', () => {
    expect(babelpodTxtRecord({ unitId: 'x', authMode: undefined }).auth).toBe('required');
    expect(babelpodTxtRecord({ unitId: 'x', authMode: 'Off' }).auth).toBe('required');
  });
});

describe('updateAdvertisedTxtRecord', () => {
  const txtRecord = { info: 'A BabelPod audio server', id: 'x', auth: 'required' };

  test('replaces the TXT record of a published advertisement and announces it', () => {
    const advertisement = { status: 3, options: { name: 'Box', txt: { auth: 'off' } } };
    const sendAnnouncement = jest.fn();
    expect(updateAdvertisedTxtRecord(advertisement, txtRecord, { sendAnnouncement })).toBe(true);
    expect(advertisement.options).toEqual({ name: 'Box', txt: txtRecord });
    expect(sendAnnouncement).toHaveBeenCalledWith(advertisement);
  });

  test('leaves an advertisement that is still probing to publish the new record itself', () => {
    const advertisement = { status: 1, options: { name: 'Box', txt: { auth: 'off' } } };
    const sendAnnouncement = jest.fn();
    expect(updateAdvertisedTxtRecord(advertisement, txtRecord, { sendAnnouncement })).toBe(true);
    expect(advertisement.options.txt).toBe(txtRecord);
    expect(sendAnnouncement).not.toHaveBeenCalled();
  });

  test('does nothing without an advertisement', () => {
    const sendAnnouncement = jest.fn();
    expect(updateAdvertisedTxtRecord(null, txtRecord, { sendAnnouncement })).toBe(false);
    expect(sendAnnouncement).not.toHaveBeenCalled();
  });

  test('the default announcement sends one packet carrying the new TXT record', () => {
    const networking = { send: jest.fn() };
    const advertisement = {
      status: 3, port: 3000, nameSuffix: '', alias: 'Box._babelpod._tcp.local',
      serviceType: { toString: () => '_babelpod._tcp' }, networking, options: { name: 'Box' }
    };
    updateAdvertisedTxtRecord(advertisement, txtRecord);
    expect(networking.send).toHaveBeenCalledTimes(1);
    const txtAnswer = networking.send.mock.calls[0][0].answer.find((record) => record.data === txtRecord);
    expect(txtAnswer).toMatchObject({ name: 'Box._babelpod._tcp.local', ttl: 3600 });
  });
});

describe('renameAdvertisement', () => {
  const serviceType = { toString: () => '_babelpod._tcp' };
  const publishedAdvertisement = (networking) => ({
    status: 3, port: 3000, nameSuffix: '1', alias: 'Old1._babelpod._tcp.local',
    serviceType, networking, options: { name: 'Old', txt: { auth: 'off' } }
  });

  test('says goodbye to the old name, then announces the new one', () => {
    const advertisement = publishedAdvertisement();
    const aliases = [];
    const sendGoodbye = jest.fn((sent) => aliases.push(['goodbye', sent.alias]));
    const sendAnnouncement = jest.fn((sent) => aliases.push(['announce', sent.alias]));
    expect(renameAdvertisement(advertisement, 'New', { sendGoodbye, sendAnnouncement })).toBe(true);
    expect(aliases).toEqual([['goodbye', 'Old1._babelpod._tcp.local'], ['announce', 'New._babelpod._tcp.local']]);
    expect(advertisement).toMatchObject({ nameSuffix: '', alias: 'New._babelpod._tcp.local', options: { name: 'New', txt: { auth: 'off' } } });
  });

  test('leaves an advertisement that is still probing to publish the new name itself', () => {
    const advertisement = { ...publishedAdvertisement(), status: 1 };
    const sendGoodbye = jest.fn();
    const sendAnnouncement = jest.fn();
    expect(renameAdvertisement(advertisement, 'New', { sendGoodbye, sendAnnouncement })).toBe(true);
    expect(advertisement.options.name).toBe('New');
    expect(advertisement.alias).toBe('New._babelpod._tcp.local');
    expect(sendGoodbye).not.toHaveBeenCalled();
    expect(sendAnnouncement).not.toHaveBeenCalled();
  });

  test('sets the same alias a probe of the new name would', () => {
    const advertisement = { ...publishedAdvertisement(), status: 0 };
    renameAdvertisement(advertisement, 'New Name');
    const renamedAlias = advertisement.alias;
    require('mdns-js/lib/packetfactory').buildQDPacket.apply(advertisement, []);
    expect(advertisement.alias).toBe(renamedAlias);
  });

  test('does nothing without an advertisement', () => {
    const sendGoodbye = jest.fn();
    expect(renameAdvertisement(null, 'New', { sendGoodbye })).toBe(false);
    expect(sendGoodbye).not.toHaveBeenCalled();
  });

  test('the default packets carry a zero-TTL goodbye for the old name and the new name at full TTL', () => {
    const networking = { send: jest.fn() };
    renameAdvertisement(publishedAdvertisement(networking), 'New');
    expect(networking.send).toHaveBeenCalledTimes(2);
    const [goodbye, announcement] = networking.send.mock.calls.map(([packet]) => packet);
    const pointerTo = (packet) => packet.answer.find((record) => record.name === '_babelpod._tcp.local');
    expect(pointerTo(goodbye)).toMatchObject({ data: 'Old1._babelpod._tcp.local', ttl: 0 });
    expect(goodbye.answer.every((record) => record.ttl === 0)).toBe(true);
    expect(pointerTo(announcement)).toMatchObject({ data: 'New._babelpod._tcp.local', ttl: 3600 });
    expect(announcement.answer.find((record) => record.port === 3000)).toMatchObject({ name: 'New._babelpod._tcp.local', target: 'New.local' });
  });
});

describe('isAdvertisingDisabled', () => {
  test('only the exact value 1 turns the advertisement off', () => {
    expect(isAdvertisingDisabled('1')).toBe(true);
    for (const value of [undefined, '', '0', 'true', 'yes', ' 1', '01']) {
      expect(isAdvertisingDisabled(value)).toBe(false);
    }
  });
});
