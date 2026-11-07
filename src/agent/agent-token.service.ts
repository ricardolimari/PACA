import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pacaConfig } from '../config/paca.config';
import { SettingsRepository } from '../persistence/settings.repository';
import { isAgentMode } from './agent-mode';

const HASH_KEY = 'agent.tokenHash';
export const AGENT_TOKEN_FILE = 'agent-token.txt';

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Token de pareamento do agente. Gerado no primeiro boot em modo agente: o banco guarda só o hash; o texto
 * fica em `agent-token.txt` (pasta de dados, só SYSTEM e Administradores) para o operador copiar ao PACA
 * principal. Para trocar o token: apague o arquivo e reinicie o serviço (gera outro). `PACA_AGENT_TOKEN` no
 * ambiente do serviço fixa o token e dispensa o arquivo.
 */
@Injectable()
export class AgentTokenService implements OnModuleInit {
  private readonly logger = new Logger(AgentTokenService.name);

  constructor(private readonly settings: SettingsRepository) {}

  onModuleInit(): void {
    if (!isAgentMode()) return;
    try {
      this.ensureToken();
    } catch (error) {
      this.logger.error(
        `Não foi possível preparar o token do agente: ${String(error)}`,
      );
    }
  }

  tokenFilePath(): string {
    return join(pacaConfig.dataDir, AGENT_TOKEN_FILE);
  }

  /** Gera o token se ainda não existe (ou se o arquivo foi apagado para trocar). Devolve se criou. */
  ensureToken(): { created: boolean; file: string } {
    const file = this.tokenFilePath();
    if (process.env.PACA_AGENT_TOKEN?.trim()) {
      return { created: false, file };
    }
    if (this.settings.get(HASH_KEY) && existsSync(file)) {
      return { created: false, file };
    }
    const token = randomBytes(24).toString('hex');
    mkdirSync(pacaConfig.dataDir, { recursive: true });
    writeFileSync(file, token + '\r\n', { encoding: 'utf-8' });
    this.restrictFile(file);
    this.settings.set(HASH_KEY, hashToken(token));
    this.logger.log(
      `Token de pareamento do agente gerado em "${file}". Copie-o para o cadastro do servidor no PACA principal.`,
    );
    return { created: true, file };
  }

  /** Só SYSTEM e Administradores leem o arquivo (SIDs, para valer em qualquer idioma do Windows). */
  private restrictFile(file: string): void {
    if (process.platform !== 'win32') return;
    try {
      execFileSync(
        'icacls.exe',
        [file, '/inheritance:r', '/grant:r', '*S-1-5-18:F', '*S-1-5-32-544:F'],
        { stdio: 'ignore', windowsHide: true, timeout: 15000 },
      );
    } catch (error) {
      this.logger.warn(
        `Não foi possível restringir o acesso a "${file}": ${String(error)}`,
      );
    }
  }

  /** Compara o token recebido (em tempo constante) com o do agente. */
  verify(token: string): boolean {
    const envToken = process.env.PACA_AGENT_TOKEN?.trim();
    const expected = envToken
      ? hashToken(envToken)
      : this.settings.get(HASH_KEY);
    if (!expected || !token) return false;
    const a = Buffer.from(hashToken(token), 'hex');
    const b = Buffer.from(expected, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
