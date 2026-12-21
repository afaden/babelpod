'use strict';
// Checks BabelPod's API from inside the guest: the web UI answers and a Socket.IO
// connection receives the `state` event. Speaks the Engine.IO/Socket.IO wire
// protocol over Node's built-in WebSocket (socket.io-client is a dev dependency
// and is not installed in the image).
// Usage: node api-check.js [--expect-name <text>]   (wait until an input or output name matches)
const expectedName = process.argv[2] === '--expect-name' ? new RegExp(process.argv[3], 'i') : null;
const deadline = Date.now() + (expectedName ? 90000 : 60000);

function receiveState() {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket('ws://127.0.0.1:3000/socket.io/?EIO=4&transport=websocket');
    const timer = setTimeout(() => { socket.close(); reject(new Error('no state event within 15 s')); }, 15000);
    socket.onerror = () => { clearTimeout(timer); reject(new Error('WebSocket error')); };
    socket.onmessage = ({ data }) => {
      const packet = String(data);
      if (packet.startsWith('0')) socket.send('40');        // Engine.IO open -> connect to the default namespace
      else if (packet === '2') socket.send('3');            // ping -> pong
      else if (packet.startsWith('42')) {
        const [eventName, payload] = JSON.parse(packet.slice(2));
        if (eventName === 'state') { clearTimeout(timer); socket.close(); resolve(payload); }
      }
    };
  });
}

(async () => {
  let lastError;
  while (Date.now() < deadline) {
    try {
      const page = await fetch('http://127.0.0.1:3000/');
      const body = await page.text();
      if (!page.ok || !/<html/i.test(body)) throw new Error(`web UI: HTTP ${page.status}, no <html>`);
      const state = await receiveState();
      if (state.version !== 1 || !Array.isArray(state.inputs) || !Array.isArray(state.outputs)) {
        throw new Error(`unexpected state payload: ${JSON.stringify(state).slice(0, 200)}`);
      }
      const names = [...state.inputs, ...state.outputs].map((device) => device.name);
      if (expectedName && !names.some((name) => expectedName.test(name))) throw new Error(`no device matching ${expectedName}: ${JSON.stringify(names)}`);
      console.log(`web UI answered; state v${state.version}, unitId ${state.unitId}, devices ${JSON.stringify(names)}`);
      return;
    } catch (error) {
      lastError = error;
      await new Promise((done) => setTimeout(done, 5000));
    }
  }
  console.error(`API check failed: ${lastError && lastError.message}`);
  process.exit(1);
})();
