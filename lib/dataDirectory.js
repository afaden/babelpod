/*
  Startup housekeeping for BABELPOD_DATA_DIR: validating the directory, a
  crash-safe one-time copy of data from the legacy location (the app
  directory), and cleanup of temporary files left by interrupted writes.
*/

const fs = require('fs');
const path = require('path');

// Flush a copied file or directory tree to disk so a power cut right after the
// rename can't leave empty files behind the final name.
function syncTree(targetPath) {
  if (fs.statSync(targetPath).isDirectory()) {
    for (const name of fs.readdirSync(targetPath)) syncTree(path.join(targetPath, name));
  }
  const descriptor = fs.openSync(targetPath, 'r');
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

const LEGACY_ENTRIES = ['babelpod.config.json', '.matter-storage', 'clients.json'];
const PARTIAL_SUFFIX = '.partial';
// Exactly what writeFileAtomically creates for the config and the paired-client
// list: .babelpod.config.json.<pid>.tmp and .clients.json.<pid>.tmp
const STALE_TEMPORARY_FILE_PATTERN = /^\.(babelpod\.config|clients)\.json\.(\d+)\.tmp$/;

// Resolve (relative paths against the working directory), create and check the
// data directory. Throws one Error with a readable message on failure.
function prepareDataDirectory(configuredPath) {
  const resolvedPath = path.resolve(configuredPath);
  try {
    fs.mkdirSync(resolvedPath, { recursive: true });
    fs.accessSync(resolvedPath, fs.constants.R_OK | fs.constants.W_OK);
  } catch (error) {
    throw new Error(`BABELPOD_DATA_DIR ${resolvedPath} is not usable: ${error.message}`);
  }
  return resolvedPath;
}

// Copy (never move) config and Matter credentials from the legacy directory
// into the data directory, skipping anything the data directory already has.
// Each entry is copied to <name>.partial and renamed into place, so an
// interrupted copy never looks complete; leftovers are removed first.
function migrateLegacyData(legacyDirectory, dataDirectory, log = console) {
  const migrated = [];
  if (path.resolve(legacyDirectory) === path.resolve(dataDirectory)) return migrated;
  for (const entry of LEGACY_ENTRIES) {
    const source = path.join(legacyDirectory, entry);
    const destination = path.join(dataDirectory, entry);
    const partial = destination + PARTIAL_SUFFIX;
    if (fs.existsSync(partial)) {
      fs.rmSync(partial, { recursive: true, force: true });
      log.info(`Removed leftover partial copy ${partial}`);
    }
    if (!fs.existsSync(source) || fs.existsSync(destination)) continue;
    try {
      fs.cpSync(source, partial, { recursive: true });
      syncTree(partial);
      fs.renameSync(partial, destination);
    } catch (error) {
      fs.rmSync(partial, { recursive: true, force: true });
      throw new Error(`could not copy ${source} into data directory ${dataDirectory}: ${error.message}`);
    }
    log.info(`Copied ${source} to ${destination} (the original was left in place)`);
    migrated.push(entry);
  }
  return migrated;
}

// Only our own atomic-write temporary files; anything else in the directory is
// left alone, so this is also safe in the app directory (a git checkout). A file
// carrying this process's pid could be a write in progress and is kept.
function removeStaleTemporaryFiles(dataDirectory, log = console) {
  const removed = [];
  for (const entry of fs.readdirSync(dataDirectory, { withFileTypes: true })) {
    const match = STALE_TEMPORARY_FILE_PATTERN.exec(entry.name);
    if (!entry.isFile() || !match || Number(match[2]) === process.pid) continue;
    fs.rmSync(path.join(dataDirectory, entry.name), { force: true });
    log.info(`Removed stale temporary file ${entry.name}`);
    removed.push(entry.name);
  }
  return removed;
}

module.exports = { prepareDataDirectory, migrateLegacyData, removeStaleTemporaryFiles };
