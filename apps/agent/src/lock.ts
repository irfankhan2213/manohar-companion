import fs from 'node:fs';
import path from 'node:path';

/**
 * Distinct exit code when another agent instance already holds agent.lock.
 * watchdog.bat recognizes 43 as a clean duplicate-instance exit (no crash count / no rollback).
 */
export const EXIT_CODE_LOCK_CONFLICT = 43;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
}

/**
 * Single-instance lock using an atomically created PID file (`flag: 'wx'`)
 * to prevent concurrent agent daemons from conflicting on TallyPrime.
 */
export function acquireSingleInstanceLock(
  lockFilePath: string,
  onConflict?: (existingPid: number) => void
): () => void {
  const lockDir = path.dirname(lockFilePath);
  if (!fs.existsSync(lockDir)) {
    try {
      fs.mkdirSync(lockDir, { recursive: true });
    } catch {}
  }

  let acquired = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.writeFileSync(lockFilePath, String(process.pid), { flag: 'wx' });
      acquired = true;
      break;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') {
        console.warn(`[Lock] Warning: Could not write lock file (${err?.message || err}). Proceeding.`);
        break;
      }

      let existingPid = NaN;
      try {
        const content = fs.readFileSync(lockFilePath, 'utf8').trim();
        existingPid = parseInt(content, 10);
      } catch (readErr: any) {
        if (readErr?.code === 'ENOENT') {
          continue;
        }
      }

      if (existingPid === process.pid) {
        acquired = true;
        break;
      }

      if (!isNaN(existingPid) && existingPid > 0 && isPidAlive(existingPid)) {
        if (onConflict) {
          onConflict(existingPid);
          return () => {};
        }
        console.error(`\n[Error] Another instance of Tally Agent is already running (PID: ${existingPid})!`);
        console.error('Only one instance may run at a time to prevent TallyPrime sync conflicts.');
        console.error(`If you believe this is in error, delete: ${lockFilePath}\n`);
        process.exit(EXIT_CODE_LOCK_CONFLICT);
      }

      if (!isNaN(existingPid) && existingPid > 0) {
        console.warn(`[Lock] Found stale lock file from inactive PID ${existingPid}. Reclaiming lock.`);
      } else {
        console.warn('[Lock] Found empty/corrupt lock file. Reclaiming lock.');
      }

      try {
        fs.unlinkSync(lockFilePath);
      } catch (unlinkErr: any) {
        if (unlinkErr?.code !== 'ENOENT') {
          // On Windows, antivirus/transient lock may block unlink briefly; overwrite on last attempt
          if (attempt === 2) {
            try {
              fs.writeFileSync(lockFilePath, String(process.pid), { flag: 'w' });
              acquired = true;
            } catch (writeErr: any) {
              console.warn(`[Lock] Warning: Could not reclaim lock file (${writeErr?.message || writeErr}). Proceeding.`);
            }
          }
        }
      }
    }
  }

  let released = false;
  const releaseLock = () => {
    if (released) return;
    released = true;
    process.removeListener('exit', releaseLock);
    if (!acquired) return;
    try {
      if (fs.existsSync(lockFilePath)) {
        const content = fs.readFileSync(lockFilePath, 'utf8').trim();
        if (parseInt(content, 10) === process.pid) {
          fs.unlinkSync(lockFilePath);
        }
      }
    } catch {}
  };

  process.on('exit', releaseLock);
  return releaseLock;
}
