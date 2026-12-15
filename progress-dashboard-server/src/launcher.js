import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import {
  RESTART_EXIT_CODE,
  atomicSymlink,
  compareSemver,
  getLauncherPidPath,
  readPackageVersion,
  readSymlinkTarget,
  readUpgradeState,
  removeLauncherPid,
  writeLauncherPid,
  writeUpgradeState
} from './upgrade.js';

function delay(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function checkHealthOnce(healthUrl, timeoutMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(healthUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    return Boolean(data && (data.status === 'ok' || data.ok === true));
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForChildHealth({ healthUrl, timeoutMs, intervalMs, shouldAbort }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (shouldAbort()) {
      return false;
    }
    const ok = await checkHealthOnce(healthUrl, Math.min(2000, Math.max(300, timeoutMs)));
    if (ok) {
      return true;
    }
    if (shouldAbort()) {
      return false;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(intervalMs, remaining));
  }
  return false;
}

function terminateChild(child, graceMs = 3000) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(killTimer);
      resolve();
    };
    child.once('exit', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore kill error
        }
      }
    }, graceMs);
  });
}

/**
 * Ensure <releasesDir>/current points to a valid release directory, bootstrapping from appRoot if missing.
 */
export function bootstrapReleaseSymlink({ appRoot, releasesDir, entryRelPath = 'src/server.js' }) {
  const resolvedAppRoot = path.resolve(appRoot);
  const resolvedReleasesDir = path.resolve(releasesDir);
  fs.mkdirSync(resolvedReleasesDir, { recursive: true });

  const currentLink = path.join(resolvedReleasesDir, 'current');
  const previousLink = path.join(resolvedReleasesDir, 'previous');
  const appVersion = readPackageVersion(resolvedAppRoot);
  const state = readUpgradeState(resolvedReleasesDir);

  const currentTarget = readSymlinkTarget(currentLink);
  const currentValid = Boolean(currentTarget && fs.existsSync(path.join(currentTarget, entryRelPath)));

  if (!currentValid) {
    atomicSymlink(resolvedAppRoot, currentLink);
    writeUpgradeState(resolvedReleasesDir, {
      ...state,
      image_version: appVersion || state.image_version || '',
      current_version: appVersion || state.current_version || '',
      active_release_dir: resolvedAppRoot
    });
    return { activeDir: resolvedAppRoot, bootstrapped: true };
  }

  const currentVersion = readPackageVersion(currentTarget);
  if (
    appVersion &&
    state.image_version !== appVersion &&
    currentVersion &&
    compareSemver(appVersion, currentVersion) > 0
  ) {
    if (path.resolve(currentTarget) !== path.resolve(resolvedAppRoot)) {
      atomicSymlink(currentTarget, previousLink);
    }
    atomicSymlink(resolvedAppRoot, currentLink);
    writeUpgradeState(resolvedReleasesDir, {
      ...state,
      image_version: appVersion,
      current_version: appVersion,
      previous_version: currentVersion,
      active_release_dir: resolvedAppRoot,
      previous_release_dir: currentTarget
    });
    return { activeDir: resolvedAppRoot, bootstrapped: true };
  }

  if (appVersion && !state.image_version) {
    writeUpgradeState(resolvedReleasesDir, {
      ...state,
      image_version: appVersion
    });
  }

  return { activeDir: currentTarget, bootstrapped: false };
}

/**
 * Start the AgentFlow server supervisor with zero-downtime release switching & health-check auto-rollback.
 */
