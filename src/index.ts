import { buildApp } from './server.js';

const PORT = Number(process.env.PORT ?? 4173);
const HOST = process.env.HOST ?? '127.0.0.1';

async function main(): Promise<void> {
  const { app, db } = await buildApp();
  await app.listen({ port: PORT, host: HOST });
  console.log(`[LendGuard] Listening on http://${HOST}:${PORT} (dbMode=${db.mode})`);
}

main().catch((err) => {
  console.error('[LendGuard] Failed to start:', err);
  process.exit(1);
});
