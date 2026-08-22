import { Controller, Get } from '@nestjs/common';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

@Controller('api/health')
export class HealthController {
  @Get()
  health() {
    let version = '0.0.1';
    for (const candidate of [
      join(__dirname, '..', 'package.json'),
      join(__dirname, '..', '..', 'package.json'),
    ]) {
      if (existsSync(candidate)) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const pkg = require(candidate) as { version?: string };
          if (pkg.version) {
            version = pkg.version;
            break;
          }
        } catch {
          /* tenta o próximo candidato */
        }
      }
    }
    return {
      status: 'ok',
      app: 'PACA',
      version,
      time: new Date().toISOString(),
    };
  }
}
