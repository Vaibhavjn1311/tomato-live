import { buildApp } from './app';

async function main() {
  const ctx = await buildApp();
  ctx.startWorkers();

  const shutdown = async (signal: string) => {
    ctx.app.log.info(`Received ${signal}, shutting down gracefully...`);
    ctx.stopWorkers();
    await ctx.app.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await ctx.app.listen({ port: ctx.config.port, host: ctx.config.host });
  ctx.app.log.info(
    `Tomato Live listening on http://${ctx.config.host}:${ctx.config.port} (docs: /docs, evalHooks: ${ctx.config.enableEvalHooks})`
  );
}

main().catch((err) => {
  console.error('Failed to start Tomato Live:', err);
  process.exit(1);
});
