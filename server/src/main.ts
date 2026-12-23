import { createApi, createHttpServer } from './app.ts';
import { assertLeastPrivilegeDatabaseRole, requireDatabaseUrl } from './db.ts';
import { parseGovernanceOperatorsFromEnv } from './services/governance.ts';

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: ${process.env.PORT}`);
  }
  const host = process.env.HOST ?? '127.0.0.1';
  const databaseUrl = requireDatabaseUrl(process.env.DATABASE_URL);
  const analysisEndpoints = {
    ...(process.env.AI_STUDIO_LOCAL_ENDPOINT_URL
      ? { local: process.env.AI_STUDIO_LOCAL_ENDPOINT_URL }
      : {}),
    ...(process.env.AI_STUDIO_CLOUD_ENDPOINT_URL
      ? { cloud: process.env.AI_STUDIO_CLOUD_ENDPOINT_URL }
      : {})
  };

  const governanceDatabaseUrl = process.env.AI_STUDIO_APPROVER_DATABASE_URL?.trim() || undefined;
  const governanceOperators = parseGovernanceOperatorsFromEnv(process.env);
  const api = createApi({
    databaseUrl,
    analysisEndpoints,
    governanceDatabaseUrl,
    governanceOperators
  });
  try {
    await assertLeastPrivilegeDatabaseRole(api.pool);
  } catch (error) {
    await api.close().catch(() => undefined);
    throw error;
  }
  const server = createHttpServer(api);

  server.listen(port, host, () => {
    console.log(`AI Studio P0 core API listening on http://${host}:${port} (db: PostgreSQL)`);
  });

  let closing = false;
  function shutdown(signal: string): void {
    if (closing) return;
    closing = true;
    console.log(`Received ${signal}, shutting down.`);
    server.close(() => {
      void api.close().finally(() => process.exit(0));
    });
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
