/*
  Paired-client tokens (docs/auth-design.md § 2). Each client gets a random
  256-bit token; only its SHA-256 hash is kept, in clients.json in the data
  directory, written atomically. The plaintext token leaves this module once,
  from createClient, and nothing here logs a token or a hash.
*/

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { writeFileAtomically } = require('./atomicWrite');

const CLIENTS_FILE_NAME = 'clients.json';
const MAXIMUM_CLIENTS = 32;
const MAXIMUM_LABEL_LENGTH = 64;
const DEFAULT_LABEL = 'Unnamed client';
const TOKEN_BYTES = 32;
const CLIENT_ID_BYTES = 8;
// Last-used times are written at most once per this interval, so a busy
// socket does not write flash on every connection.
const LAST_USED_SAVE_DELAY_MS = 60 * 1000;

const CLIENT_ID_PATTERN = /^[0-9a-f]{16}$/;
const TOKEN_HASH_PATTERN = /^[0-9a-f]{64}$/;
// Control and format characters, line and paragraph separators; the zero-width
// joiner and non-joiner are kept because emoji sequences and some scripts need them.
const CONTROL_CHARACTER_PATTERN = /(?![\u200C\u200D])[\p{Cc}\p{Cf}\u2028\u2029]/gu;

class TooManyClientsError extends Error {
  constructor() {
    super('Too many paired clients');
    this.name = 'TooManyClientsError';
  }
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest();
}

function cleanLabel(label) {
  const cleaned = typeof label === 'string' ? label.replace(CONTROL_CHARACTER_PATTERN, '').trim() : '';
  const capped = Array.from(cleaned).slice(0, MAXIMUM_LABEL_LENGTH).join('').trim();
  return capped || DEFAULT_LABEL;
}

function isValidTimestamp(value) {
  return Number.isFinite(value) && value >= 0;
}

function isValidEntry(entry) {
  return entry !== null && typeof entry === 'object'
    && typeof entry.id === 'string' && CLIENT_ID_PATTERN.test(entry.id)
    && typeof entry.label === 'string'
    && typeof entry.tokenHash === 'string' && TOKEN_HASH_PATTERN.test(entry.tokenHash)
    && isValidTimestamp(entry.createdAt)
    && (entry.lastUsedAt === null || isValidTimestamp(entry.lastUsedAt));
}

function publicEntry({ id, label, createdAt, lastUsedAt }) {
  return { id, label, createdAt, lastUsedAt };
}

function createClientTokenStore({ directory, now = Date.now, logger = console }) {
  const filePath = path.join(directory, CLIENTS_FILE_NAME);
  // Whether loading set aside an unusable file or dropped entries: evidence that clients were paired
  let foundUnusableClients = false;
  let clients = loadClients();
  let saveTimer = null;

  function quarantineCorruptFile(reason) {
    const corruptPath = `${filePath}.corrupt`;
    try {
      fs.renameSync(filePath, corruptPath);
    } catch (error) {
      throw new Error(`corrupt ${CLIENTS_FILE_NAME} could not be moved to ${corruptPath}: ${error.message}`);
    }
    foundUnusableClients = true;
    logger.warn(`${CLIENTS_FILE_NAME} was unusable (${reason}) and was moved to ${corruptPath}; no clients are paired`);
  }

  // Missing file: no clients. Unparseable or wrong shape: set aside, no clients.
  // Anything else (permissions, I/O) throws, so callers never mistake an
  // unreadable file for an empty one.
  function loadClients() {
    let contents;
    try {
      contents = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw new Error(`could not read ${filePath}: ${error.message}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(contents);
    } catch (error) {
      quarantineCorruptFile('not valid JSON');
      return [];
    }
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.clients)) {
      quarantineCorruptFile('no clients list');
      return [];
    }
    const loaded = [];
    for (const entry of parsed.clients) {
      if (!isValidEntry(entry) || loaded.some(client => client.id === entry.id)) {
        foundUnusableClients = true;
        const label = typeof entry?.label === 'string' ? ` "${cleanLabel(entry.label)}"` : '';
        logger.warn(`Dropped a malformed paired client entry${label} from ${CLIENTS_FILE_NAME}`);
        continue;
      }
      if (loaded.length >= MAXIMUM_CLIENTS) {
        logger.warn(`Dropped paired client "${cleanLabel(entry.label)}": more than ${MAXIMUM_CLIENTS} in ${CLIENTS_FILE_NAME}`);
        continue;
      }
      loaded.push({ ...publicEntry(entry), label: cleanLabel(entry.label), tokenHash: entry.tokenHash });
    }
    return loaded;
  }

  function cancelPendingSave() {
    clearTimeout(saveTimer);
    saveTimer = null;
  }

  function save() {
    cancelPendingSave();
    const contents = { clients: clients.map(client => ({ ...publicEntry(client), tokenHash: client.tokenHash })) };
    writeFileAtomically(filePath, JSON.stringify(contents, null, 2), logger);
  }

  // Saves the new list; if the write fails, memory keeps matching the file.
  function replaceClients(nextClients) {
    const previousClients = clients;
    clients = nextClients;
    try {
      save();
    } catch (error) {
      clients = previousClients;
      throw error;
    }
  }

  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        save();
      } catch (error) {
        logger.error(`Could not save ${CLIENTS_FILE_NAME}: ${error.message}`);
      }
    }, LAST_USED_SAVE_DELAY_MS);
    saveTimer.unref();
  }

  function createClient(label) {
    if (clients.length >= MAXIMUM_CLIENTS) throw new TooManyClientsError();
    const token = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
    let id;
    do {
      id = crypto.randomBytes(CLIENT_ID_BYTES).toString('hex');
    } while (clients.some(client => client.id === id));
    const client = { id, label: cleanLabel(label), createdAt: now(), lastUsedAt: null, tokenHash: hashToken(token).toString('hex') };
    replaceClients([...clients, client]);
    logger.info(`Paired client "${client.label}" (${client.id})`);
    return { id, token, label: client.label };
  }

  // Every stored hash is compared, whether or not an earlier one matched, so
  // the time taken does not reveal which entry (if any) the token belongs to.
  function verifyToken(token) {
    if (typeof token !== 'string' || token.length === 0) return null;
    const candidateHash = hashToken(token);
    let matchedClient = null;
    for (const client of clients) {
      const isMatch = crypto.timingSafeEqual(candidateHash, Buffer.from(client.tokenHash, 'hex'));
      matchedClient = isMatch ? client : matchedClient;
    }
    if (!matchedClient) return null;
    matchedClient.lastUsedAt = now();
    scheduleSave();
    return publicEntry(matchedClient);
  }

  function listClients() {
    return clients.map(publicEntry);
  }

  function revokeClient(id) {
    const revoked = clients.find(client => client.id === id);
    if (!revoked) return false;
    replaceClients(clients.filter(client => client !== revoked));
    logger.info(`Revoked paired client "${revoked.label}" (${revoked.id})`);
    return true;
  }

  function clearClients() {
    replaceClients([]);
    logger.info('Cleared all paired clients');
  }

  // Writes a pending last-used update now (e.g. on shutdown).
  function flush() {
    if (saveTimer) save();
  }

  return { createClient, verifyToken, listClients, revokeClient, clearClients, flush, foundUnusableClients: () => foundUnusableClients };
}

module.exports = {
  createClientTokenStore,
  cleanLabel,
  TooManyClientsError,
  CLIENTS_FILE_NAME,
  MAXIMUM_CLIENTS,
  MAXIMUM_LABEL_LENGTH,
  DEFAULT_LABEL,
  LAST_USED_SAVE_DELAY_MS,
};
