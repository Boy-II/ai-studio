import { fileURLToPath } from 'node:url';
import { createApi, createHttpServer } from './app.ts';

const port = Number(process.env.PORT ?? 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error(`Invalid PORT: ${process.env.PORT}`);
}
const host = process.env.HOST ?? '127.0.0.1';
const defaultDbPath = fileURLToPath(new URL('../data/ai-studio.db', import.meta.url));
const dbPath = process.env.AI_STUDIO_DB_PATH ?? defaultDbPath;

const api = createApi({ dbPath });
const server = createHttpServer(api);

server.listen(port, host, () => {
  console.log(`AI Studio P0 core API listening on http://${host}:${port} (db: ${dbPath})`);
});

function shutdown(signal: string): void {
  console.log(`Received ${signal}, shutting down.`);
  server.close(() => {
    api.close();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
