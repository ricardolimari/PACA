import {
  existsSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

/** Extensões aceitas como include (texto lido pelo compilador, nunca executável). */
export const INCLUDE_ALLOWED_EXTENSIONS = [
  '.ch',
  '.th',
  '.inc',
  '.h',
  '.prw',
  '.prx',
  '.tlpp',
];

/** Teto por arquivo: includes são texto pequeno; evita upload acidental de algo grande. */
export const INCLUDE_MAX_BYTES = 5 * 1024 * 1024;

export interface IncludeUploadFile {
  /** Nome como veio do navegador (pode trazer caminho em alguns clientes). */
  name: string;
  buffer: Buffer;
}

export interface IncludeUploadResult {
  saved: Array<{ file: string; path: string; bytes: number }>;
  rejected: Array<{ file: string; reason: string }>;
}

/** Só o nome do arquivo: sem separadores, sem "..", sem ":" (stream/drive). */
export function isSafeIncludeName(name: string): boolean {
  if (!name || name.length > 128) return false;
  if (/[\\/:*?"<>|]/.test(name)) return false;
  for (let i = 0; i < name.length; i += 1) {
    if (name.charCodeAt(i) < 32) return false; // caractere de controle
  }
  if (name === '.' || name === '..' || name.startsWith('.')) return false;
  const lower = name.toLowerCase();
  return INCLUDE_ALLOWED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Navegadores antigos mandam o caminho completo; fica só o último trecho. */
function leafName(name: string): string {
  return String(name ?? '')
    .split(/[\\/]/)
    .pop()!
    .trim();
}

function friendlyWriteError(error: unknown, dir: string): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'EACCES' || code === 'EPERM') {
    return `sem permissão para gravar em "${dir}" — o serviço PACA roda como LocalSystem e não escreve em pastas de perfil de usuário (OneDrive, Documentos, Desktop); use uma pasta como C:\\INCLUDES`;
  }
  if (code === 'ENOSPC') return `disco cheio ao gravar em "${dir}"`;
  return `falha ao gravar em "${dir}": ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * Grava no diretório de Includes só os arquivos que o compilador pediu
 * (`expected`), com o nome exato pedido. Regras de segurança:
 * - o nome do arquivo enviado precisa bater (sem diferenciar maiúsculas) com
 *   um include esperado — evita gravar arquivo errado ou fora do que faltou;
 * - nomes e extensões validados (nada de caminho, nada executável);
 * - nunca sobrescreve um include que já existe na pasta;
 * - escrita atômica (temporário + rename).
 * Lança `Error` com mensagem para o operador quando a pasta é inválida.
 */
export function saveIncludeFiles(opts: {
  includesDir: string;
  expected: string[];
  files: IncludeUploadFile[];
}): IncludeUploadResult {
  const dir = String(opts.includesDir ?? '').trim();
  if (!dir) {
    throw new Error(
      'A pasta de Includes não está configurada. Defina-a em Configurações (campo Includes) e tente de novo.',
    );
  }
  let isDir = false;
  try {
    isDir = statSync(dir).isDirectory();
  } catch {
    /* inexistente */
  }
  if (!isDir) {
    throw new Error(
      `A pasta de Includes "${dir}" não existe no servidor. Crie a pasta ou corrija o caminho em Configurações.`,
    );
  }

  const expectedByLower = new Map<string, string>();
  for (const name of opts.expected) {
    // Include pedido com subpasta/caminho não é atendido por gravação plana na
    // raiz de Includes: ignora em vez de gravar no lugar errado.
    const wanted = String(name ?? '').trim();
    if (isSafeIncludeName(wanted)) {
      expectedByLower.set(wanted.toLowerCase(), wanted);
    }
  }

  let existing: Set<string>;
  try {
    existing = new Set(readdirSync(dir).map((n) => n.toLowerCase()));
  } catch (error) {
    throw new Error(friendlyWriteError(error, dir));
  }

  const result: IncludeUploadResult = { saved: [], rejected: [] };
  for (const file of opts.files) {
    const sent = leafName(file.name);
    const target = expectedByLower.get(sent.toLowerCase());
    if (!target) {
      const wanted = [...expectedByLower.values()].join(', ') || '(nenhum)';
      result.rejected.push({
        file: sent || '(sem nome)',
        reason: `o nome não corresponde ao include pedido pelo compilador (esperado: ${wanted})`,
      });
      continue;
    }
    if (file.buffer.length === 0) {
      result.rejected.push({ file: sent, reason: 'arquivo vazio' });
      continue;
    }
    if (file.buffer.length > INCLUDE_MAX_BYTES) {
      result.rejected.push({
        file: sent,
        reason: `maior que o limite de ${INCLUDE_MAX_BYTES / 1024 / 1024} MB para um include`,
      });
      continue;
    }
    if (existing.has(target.toLowerCase())) {
      result.rejected.push({
        file: sent,
        reason: `já existe "${target}" na pasta de Includes — para trocar, substitua o arquivo manualmente no servidor`,
      });
      continue;
    }
    const finalPath = join(dir, target);
    const tmpPath = join(dir, `${target}.paca-tmp-${process.pid}`);
    try {
      writeFileSync(tmpPath, file.buffer);
      renameSync(tmpPath, finalPath);
      existing.add(target.toLowerCase());
      result.saved.push({
        file: target,
        path: finalPath,
        bytes: file.buffer.length,
      });
    } catch (error) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        /* limpeza best-effort */
      }
      result.rejected.push({
        file: sent,
        reason: friendlyWriteError(error, dir),
      });
    }
  }
  return result;
}