export async function startLauncher(options = {}) {
  const config = loadConfig(options);
  const appRoot = path.resolve(options.appRoot || process.env.AGENTFLOW_APP_ROOT || config.packageRoot);
  const releasesDir = path.resolve(options.releasesDir || config.serverReleasesDir);
  const entryRelPath = options.entryRelPath || 'src/server.js';
  const healthTimeoutMs = Number(options.healthTimeoutMs) > 0 ? Number(options.healthTimeoutMs) : config.upgradeHealthTimeoutMs;
  const healthIntervalMs = Number(options.healthIntervalMs) > 0 ? Number(options.healthIntervalMs) : 250;
  const crashRestartDelayMs =
    Number.isFinite(Number(options.crashRestartDelayMs)) && Number(options.crashRestartDelayMs) >= 0
      ? Number(options.crashRestartDelayMs)
      : 1000;
  const restartOnCrash = options.restartOnCrash !== false;
  const healthHost =
    !config.host || config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  const healthPath = options.healthPath || '/api/health';
  const healthUrl = `http://${healthHost}:${config.port}${healthPath}`;

  const currentLink = path.join(releasesDir, 'current');
  const previousLink = path.join(releasesDir, 'previous');

  bootstrapReleaseSymlink({ appRoot, releasesDir, entryRelPath });

  const managePidFile =
    options.writePidFile !== undefined
      ? Boolean(options.writePidFile)
      : options.installSignalHandlers !== false;
  const pidFilePath = getLauncherPidPath(releasesDir);
  const cleanupPidFile = () => {
    if (managePidFile) {
      removeLauncherPid(releasesDir, process.pid);
    }
  };
  if (managePidFile) {
    writeLauncherPid(releasesDir, { pid: process.pid, healthUrl });
    process.once('exit', cleanupPidFile);
  }

  let currentChild = null;
  let shuttingDown = false;
  let stopPromise = null;
  let pendingSighupRestart = false;
  let crashCount = 0;

  function resolveActiveDir() {
    const target = readSymlinkTarget(currentLink);
    if (target && fs.existsSync(path.join(target, entryRelPath))) {
      return target;
    }
    return appRoot;
  }

  function buildChildEnv(activeDir) {
    const childEnv = {
      ...process.env,
      ...(options.env || {}),
      AGENTFLOW_LAUNCHER: '1',
      AGENTFLOW_APP_ROOT: appRoot,
      HOST: String(config.host),
      PORT: String(config.port),
      DB_PATH: config.dbPath,
      ARTIFACTS_DIR: config.artifactsDir,
      DOWNLOADS_DIR: config.downloadsDir,
      SERVER_RELEASES_DIR: releasesDir,
      SERVER_BACKUPS_DIR: config.serverBackupsDir
    };
    if (options.publicDir) {
      childEnv.PUBLIC_DIR = path.resolve(options.publicDir);
    } else if (!process.env.PUBLIC_DIR) {
      delete childEnv.PUBLIC_DIR;
    }
    childEnv.AGENTFLOW_ACTIVE_RELEASE_DIR = activeDir;
    return childEnv;
  }

  function performRollback(failedDir, fallbackDir, reason) {
    const prevTarget = readSymlinkTarget(previousLink);
    const candidate =
      prevTarget &&
      path.resolve(prevTarget) !== path.resolve(failedDir) &&
      fs.existsSync(path.join(prevTarget, entryRelPath))
        ? prevTarget
        : fallbackDir &&
            path.resolve(fallbackDir) !== path.resolve(failedDir) &&
            fs.existsSync(path.join(fallbackDir, entryRelPath))
          ? fallbackDir
          : null;

    if (!candidate) {
      console.error(`[launcher] auto-rollback requested (${reason}), but no valid previous release exists`);
      return null;
    }

    const failedVer = readPackageVersion(failedDir) || 'unknown';
    const rollbackVer = readPackageVersion(candidate) || 'unknown';
    atomicSymlink(candidate, currentLink);
    try {
      fs.rmSync(previousLink, { force: true });
    } catch {
      // Ignore previous link cleanup error
    }

    const prevState = readUpgradeState(releasesDir);
    writeUpgradeState(releasesDir, {
      ...prevState,
      current_version: rollbackVer,
      previous_version: failedVer,
      active_release_dir: candidate,
      previous_release_dir: null,
      auto_rollback: true,
      last_upgrade: {
        from_version: failedVer,
        to_version: rollbackVer,
        upgraded_at: new Date().toISOString(),
        source: 'auto-rollback',
        reason,
        release_dir: candidate
      }
    });

    console.warn(
      `[launcher] auto-rolled back from ${failedDir} (v${failedVer}) to ${candidate} (v${rollbackVer}): ${reason}`
    );
    if (typeof options.onRollback === 'function') {
      options.onRollback({ fromDir: failedDir, toDir: candidate, fromVersion: failedVer, toVersion: rollbackVer, reason });
    }
    return candidate;
  }

  function spawnReleaseChild({ verifyUpgrade = false, rollbackFromDir = null } = {}) {
    if (shuttingDown) return;
    const activeDir = resolveActiveDir();
    const entryScript = path.join(activeDir, entryRelPath);
    const childEnv = buildChildEnv(activeDir);

    const child = spawn(process.execPath, ['--no-warnings', entryScript], {
      cwd: activeDir,
      env: childEnv,
      stdio: options.stdio || 'inherit'
    });
    currentChild = child;

    let childExited = false;
    let verificationDone = !verifyUpgrade;
    let handledFailure = false;

    const triggerRollbackOnce = async (reason) => {
      if (handledFailure || shuttingDown) return;
      handledFailure = true;
      verificationDone = true;
      await terminateChild(child, 2000);
      const restored = performRollback(activeDir, rollbackFromDir, reason);
      if (restored && !shuttingDown) {
        await delay(100);
        spawnReleaseChild({ verifyUpgrade: false });
      }
    };

    child.once('exit', async (code, signal) => {
      childExited = true;
      if (currentChild === child) {
        currentChild = null;
      }
      if (shuttingDown || handledFailure) {
        return;
      }

      if (!verificationDone) {
        await triggerRollbackOnce(`new release exited prematurely (code=${code}, signal=${signal})`);
        return;
      }

      if (code === RESTART_EXIT_CODE || pendingSighupRestart) {
        pendingSighupRestart = false;
        crashCount = 0;
        await delay(100);
        spawnReleaseChild({ verifyUpgrade: true, rollbackFromDir: activeDir });
        return;
      }

      if (restartOnCrash) {
        crashCount += 1;
        const backoff = Math.min(10000, crashRestartDelayMs * Math.min(crashCount, 5));
        console.warn(`[launcher] child exited (code=${code}, signal=${signal}); restarting in ${backoff}ms`);
        await delay(backoff);
        if (!shuttingDown) {
          spawnReleaseChild({ verifyUpgrade: false });
        }
      }
    });

    if (verifyUpgrade) {
      waitForChildHealth({
        healthUrl,
        timeoutMs: healthTimeoutMs,
        intervalMs: healthIntervalMs,
        shouldAbort: () => shuttingDown || childExited || handledFailure
      }).then(async (healthy) => {
        if (shuttingDown || childExited || handledFailure) return;
        if (healthy) {
          verificationDone = true;
          crashCount = 0;
          if (typeof options.onHealthy === 'function') {
            options.onHealthy({ dir: activeDir, version: readPackageVersion(activeDir) });
          }
        } else {
          await triggerRollbackOnce(`health check timed out after ${healthTimeoutMs}ms at ${healthUrl}`);
        }
      });
    }
  }

  const onSigInt = () => {
    stop().then(() => {
      if (options.exitOnSignal) process.exit(0);
    });
  };
  const onSigTerm = () => {
    stop().then(() => {
      if (options.exitOnSignal) process.exit(0);
    });
  };
  const onSigHup = () => {
    if (shuttingDown || !currentChild) return;
    pendingSighupRestart = true;
    void terminateChild(currentChild, 3000);
  };

  if (options.installSignalHandlers !== false) {
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
    process.on('SIGHUP', onSigHup);
  }

  async function stop() {
    if (stopPromise) return stopPromise;
    shuttingDown = true;
    stopPromise = (async () => {
      try {
        if (options.installSignalHandlers !== false) {
          process.off('SIGINT', onSigInt);
          process.off('SIGTERM', onSigTerm);
          process.off('SIGHUP', onSigHup);
        }
        process.off('exit', cleanupPidFile);
        await terminateChild(currentChild, 4000);
        currentChild = null;
      } finally {
        cleanupPidFile();
      }
    })();
    return stopPromise;
  }

  spawnReleaseChild({ verifyUpgrade: false });

  return {
    appRoot,
    releasesDir,
    pidFilePath,
    healthUrl,
    getActiveDir: resolveActiveDir,
    getChild: () => currentChild,
    reload: onSigHup,
    stop
  };
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  startLauncher({ exitOnSignal: true }).catch((err) => {
    console.error('[launcher] failed to start:', err);
    process.exit(1);
  });
}
