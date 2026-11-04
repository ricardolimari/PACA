import { execFile } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import * as os from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { Injectable, Optional } from '@nestjs/common';
import AdmZip from 'adm-zip';
import * as si from 'systeminformation';
import { pacaConfig } from '../config/paca.config';
import {
  OperationLogService,
  isSensitiveLogKey,
  redactLogText,
  redactLogValue,
} from '../logging/operation-log.service';
import { AuditLogService } from '../persistence/audit-log.service';
import { ScheduleRepository } from '../persistence/schedule.repository';
import { SettingsRepository } from '../persistence/settings.repository';
import { decodeIniBuffer } from '../protheus/ini-io';
import { IniEditService } from '../protheus/ini-edit.service';
import { collectDiskUsage } from '../protheus/disk-retention';

const execFileAsync = promisify(execFile);

/** Últimas N linhas de auditoria incluídas no pacote. */
export const SUPPORT_AUDIT_ROWS = 500;
/** Teto de bytes lidos do fim de cada log "solto" (NSSM, logs de operação). */
export const SUPPORT_TAIL_BYTES = 2 * 1024 * 1024;
/** Quantos logs mais recentes de cada pasta de log de operação entram. */
const SUPPORT_OPLOG_FILES_PER_DIR = 5;
/**
 * Pastas de log de operações longas em `dataDir`. Deploy/compilação/defrag
 * gravam em `<pasta>/<ambiente>/<carimbo>.log`; clones e dicionário usam a
 * mesma convenção — por isso a coleta desce um nível.
 */
const SUPPORT_OPLOG_DIRS = [
  'rpo-logs',
  'compile-logs',
  'defrag-logs',
  'dictionary-logs',
  'dbclone-logs',
  'pgclone-logs',
  'oracleclone-logs',
];

/**
 * Arquivos de log mais recentes de uma pasta de operação: os da própria pasta
 * e os de cada subpasta (um nível, = ambiente), no máximo `perDir` por pasta,
 * do mais novo para o mais antigo. Caminho relativo com `/`.
 */
export function collectRecentLogFiles(
  root: string,
  perDir = SUPPORT_OPLOG_FILES_PER_DIR,
): Array<{ rel: string; full: string }> {
  const out: Array<{ rel: string; full: string }> = [];
  const newestIn = (dir: string, relPrefix: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    const files: Array<{ name: string; mtime: number }> = [];
    for (const name of entries) {
      try {
        const st = statSync(join(dir, name));
        if (st.isFile()) files.push({ name, mtime: st.mtimeMs });
      } catch {
        /* arquivo sumiu entre readdir e stat */
      }
    }
    files
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, perDir)
      .forEach((f) =>
        out.push({ rel: `${relPrefix}${f.name}`, full: join(dir, f.name) }),
      );
  };
  newestIn(root, '');
  let subs: string[] = [];
  try {
    subs = readdirSync(root).filter((n) => {
      try {
        return statSync(join(root, n)).isDirectory();
      } catch {
        return false;
      }
    });
  } catch {
    /* pasta inexistente */
  }
  for (const sub of subs) newestIn(join(root, sub), `${sub}/`);
  return out;
}

/**
 * Redige os valores sensíveis de um `.ini` linha a linha (`chave=valor`).
 * Mais preciso que a redação de texto livre: preserva o resto do arquivo
 * (é o que permite diagnosticar INI "estranho" de cliente) e cobre senhas
 * com espaços. Chave sensível = mesma regra do log operacional.
 */
export function redactIniText(text: string): string {
  return text
    .split(/(\r?\n)/)
    .map((line) => {
      const eq = line.indexOf('=');
      if (eq <= 0 || line.trimStart().startsWith(';')) return line;
      const key = line.slice(0, eq).trim();
      if (!isSensitiveLogKey(key)) return line;
      return `${line.slice(0, eq + 1)}***`;
    })
    .join('');
}

/** Lê no máximo `maxBytes` do fim do arquivo (UTF-8, tolerante a corte). */
export function readTail(path: string, maxBytes = SUPPORT_TAIL_BYTES): string {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const text = buffer.toString('utf-8');
    return size > maxBytes
      ? `[... início omitido: arquivo tem ${size} bytes, mostrando os últimos ${maxBytes} ...]\n${text}`
      : text;
  } finally {
    closeSync(fd);
  }
}

