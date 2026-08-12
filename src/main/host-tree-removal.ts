// Why: every recursive host delete Orca performs (worktrees, terminal history, quarantined recovery
// generations) hits the same transient stickiness — AV/indexers/late handle releases surface
// EBUSY/ENOTEMPTY/EPERM on a tree Node just emptied. Windows is the most common case, but macOS
// .app bundles and resource forks also surface ENOTEMPTY after a recursive rm. One helper so no
// call site forgets the retries.

import type { RmOptions } from 'node:fs'
import { rm } from 'node:fs/promises'
import { win32 } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const WINDOWS_REMOVE_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000]
const WINDOWS_RM_MAX_RETRIES = 8
const WINDOWS_RM_RETRY_DELAY_MS = 150
// Why: macOS .app bundles can surface transient ENOTEMPTY during recursive rm;
// a single short retry is enough since the condition resolves on the next pass.
const POSIX_RETRY_DELAYS_MS = [500]

export function toHostRemovalPath(targetPath: string): string {
  // Why: Git for Windows can fail long recursive deletes even after Orca has
  // proven the worktree target; Node's host deletion should use Win32 long paths.
  return process.platform === 'win32' ? win32.toNamespacedPath(targetPath) : targetPath
}

function getHostRemovalOptions(): RmOptions {
  const base = { recursive: true, force: true }
  if (process.platform !== 'win32') {
    return base
  }
  return {
    ...base,
    // Why: large Windows trees commonly surface transient ENOTEMPTY/EPERM while
    // Node walks and removes nested directories.
    maxRetries: WINDOWS_RM_MAX_RETRIES,
    retryDelay: WINDOWS_RM_RETRY_DELAY_MS
  }
}

function isTransientRemovalError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false
  }
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined
  // Why: ENOTEMPTY is transient on all platforms — macOS .app bundles, Linux bind mounts,
  // Windows AV/indexer hold-ups all self-resolve within a retry window.
  if (code && ['EBUSY', 'ENOTEMPTY', 'EPERM'].includes(code)) {
    return true
  }
  const message = 'message' in error && typeof error.message === 'string' ? error.message : ''
  return /directory not empty|resource busy|operation not permitted/i.test(message)
}

function getRetryDelays(): number[] {
  if (process.platform === 'win32') {
    return WINDOWS_REMOVE_RETRY_DELAYS_MS
  }
  return POSIX_RETRY_DELAYS_MS
}

/** Recursively remove a host directory tree, retrying the transient failures on all platforms. */
export async function removeHostTree(targetPath: string): Promise<void> {
  const removalPath = toHostRemovalPath(targetPath)
  const retryDelays = getRetryDelays()
  const rmOptions = getHostRemovalOptions()
  let attempt = 0

  while (true) {
    try {
      await rm(removalPath, rmOptions)
      return
    } catch (error) {
      if (attempt >= retryDelays.length || !isTransientRemovalError(error)) {
        throw error
      }
      await delay(retryDelays[attempt])
      attempt += 1
    }
  }
}
