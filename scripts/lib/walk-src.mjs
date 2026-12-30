import { readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function walkSrc(dir, filter) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSrc(full, filter));
    } else if (entry.isFile() && (!filter || filter(entry.name, full))) {
      out.push(full);
    }
  }
  return out.sort();
}

function canonicalEntryPath(filePath) {
  const resolved = resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function isMainEntry(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const entryPath = canonicalEntryPath(argv1);
  const modulePath = canonicalEntryPath(fileURLToPath(metaUrl));
  return process.platform === "win32" ? entryPath.toLowerCase() === modulePath.toLowerCase() : entryPath === modulePath;
}
