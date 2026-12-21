import { createApp } from './app.js';
import { initDatabase, getDB } from './db/database.js';

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3001;
const DB_PATH = process.env.DB_PATH || 'manohar.sqlite';

console.log(`[Manohar Server] Initializing SQLite database at ${DB_PATH}...`);
initDatabase(DB_PATH);

const app = createApp(DB_PATH);

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[Manohar Server] API server running on http://0.0.0.0:${PORT}`);
  console.log(`[Manohar Server] Health check: http://localhost:${PORT}/api/health`);
});

let shuttingDown = false;
function gracefulShutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Manohar Server] Received ${signal}. Closing HTTP server and checkpointing SQLite WAL...`);
  const forceExitTimer = setTimeout(() => {
    console.error('[Manohar Server] Graceful shutdown timed out after 10s, forcing exit.');
    process.exit(1);
  }, 10_000);
  forceExitTimer.unref();

  server.close(() => {
    try {
      const db = getDB();
      if (DB_PATH !== ':memory:') {
        try {
          db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch (err) {
          console.warn('[Manohar Server] WAL checkpoint warning during shutdown:', err);
        }
      }
      db.close();
      console.log('[Manohar Server] SQLite database closed cleanly.');
    } catch (err) {
      console.error('[Manohar Server] Error closing database:', err);
    } finally {
      clearTimeout(forceExitTimer);
      process.exit(0);
    }
  });
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
