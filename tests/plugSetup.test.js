const { commissionPlugAndSave, PAIRED_BUT_NOT_SAVED_MESSAGE } = require('../lib/plugSetup');

function fakeController(commission) {
  return { commission: jest.fn(commission), stop: jest.fn().mockResolvedValue() };
}

describe('commissionPlugAndSave', () => {
  test('commissions, saves the flag and clears the pending state', async () => {
    const controller = fakeController(async () => {});
    const state = { controller: null, pairedButNotSaved: false };
    await commissionPlugAndSave(state, { createController: () => controller, pairingCode: '1234', saveFlag: () => true });
    expect(controller.commission).toHaveBeenCalledWith('1234');
    expect(state).toEqual({ controller, pairedButNotSaved: false });
  });

  test('a commissioning failure tears the controller down', async () => {
    const controller = fakeController(async () => { throw new Error('no plug found'); });
    const state = { controller: null, pairedButNotSaved: false };
    await expect(commissionPlugAndSave(state, { createController: () => controller, pairingCode: '1', saveFlag: () => true }))
      .rejects.toThrow('no plug found');
    expect(controller.stop).toHaveBeenCalled();
    expect(state).toEqual({ controller: null, pairedButNotSaved: false });
  });

  test('a failed save says the plug is paired, keeps the controller, and the retry only saves', async () => {
    const controller = fakeController(async () => {});
    const state = { controller: null, pairedButNotSaved: false };
    const saveFlag = jest.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const options = { createController: () => controller, pairingCode: '1234', saveFlag };

    await expect(commissionPlugAndSave(state, options)).rejects.toThrow(PAIRED_BUT_NOT_SAVED_MESSAGE);
    expect(PAIRED_BUT_NOT_SAVED_MESSAGE).toContain('paired');
    expect(state.pairedButNotSaved).toBe(true);
    expect(controller.stop).not.toHaveBeenCalled();

    await commissionPlugAndSave(state, options);
    expect(controller.commission).toHaveBeenCalledTimes(1); // not commissioned again
    expect(saveFlag).toHaveBeenCalledTimes(2);
    expect(state.pairedButNotSaved).toBe(false);
  });
});
