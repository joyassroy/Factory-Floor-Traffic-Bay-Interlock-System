import { loadConfig } from './config.js';
import { createInterlockApp } from './app.js';

async function main() {
  const config = loadConfig();
  const ctx = await createInterlockApp(config);

  const server = ctx.app.listen(config.port, config.host, () => {
    console.log(
      `[Factory Interlock API] Listening on http://${config.host}:${config.port} (DB: ${config.sqlitePath})`,
    );
  });

  const shutdown = (signal: string) => {
    console.log(`\n[Factory Interlock API] Received ${signal}; shutting down cleanly...`);
    server.close(() => {
      ctx.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
