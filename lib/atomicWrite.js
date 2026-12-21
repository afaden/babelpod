/*
  Crash-safe file replacement. Writes to a temporary file in the same
  directory, fsyncs it, renames it over the target, then fsyncs the directory,
  so a power cut leaves either the complete old file or the complete new one.
*/

const fs = require('fs');
const path = require('path');

// The files are created with owner-only access: the config holds the plug pairing code.
function writeFileAtomically(targetPath, contents, log = console) {
  const directory = path.dirname(targetPath);
  const temporaryPath = path.join(directory, `.${path.basename(targetPath)}.${process.pid}.tmp`);
  let temporaryFileDescriptor;
  try {
    temporaryFileDescriptor = fs.openSync(temporaryPath, 'w', 0o600);
    fs.writeFileSync(temporaryFileDescriptor, contents);
    fs.fsyncSync(temporaryFileDescriptor);
    fs.closeSync(temporaryFileDescriptor);
    temporaryFileDescriptor = undefined;
    fs.renameSync(temporaryPath, targetPath);
  } catch (error) {
    if (temporaryFileDescriptor !== undefined) fs.closeSync(temporaryFileDescriptor);
    fs.rmSync(temporaryPath, { force: true });
    throw error;
  }
  // The rename already replaced the file. A failure to flush the directory entry
  // only weakens durability across a power cut, so it must not read as a failed write.
  try {
    const directoryFileDescriptor = fs.openSync(directory, 'r');
    try {
      fs.fsyncSync(directoryFileDescriptor);
    } finally {
      fs.closeSync(directoryFileDescriptor);
    }
  } catch (error) {
    log.warn(`Could not sync directory ${directory} after writing ${path.basename(targetPath)}: ${error.message}`);
  }
}

module.exports = { writeFileAtomically };
