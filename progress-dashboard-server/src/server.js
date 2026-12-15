import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { createApiHandler } from './api.js';

/**
 * Create and start the HTTP + MCP server.
 */
export function startServer(overrides = {}) {
  const config = loadConfig(overrides);
  const repo = openDatabase(config.dbPath, { artifactsDir: config.artifactsDir });
  const adminInit = config.authEnabled
    ? repo.ensureDefaultAdmin({
        username: config.adminUsername,
        password: config.adminPassword,
        isDefaultPassword: config.adminPasswordIsDefault
      })
    : { created: false, username: null };
  const handler = createApiHandler({ config, repo });
  const server = http.createServer(handler);

  return new Promise((resolve, reject) => {
    server.once('error', (err) => {
      try {
        repo.close();
      } catch {
        // Ignore close error
      }
      reject(err);
    });

    server.listen(config.port, config.host, () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : config.port;
      const boundHost = typeof addr === 'object' && addr ? addr.address : config.host;
      resolve({
        server,
        repo,
        config: { ...config, port: boundPort, host: boundHost },
        adminInit,
        url: `http://${boundHost}:${boundPort}`,
        async stop() {
          server.closeIdleConnections?.();
          await new Promise((res) => server.close(res));
          repo.close();
        }
      });
    });
  });
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  startServer()
    .then((instance) => {
      console.log(
        `[progress-dashboard-server] listening on ${instance.url} (db: ${instance.config.dbPath}, mcp: ${instance.url}/mcp, auth: ${instance.config.authEnabled ? 'enabled' : 'disabled'})`
      );
      if (instance.adminInit?.created) {
        const hint = instance.config.adminPasswordIsDefault
          ? ' (default password active, please change after first login)'
          : '';
        console.log(
          `[progress-dashboard-server] initialized admin account: ${instance.adminInit.username}${hint}`
        );
      }

      const shutdown = async () => {
        console.log('[progress-dashboard-server] shutting down...');
        await instance.stop();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('[progress-dashboard-server] failed to start:', err);
      process.exit(1);
    });
}
