/*
  In-app turntable plug setup. Commissioning stores the plug's credentials in
  .matter-storage; only afterwards can the "configured" flag be saved. If that
  save fails the plug stays paired, so the controller is kept and the next
  attempt retries just the save instead of commissioning again.
*/

const PAIRED_BUT_NOT_SAVED_MESSAGE = "the plug is paired, but the setting wasn't saved; try again to retry saving it";

// `state` is { controller, pairedButNotSaved } and is updated in place.
async function commissionPlugAndSave(state, { createController, pairingCode, saveFlag }) {
  if (!state.pairedButNotSaved) {
    state.controller ??= createController();
    try {
      await state.controller.commission(pairingCode);
    } catch (error) {
      // Tear down the half-open controller so the setup UI stays available
      try { await state.controller.stop(); } catch (_) { /* best effort */ }
      state.controller = null;
      throw error;
    }
    state.pairedButNotSaved = true;
  }
  if (!saveFlag()) throw new Error(PAIRED_BUT_NOT_SAVED_MESSAGE);
  state.pairedButNotSaved = false;
}

module.exports = { commissionPlugAndSave, PAIRED_BUT_NOT_SAVED_MESSAGE };