function pacaVersion(): string {
  for (const candidate of [
    join(__dirname, '..', 'package.json'),
    join(__dirname, '..', '..', 'package.json'),
  ]) {
    try {
      if (existsSync(candidate)) {
        const pkg = JSON.parse(
          readFileSync(candidate, { encoding: 'utf-8' }),
        ) as { version?: string };
        if (pkg.version) return pkg.version;
      }
    } catch {
      /* tenta o próximo */
    }
  }
  return 'desconhecida';
}

async function run(
  file: string,
  args: string[],
): Promise<{ ok: boolean; output: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      timeout: 15_000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, output: `${stdout}${stderr ? `\n${stderr}` : ''}` };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      output: `FALHOU: ${e.message ?? String(error)}\n${e.stdout ?? ''}\n${e.stderr ?? ''}`,
    };
  }
}

/**
 * Pacote de diagnóstico para suporte: um `.zip` com tudo que costuma
 * explicar um erro no servidor do cliente (logs, auditoria, ambiente, INIs),
 * com segredos redigidos. Cada seção é best-effort — uma falha vira texto
 * dentro do próprio pacote em vez de impedir a geração.
 */
@Injectable()
export class SupportBundleService {
  constructor(
    private readonly audit: AuditLogService,
    private readonly schedules: ScheduleRepository,
    private readonly settings: SettingsRepository,
    private readonly iniEdit: IniEditService,
    @Optional() private readonly oplog?: OperationLogService,
  ) {}

