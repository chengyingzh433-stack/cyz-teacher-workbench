import fs from 'node:fs';
import path from 'node:path';
import { compareSemver } from '../shared/updater-utils';

export interface UpdateCleanupResult {
  removedPaths: string[];
  removedCount: number;
  freedBytes: number;
  pendingLockedCount: number;
  cleanedAt: string;
}

const SEMVER_DIR_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/i;

export function isValidSemverDir(name: string): boolean {
  return SEMVER_DIR_RE.test(name.trim());
}

/**
 * Computes recursive byte size using lstatSync so macOS .app internal symlinks
 * are never followed into loops or double-counted.
 */
export function computePathSize(targetPath: string): number {
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) return 0;
    if (stat.isFile()) return stat.size;
    if (!stat.isDirectory()) return 0;
    let total = 0;
    for (const ent of fs.readdirSync(targetPath, { withFileTypes: true })) {
      total += computePathSize(path.join(targetPath, ent.name));
    }
    return total;
  } catch {
    return 0;
  }
}

function hasOnlyIncompleteArtifacts(dirPath: string): boolean {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isSymbolicLink()) return false;
      if (ent.isDirectory()) {
        if (!hasOnlyIncompleteArtifacts(path.join(dirPath, ent.name))) {
          return false;
        }
      } else if (ent.name === '.DS_Store' || /\.part$/i.test(ent.name)) {
        continue;
      } else {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function pathExists(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Safely removes obsolete installer packages, old staged bundles, apply scripts,
 * interrupted .part files, and leftover macOS .app.cyz-old backups while never
 * touching user Vault data, preferences, keychain config, or login sessions.
 */
export function cleanupUpdateArtifacts(options: {
  userDataDir: string;
  currentVersion: string;
  targetMacAppPath?: string | null;
  keepVersion?: string | null;
}): UpdateCleanupResult {
  const removedPaths: string[] = [];
  let freedBytes = 0;
  let pendingLockedCount = 0;

  const tryRemovePath = (fullPath: string) => {
    const bytes = computePathSize(fullPath);
    try {
      fs.rmSync(fullPath, { recursive: true, force: true });
      removedPaths.push(fullPath);
      freedBytes += bytes;
    } catch {
      pendingLockedCount += 1;
    }
  };

  const updatesRoot = path.join(options.userDataDir, 'updates');
  if (fs.existsSync(updatesRoot)) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(updatesRoot, { withFileTypes: true });
    } catch {
      entries = [];
    }

    for (const entry of entries) {
      if (options.keepVersion && entry.isDirectory() && entry.name === options.keepVersion) {
        continue;
      }

      const fullPath = path.join(updatesRoot, entry.name);
      if (!entry.isDirectory()) {
        tryRemovePath(fullPath);
        continue;
      }

      if (!isValidSemverDir(entry.name)) {
        tryRemovePath(fullPath);
        continue;
      }

      const cmp = compareSemver(entry.name, options.currentVersion);
      if (cmp <= 0) {
        tryRemovePath(fullPath);
        continue;
      }

      if (options.keepVersion || hasOnlyIncompleteArtifacts(fullPath)) {
        tryRemovePath(fullPath);
      }
    }

    try {
      if (fs.existsSync(updatesRoot) && fs.readdirSync(updatesRoot).length === 0) {
        fs.rmSync(updatesRoot, { recursive: true, force: true });
      }
    } catch {
      // Ignore if directory handle is still closing on Windows
    }
  }

  if (options.targetMacAppPath && options.targetMacAppPath.endsWith('.app')) {
    const backupAppPath = `${options.targetMacAppPath}.cyz-old`;
    if (pathExists(backupAppPath)) {
      tryRemovePath(backupAppPath);
    }
  }

  return {
    removedPaths,
    removedCount: removedPaths.length,
    freedBytes,
    pendingLockedCount,
    cleanedAt: new Date().toISOString(),
  };
}

/**
 * Generates the macOS atomic bundle swap shell script that refreshes LaunchServices,
 * deletes the old .app backup + downloaded installer folder, launches the new app,
 * and cleans up the script and empty updates directory.
 */
export function buildMacApplyUpdateScript(): string {
  return [
    '#!/bin/sh',
    'PID="$1"',
    'STAGED="$2"',
    'TARGET="$3"',
    'CLEANUP_DIR="$4"',
    'UPDATES_ROOT="$5"',
    'SCRIPT_PATH="$0"',
    'BACKUP="${TARGET}.cyz-old"',
    'i=0',
    'while kill -0 "$PID" 2>/dev/null && [ "$i" -lt 80 ]; do',
    '  sleep 0.25',
    '  i=$((i + 1))',
    'done',
    'rm -rf "$BACKUP" 2>/dev/null || true',
    'if mv "$TARGET" "$BACKUP"; then',
    '  if mv "$STAGED" "$TARGET"; then',
    '    xattr -cr "$TARGET" 2>/dev/null || true',
    '    /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$TARGET" 2>/dev/null || true',
    '    rm -rf "$BACKUP" 2>/dev/null || true',
    '    rm -rf "$CLEANUP_DIR" 2>/dev/null || true',
    '    open -a "$TARGET"',
    '    rm -f "$SCRIPT_PATH" 2>/dev/null || true',
    '    if [ -n "$UPDATES_ROOT" ]; then rmdir "$UPDATES_ROOT" 2>/dev/null || true; fi',
    '    exit 0',
    '  else',
    '    mv "$BACKUP" "$TARGET" 2>/dev/null || true',
    '    open -a "$TARGET"',
    '    exit 1',
    '  fi',
    'fi',
    'exit 1',
    '',
  ].join('\n');
}
