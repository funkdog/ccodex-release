import fs from "node:fs";

export function syncParentDirectory(directory: string, flags = fs.constants.O_RDONLY) {
  // Windows cannot flush the read-only directory handle used here. Callers
  // still flush each file before publishing it by rename or hard link.
  if (process.platform === "win32") return;
  const fd = fs.openSync(directory, flags);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