  async build(actor: string): Promise<{ filename: string; buffer: Buffer }> {
    const zip = new AdmZip();
    const manifest: Array<{ file: string; note?: string }> = [];
    const add = (name: string, content: string, note?: string): void => {
      zip.addFile(name, Buffer.from(content, 'utf-8'));
      manifest.push({ file: name, note });
    };
    const section = async (
      name: string,
      fn: () => Promise<void> | void,
    ): Promise<void> => {
      try {
        await fn();
      } catch (error) {
        add(
          `erro-${name}.txt`,
          `Falha ao coletar "${name}": ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
        );
      }
    };

    const generatedAt = new Date().toISOString();

    await section('uso-de-disco', () => {
      // quanto o PACA ocupa em cada pasta de dados e quanto resta no disco (quem enche o C:?)
      add(
        'uso-de-disco.json',
        JSON.stringify(collectDiskUsage(pacaConfig.dataDir), null, 2),
      );
      return Promise.resolve();
    });

    await section('sistema', async () => {
      const [osInfo, mem, disks] = await Promise.all([
        si.osInfo(),
        si.mem(),
        si.fsSize(),
      ]);
      add(
        'sistema.json',
        JSON.stringify(
          {
            generatedAt,
            pacaVersion: pacaVersion(),
            node: process.version,
            platform: `${osInfo.platform} ${osInfo.release} ${osInfo.arch}`,
            hostname: os.hostname(),
            serviceUser: os.userInfo().username,
            processUptimeSeconds: Math.floor(process.uptime()),
            cpus: os.cpus().length,
            memoryMB: {
              total: Math.round(mem.total / 1048576),
              free: Math.round(mem.available / 1048576),
            },
            disks: disks.map((d) => ({
              mount: d.mount,
              sizeGB: Math.round(d.size / 1073741824),
              usedPercent: Math.round(d.use * 10) / 10,
            })),
            config: {
              port: pacaConfig.port,
              host: pacaConfig.host,
              dataDir: pacaConfig.dataDir,
              dbPath: pacaConfig.dbPath,
            },
            env: {
              PACA_DATA_DIR: process.env.PACA_DATA_DIR ?? null,
              PACA_PORT: process.env.PACA_PORT ?? null,
              PACA_HOST: process.env.PACA_HOST ?? null,
              PACA_DB_PATH: process.env.PACA_DB_PATH ?? null,
            },
          },
          null,
          2,
        ),
      );
    });

    await section('servicos', async () => {
      const sc = pacaConfig.scExecutable;
      const parts: string[] = [];
      for (const args of [
        ['query', 'PACA'],
        ['qc', 'PACA'],
      ]) {
        const r = await run(sc, args);
        parts.push(`> ${sc} ${args.join(' ')}\n${r.output}`);
      }
      const ps = await run('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Get-CimInstance Win32_Service | Where-Object { $_.PathName -match 'appserver|dbaccess|dbmonitor|license|tss|paca|nssm' } | Select-Object Name,State,StartMode,StartName,PathName | Format-List | Out-String -Width 300",
      ]);
      parts.push(`> serviços Protheus/PACA (Win32_Service)\n${ps.output}`);
      add('servicos.txt', redactLogText(parts.join('\n\n')));
    });

    await section('auditoria', () => {
      const rows = this.audit.listFiltered({ limit: SUPPORT_AUDIT_ROWS }).rows;
      add(
        'auditoria.json',
        JSON.stringify(redactLogValue(rows), null, 2),
        `últimas ${SUPPORT_AUDIT_ROWS} entradas`,
      );
    });

    await section('agendamentos', () => {
      add(
        'agendamentos.json',
        JSON.stringify(redactLogValue(this.schedules.list()), null, 2),
      );
    });

    await section('configuracoes', () => {
      add(
        'configuracoes.json',
        JSON.stringify(redactLogValue(this.settings.all()), null, 2),
        'valores sensíveis como ***',
      );
    });

    await section('logs', () => {
      const logPath = this.oplog?.logPath;
      if (logPath) {
        const dir = join(logPath, '..');
        const base = basename(logPath);
        for (const name of readdirSync(dir)) {
          if (name === base || name.startsWith(`${base}.`)) {
            add(
              `logs/${name}`,
              redactLogText(readTail(join(dir, name), 12 * 1024 * 1024)),
            );
          }
        }
      }
      // Logs do NSSM (stdout/stderr do node): <instalação>\logs; este arquivo
      // roda em <instalação>pp\dist\web. Sem rotação em instalações antigas: só o fim.
      const nssmDir = join(__dirname, '..', '..', '..', '..', 'logs');
      for (const name of ['paca.err.log', 'paca.out.log']) {
        const file = join(nssmDir, name);
        if (existsSync(file)) {
          add(`logs/nssm-${name}`, redactLogText(readTail(file)));
        }
      }
      // Logs de operações longas (deploy/compilação de RPO, clone de banco...):
      // é aqui que fica a saída do advpls quando um deploy falha.
      for (const sub of SUPPORT_OPLOG_DIRS) {
        const root = join(pacaConfig.dataDir, sub);
        if (!existsSync(root)) continue;
        for (const f of collectRecentLogFiles(root)) {
          add(`logs/${sub}/${f.rel}`, redactLogText(readTail(f.full)));
        }
      }
    });

    await section('inis', async () => {
      const inis = await this.iniEdit.listKnownInis();
      const index: string[] = [];
      let n = 0;
      for (const path of inis) {
        n += 1;
        const entry = `ini/${String(n).padStart(2, '0')}_${basename(path)}`;
        try {
          const text = decodeIniBuffer(readFileSync(path));
          add(entry, redactIniText(text), 'senhas/tokens como ***');
          index.push(`${entry}  <=  ${path}`);
        } catch (error) {
          index.push(
            `${entry}  <=  ${path}  (ilegível: ${error instanceof Error ? error.message : String(error)})`,
          );
        }
      }
      add(
        'ini/_indice.txt',
        index.length
          ? index.join('\r\n')
          : 'Nenhum .ini conhecido (configure as pastas em Configurações).',
      );
    });

    add(
      'LEIA-ME.txt',
      [
        'Pacote de diagnóstico do PACA',
        `Gerado em: ${generatedAt}`,
        `Gerado por: ${actor}`,
        `Versão do PACA: ${pacaVersion()}`,
        '',
        'Para localizar um erro reportado pelo operador, procure o código',
        '"ERR-XXXXXX" (mostrado na mensagem de erro do painel) em logs/paca.log*.',
        '',
        'Senhas, tokens e segredos foram substituídos por *** nos logs, na',
        'auditoria, nas configurações e nos .ini. Revise antes de enviar se',
        'houver dúvida: nomes de servidor, caminhos e usuários NÃO são mascarados.',
        '',
        'Conteúdo:',
        ...manifest.map((m) => `  - ${m.file}${m.note ? `  (${m.note})` : ''}`),
      ].join('\r\n'),
    );

    const stamp = generatedAt.replace(/[:.]/g, '-').slice(0, 19);
    this.oplog?.info(
      'system',
      `Pacote de diagnóstico gerado por ${actor} (${manifest.length} arquivos)`,
    );
    return {
      filename: `paca-diagnostico-${os.hostname()}-${stamp}.zip`,
      buffer: zip.toBuffer(),
    };
  }
}
