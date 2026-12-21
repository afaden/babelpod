// Preloaded into a server child process (NODE_OPTIONS=--require) to make every
// write of babelpod.config.json fail, as a full disk would. Moving a corrupt
// config aside and other files still work.
const fs = require('fs');
const path = require('path');

const realOpenSync = fs.openSync;
fs.openSync = function openSync(filePath, ...rest) {
  if (typeof filePath === 'string' && /^\.babelpod\.config\.json\.\d+\.tmp$/.test(path.basename(filePath))) {
    const error = new Error(`ENOSPC: no space left on device, open '${filePath}'`);
    error.code = 'ENOSPC';
    throw error;
  }
  return realOpenSync.call(this, filePath, ...rest);
};
