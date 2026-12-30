import fs from 'node:fs';
import path from 'node:path';

export function resolveExistingAncestors(input) {
  let current = path.resolve(input);
  const missing = [];
  while (true) {
    try {
      return path.join(fs.realpathSync.native(current), ...missing.reverse());
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      try {
        fs.lstatSync(current);
        throw new Error('Unresolved existing path component');
      } catch (statError) {
        if (statError.code !== 'ENOENT') throw statError;
      }
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function contains(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export function assertOutsidePublicPath(input, publicDir, label) {
  let lexical, root, canonical, canonicalRoot;
  try {
    lexical = path.resolve(input);
    root = path.resolve(publicDir);
    canonicalRoot = resolveExistingAncestors(root);
    canonical = resolveExistingAncestors(lexical);
  } catch {
    throw new Error(`${label} path could not be safely resolved.`);
  }
  if (contains(root, lexical) || contains(canonicalRoot, canonical)) throw new Error(`${label} must be outside the public directory.`);
}
