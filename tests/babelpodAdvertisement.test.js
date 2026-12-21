const { babelpodTxtRecord, updateAdvertisedTxtRecord } = require('../lib/babelpodAdvertisement');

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
