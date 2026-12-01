import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AppModule } from './app.module';
import { pacaConfig } from './config/paca.config';
import { isAgentMode } from './agent/agent-mode';
import { OperationLogService } from './logging/operation-log.service';
import { envContextMiddleware } from './persistence/env-context.middleware';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.enableShutdownHooks();
  // Etiqueta de ambiente (X-PACA-Env) disponível para toda a operação da requisição.
  app.use(envContextMiddleware);

  const distStatic = join(__dirname, 'web', 'static');
  const srcStatic = join(__dirname, '..', 'src', 'web', 'static');
  const staticPath = existsSync(distStatic) ? distStatic : srcStatic;
  // Agente não serve o painel: só a API, para o PACA principal.
  if (!isAgentMode()) app.useStaticAssets(staticPath);

  await app.listen(pacaConfig.port, pacaConfig.host);
  // Evita "Failed to fetch" por timeouts implícitos quando o deploy fica minutos em aberto:
  // o endpoint de deploy agora responde rápido (fire-and-forget), mas aumentamos
  // os timeouts do servidor para o caso de outras operações longas (restart, hash, etc).
  try {
    const server: unknown = app.getHttpServer();
    if (
      server &&
      typeof (server as { setTimeout?: unknown }).setTimeout === 'function'
    ) {
      (server as { setTimeout: (t: number) => void }).setTimeout(
        10 * 60 * 1000,
      );

      (server as { keepAliveTimeout: number }).keepAliveTimeout = 65 * 1000;

      (server as { headersTimeout: number }).headersTimeout = 66 * 1000;
    }
    // eslint-disable-next-line no-empty
  } catch {}
  console.log(
    `PACA${isAgentMode() ? ' AGENTE' : ''} ouvindo em http://${pacaConfig.host}:${pacaConfig.port}`,
  );
}

// Falha de boot (porta em uso, banco inacessível...) precisa ficar no paca.log,
// não só no stderr do NSSM.
bootstrap().catch((error: unknown) => {
  const err = error instanceof Error ? error : undefined;
  try {
    new OperationLogService().error(
      'system',
      `Falha no boot :: ${err?.message ?? String(error)}`,
      { stack: err?.stack },
    );
  } catch {
    /* best-effort */
  }
  console.error(error);
  process.exit(1);
});
