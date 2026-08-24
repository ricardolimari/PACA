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
  console.log(`PACA ouvindo em http://${pacaConfig.host}:${pacaConfig.port}`);
}

void bootstrap();
