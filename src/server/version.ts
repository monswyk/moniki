import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

interface PackageJson {
  name: string;
  version: string;
}

/**
 * Walks up from the module's directory until the moniki package.json is found.
 * Works unchanged in src/ (tsx, vitest) and in the compiled layout dist/server/server/.
 */
function findPackageJson(startDir: string): PackageJson {
  let dir = startDir;
  for (;;) {
    const candidate = join(dir, 'package.json');
    if (existsSync(candidate)) {
      const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as PackageJson;
      if (pkg.name === 'moniki') {
        return pkg;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error('package.json with name "moniki" not found in any parent directory');
    }
    dir = parent;
  }
}

export const version: string = findPackageJson(dirname(fileURLToPath(import.meta.url))).version;

export const commit: string = process.env.MONIKI_COMMIT ?? 'dev';
