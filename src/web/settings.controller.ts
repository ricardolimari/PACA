import {
  Body,
  Controller,
  Get,
  Post,
  BadRequestException,
} from '@nestjs/common';
import { SettingsRepository } from '../persistence';

/** Trechos (case-insensitive) que marcam uma chave como sensível. */
const SENSITIVE_KEY_PARTS = [
  'psw',
  'password',
  'senha',
  'secret',
  'token',
  'webhook',
];

export const REDACTED_VALUE = '***';

export function isSensitiveSettingsKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_PARTS.some((part) => lower.includes(part));
}

/**
 * Redige segredos embutidos em valores JSON (ex.: `rpo.<env>` guarda a
 * `tdsPsw` dentro do JSON). Valores que não são objetos JSON passam intactos.
 */
function redactJsonValue(value: string): string {
  const trimmed = value.trim();
  if (!(trimmed.startsWith('{') && trimmed.endsWith('}'))) return value;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return value;
    }
    const obj = parsed as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = { ...obj };
    for (const k of Object.keys(out)) {
      if (isSensitiveSettingsKey(k)) {
        out[k] = REDACTED_VALUE;
        changed = true;
      }
    }
    return changed ? JSON.stringify(out) : value;
  } catch {
    return value;
  }
}

/**
 * Visão segura de todas as settings para o GET: mantém as chaves presentes
 * (frontend não quebra), mas valores sensíveis saem como `"***"` e
 * `auth.secret` nunca sai da resposta.
 */
export function redactSettings(
  all: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(all)) {
    if (key === 'auth.secret') continue;
    out[key] = isSensitiveSettingsKey(key)
      ? REDACTED_VALUE
      : redactJsonValue(value);
  }
  return out;
}

@Controller('api/settings')
export class SettingsController {
  constructor(private readonly settings: SettingsRepository) {}

  @Get()
  all() {
    return redactSettings(this.settings.all());
  }

  @Post()
  set(@Body() body: { key?: string; value?: string }) {
    const key = body.key?.trim();
    if (!key) {
      throw new BadRequestException('Informe "key".');
    }
    const value = body.value ?? '';
    // Write-only para segredos (mesmo padrão do tdsPsw do RPO): vazio ou
    // só-asteriscos (máscara visual `********`) mantém o valor salvo — nunca
    // apaga credencial sem querer (ex.: formulário enviado sem digitar).
    if (
      isSensitiveSettingsKey(key) &&
      (value.trim() === '' || /^\*+$/.test(value.trim()))
    ) {
      return { ok: true, key, kept: true };
    }
    this.settings.set(key, value);
    return { ok: true, key };
  }

  /**
   * Salva a lista de pastas de DBAccess (master + slaves) de uma vez.
   * O primeiro item é o master; consumidores legados (`lastDbaPath`)
   * continuam funcionando apontando para ele.
   */
  @Post('dba-paths')
  setDbaPaths(@Body() body: { paths?: unknown }) {
    const raw = Array.isArray(body?.paths) ? body.paths : [];
    const paths = [
      ...new Set(raw.map((p) => String(p).trim()).filter(Boolean)),
    ];
    if (paths.length) {
      this.settings.set('lastDbaPath', paths[0]);
    }
    this.settings.setArray('lastDbaPaths', paths);
    return { ok: true, paths };
  }

  /**
   * Salva a lista de pastas de TSS (algum cliente tem mais de um) de uma
   * vez. A primeira é a principal; consumidores legados (`lastTssPath`)
   * continuam funcionando apontando para ela.
   */
  @Post('tss-paths')
  setTssPaths(@Body() body: { paths?: unknown }) {
    const raw = Array.isArray(body?.paths) ? body.paths : [];
    const paths = [
      ...new Set(raw.map((p) => String(p).trim()).filter(Boolean)),
    ];
    if (paths.length) {
      this.settings.set('lastTssPath', paths[0]);
    }
    this.settings.setArray('lastTssPaths', paths);
    return { ok: true, paths };
  }
}
