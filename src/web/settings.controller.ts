import {
  Body,
  Controller,
  Get,
  Headers,
  Post,
  BadRequestException,
} from '@nestjs/common';
import { SettingsRepository } from '../persistence';
import {
  EnvStringField,
  isEnvField,
  NEVER_INHERIT,
  isEnvKey,
} from '../persistence/env-settings';

/** Chaves antigas de valor único que pertencem ao conjunto da etiqueta. */
const ENV_STRING_FIELD_FOR_KEY: Record<string, EnvStringField> = {
  lastBinPath: 'binPath',
  lastLicensePath: 'licensePath',
  lastRpoEnv: 'rpoEnv',
};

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
  all(@Headers('x-paca-env') envHeader?: string) {
    const env = this.settings.envFromHeader(envHeader);
    return redactSettings(
      this.settings.overlayForEnv(this.settings.all(), env),
    );
  }

  /** Conjunto da etiqueta: valor próprio, efetivo (com herança) e herança. */
  @Get('env-set')
  envSet(@Headers('x-paca-env') envHeader?: string) {
    const env = this.settings.envFromHeader(envHeader);
    return {
      env,
      isDefault: env === this.settings.defaultEnv(),
      defaultEnv: this.settings.defaultEnv(),
      effective: this.settings.forEnv(env),
    };
  }

  /** Marca/desmarca "igual a <etiqueta>" para um campo (só etiqueta não padrão). */
  @Post('env-set/inherit')
  envSetInherit(
    @Headers('x-paca-env') envHeader: string | undefined,
    @Body() body: { field?: string; from?: string | null },
  ) {
    const env = this.settings.envFromHeader(envHeader);
    if (env === this.settings.defaultEnv()) {
      throw new BadRequestException(
        'A etiqueta padrão (Produção) é a origem da configuração e não herda de outra.',
      );
    }
    if (!isEnvField(body?.field)) {
      throw new BadRequestException('Informe "field" válido.');
    }
    const from = body.from ?? null;
    if (from !== null && !isEnvKey(from)) {
      throw new BadRequestException('Informe "from" válido (prod, hml, dev).');
    }
    if (NEVER_INHERIT.includes(body.field) && from) {
      throw new BadRequestException(
        'Pasta bin e TSS são sempre próprios de cada ambiente.',
      );
    }
    this.settings.setEnvInherit(env, body.field, from);
    return { ok: true, env, field: body.field, from };
  }

  @Post()
  set(
    @Headers('x-paca-env') envHeader: string | undefined,
    @Body() body: { key?: string; value?: string },
  ) {
    const key = body.key?.trim();
    if (!key) {
      throw new BadRequestException('Informe "key".');
    }
    const value = body.value ?? '';
    // Chaves de pastas/RPO pertencem ao conjunto da etiqueta ativa.
    const env = this.settings.envFromHeader(envHeader);
    const stringField = ENV_STRING_FIELD_FOR_KEY[key];
    if (stringField) {
      this.settings.writeEnvField(env, stringField, value);
      return { ok: true, key, env };
    }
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
  setDbaPaths(
    @Headers('x-paca-env') envHeader: string | undefined,
    @Body() body: { paths?: unknown },
  ) {
    const raw = Array.isArray(body?.paths) ? body.paths : [];
    const paths = [
      ...new Set(raw.map((p) => String(p).trim()).filter(Boolean)),
    ];
    this.settings.writeEnvField(
      this.settings.envFromHeader(envHeader),
      'dbaPaths',
      paths,
    );
    return { ok: true, paths };
  }

  /**
   * Salva a lista de pastas de TSS (algum cliente tem mais de um) de uma
   * vez. A primeira é a principal; consumidores legados (`lastTssPath`)
   * continuam funcionando apontando para ela.
   */
  @Post('tss-paths')
  setTssPaths(
    @Headers('x-paca-env') envHeader: string | undefined,
    @Body() body: { paths?: unknown },
  ) {
    const raw = Array.isArray(body?.paths) ? body.paths : [];
    const paths = [
      ...new Set(raw.map((p) => String(p).trim()).filter(Boolean)),
    ];
    this.settings.writeEnvField(
      this.settings.envFromHeader(envHeader),
      'tssPaths',
      paths,
    );
    return { ok: true, paths };
  }
}
