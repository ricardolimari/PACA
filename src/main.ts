import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AppModule } from './app.module';
import { pacaConfig } from './config/paca.config';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.enableShutdownHooks();

  const distStatic = join(__dirname, 'web', 'static');
  const srcStatic = join(__dirname, '..', 'src', 'web', 'static');
  const staticPath = existsSync(distStatic) ? distStatic : srcStatic;
  app.useStaticAssets(staticPath);

  await app.listen(pacaConfig.port, pacaConfig.host);
  // Evita "Failed to fetch" por timeouts implícitos quando o deploy fica minutos em aberto:
  // o endpoint de deploy agora responde rápido (fire-and-forget), mas aumentamos
  // os timeouts do servidor para o caso de outras operações longas (restart, hash, etc).
  try {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
    const server: unknown = app.getHttpServer();
    if (
      server &&
      typeof (server as { setTimeout?: unknown }).setTimeout === 'function'
    ) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
      (server as { setTimeout: (t: number) => void }).setTimeout(10 * 60 * 1000);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      (server as { keepAliveTimeout: number }).keepAliveTimeout = 65 * 1000;
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      (server as { headersTimeout: number }).headersTimeout = 66 * 1000;
    }
    // eslint-disable-next-line no-empty
  } catch {}
  console.log(`PACA ouvindo em http://${pacaConfig.host}:${pacaConfig.port}`);
}

void bootstrap();
