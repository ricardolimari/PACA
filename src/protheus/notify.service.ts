import { Injectable, Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { SettingsRepository } from '../persistence';

export interface NotifyResult {
  ok: boolean;
  channel: string;
  error?: string;
}

@Injectable()
export class NotifyService {
  private readonly logger = new Logger(NotifyService.name);

  constructor(private readonly settings: SettingsRepository) {}

  /**
   * Notifica sucesso/falha de operações agendadas. Sem webhook/comando
   * configurados, apenas registra em log (a auditoria cobre o resto).
   */
  async notify(
    environmentId: string,
    event: string,
    ok: boolean,
    summary: string,
  ): Promise<NotifyResult[]> {
    const results: NotifyResult[] = [];
    const webhook = this.settings.get('notify.webhook')?.trim();
    const command = this.settings.get('notify.command')?.trim();

    if (webhook) {
      results.push(
        await this.sendWebhook(webhook, {
          event,
          environmentId,
          ok,
          summary,
          timestamp: new Date().toISOString(),
        }),
      );
    }
    if (command) {
      results.push(
        await this.runCommand(command, {
          event,
          environmentId,
          ok,
          summary,
        }),
      );
    }
    if (results.length === 0) {
      this.logger.log(
        `[notify] ${event} ${environmentId} ${ok ? 'OK' : 'FALHOU'}: ${summary}`,
      );
      results.push({ ok: true, channel: 'log' });
    }
    return results;
  }

  private async sendWebhook(
    url: string,
    payload: Record<string, unknown>,
  ): Promise<NotifyResult> {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        return {
          ok: false,
          channel: 'webhook',
          error: `HTTP ${response.status}`,
        };
      }
      return { ok: true, channel: 'webhook' };
    } catch (error) {
      return { ok: false, channel: 'webhook', error: String(error) };
    }
  }

  private async runCommand(
    command: string,
    payload: Record<string, unknown>,
  ): Promise<NotifyResult> {
    const args = command
      .split(/\s+/)
      .map((part) =>
        part.replace('{json}', encodeURIComponent(JSON.stringify(payload))),
      );
    const executable = args.shift() ?? '';
    if (!executable) {
      return { ok: false, channel: 'command', error: 'Comando vazio.' };
    }
    try {
      await new Promise<void>((resolve, reject) => {
        execFile(
          executable,
          args,
          { timeout: 60_000, windowsHide: true },
          (error: Error | null) => (error ? reject(error) : resolve()),
        );
      });
      return { ok: true, channel: 'command' };
    } catch (error) {
      return { ok: false, channel: 'command', error: String(error) };
    }
  }
}
