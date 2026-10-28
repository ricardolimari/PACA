import { readdir, stat } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { join } from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import { IniFile, type EnvType } from './ini-file';
import { ProtheusEnvironment } from './protheus-environment';
import { ScService } from './sc.service';

const KNOWN_INI_NAMES = ['appserver', 'dbaccess', 'license', 'tss', 'appsrv'];

export type SpecialKind = 'dbaccess' | 'license' | 'tss';

const SPECIAL_INI: Record<
  SpecialKind,
  {
    type: EnvType;
    serviceFallback: string;
    targetIni: string;
  }
> = {
  dbaccess: {
    type: 'dbaccess',
    serviceFallback: 'dbaccess',
    targetIni: 'dbaccess.ini',
  },
  license: {
    type: 'license',
    serviceFallback: 'license',
    targetIni: 'appserver.ini',
  },
  tss: {
    type: 'tss',
    serviceFallback: 'tss',
    targetIni: 'appserver.ini',
  },
};

function inferTypeFromIni(file: IniFile): EnvType {
  const lowerPath = file.path.toLowerCase().replace(/\\/g, '/');

  for (const candidate of [
    { name: 'dbaccess', type: 'dbaccess' },
    { name: 'license', type: 'license' },
    { name: 'tss', type: 'tss' },
    { name: 'rest', type: 'rest' },
    { name: 'portal', type: 'portal' },
  ]) {
    if (lowerPath.includes(candidate.name)) {
      return candidate.type as EnvType;
    }
  }
  return 'appserver';
}

function hasSection(doc: IniFile['document'], name: string): boolean {
  return Object.keys(doc).some((k) => k.toLowerCase() === name.toLowerCase());
}

function hasSectionKey(
  doc: IniFile['document'],
  section: string,
  key: string,
): boolean {
  const secName = Object.keys(doc).find(
    (k) => k.toLowerCase() === section.toLowerCase(),
  );
  if (!secName) return false;
  const sec = doc[secName];
  if (!sec || typeof sec !== 'object') return false;
  return Object.keys(sec).some(
    (k) =>
      k.toLowerCase() === key.toLowerCase() &&
      String((sec as Record<string, unknown>)[k] ?? '').trim() !== '',
  );
}

function inferTypeFromDocument(file: IniFile): EnvType {
  const doc = file.document;
  const hasAppServerMarker =
    hasSection(doc, 'TCP') ||
    hasSection(doc, 'LICENSECLIENT') ||
    hasSectionKey(doc, 'General', 'App_Environment') ||
    hasSectionKey(doc, 'General', 'InstallPath') ||
    (hasSection(doc, 'Service') &&
      file.path.toLowerCase().includes('appserver'));

  // Um appserver.ini normalmente tem [DBAccess] embutido só para configurar a
  // conexão de banco daquele appserver — não significa que o arquivo representa
  // um serviço DBAccess dedicado. Priorize marcadores de AppServer.
  if (hasSection(doc, 'DBAccess') && !hasAppServerMarker) {
    return 'dbaccess';
  }
  const hasLicense = hasSection(doc, 'License') || hasSection(doc, 'LSD');
  if (hasLicense && !hasAppServerMarker) {
    return 'license';
  }
  return 'appserver';
}

@Injectable()
export class ProtheusDiscoveryService {
  private readonly logger = new Logger(ProtheusDiscoveryService.name);

  constructor(private readonly sc: ScService) {}

  async discoverFolder(
    binPath: string,
    preWalkedIniFiles?: string[],
  ): Promise<ProtheusEnvironment[]> {
    this.logger.log(`Escaneando pasta bin: "${binPath}"`);

    // Varre todos os níveis de profundidade à procura de arquivos .ini
    // (ou reaproveita a lista de quem já varreu — evita walk duplo da árvore)
    let iniFiles: string[];
    if (preWalkedIniFiles) {
      iniFiles = preWalkedIniFiles;
    } else {
      try {
        iniFiles = await this.walkForIniFiles(binPath);
      } catch (error) {
        this.logger.warn(
          `Falha ao ler a pasta "${binPath}": ${String(error)}. ` +
            `Verifique se o caminho existe e se o serviço tem acesso a ele.`,
        );
        return [];
      }
    }

    this.logger.log(
      `Pasta "${binPath}" varrida (recursiva): ${iniFiles.length} arquivo(s) .ini encontrado(s).`,
    );

    if (iniFiles.length === 0) {
      this.logger.warn(
        `Nenhum arquivo .ini encontrado, mesmo em subpastas, em "${binPath}".`,
      );
      return [];
    }

    const environments: ProtheusEnvironment[] = [];
    const seen = new Set<string>();
    const usedNames = new Set<string>();

    for (const iniPath of iniFiles) {
      let file: IniFile;
      try {
        file = await IniFile.read(iniPath);
      } catch (error) {
        this.logger.warn(`Falha ao ler "${iniPath}": ${String(error)}`);
        continue;
      }

      const type = inferTypeFromDocument(file);
      const hasServiceInfo = file.hasService();

      const fileName = iniPath.split(/[\\/]/).pop()?.toLowerCase() ?? '';
      if (
        !hasServiceInfo &&
        !KNOWN_INI_NAMES.includes(fileName.replace('.ini', ''))
      ) {
        this.logger.debug(
          `Ignorando "${iniPath}": sem seção [Service]/SERVICE_NAME e nome fora da lista conhecida.`,
        );
        continue;
      }

      // Nome do serviço: tenta o INI primeiro (trim + normaliza); se não
      // existir no Windows, resolve pelo caminho do executável na pasta do INI
      // (evita "appserver" genérico que colapsaria vários AppServers num só).
      // Motivo do fallback ser crítico: alguns .ini têm Name com espaços a mais,
      // DisplayName copiado no campo Name, ou BOM que quebrou o parse.
      // Prioridade: [Service] Name/DisplayName, fallback SERVICE_NAME/SERVICE_DISPLAY_NAME em qualquer seção.
      const rawServiceName = file.getServiceName();
      let serviceName =
        (rawServiceName ?? '').trim() || fileName.replace('.ini', '');
      let query = await this.sc.query(serviceName);
      if (!query.found) {
        const folderForResolve = iniPath.split(/[\\/]/).slice(0, -1).join('\\');
        this.logger.debug(
          `sc query não encontrou "${serviceName}" para "${iniPath}", tentando resolveServiceByPath("${folderForResolve}")...`,
        );
        const resolved = await this.sc.resolveServiceByPath(folderForResolve);
        if (resolved) {
          this.logger.log(
            `Fallback por caminho: "${serviceName}" -> "${resolved}" para "${iniPath}"`,
          );
          serviceName = resolved;
          query = await this.sc.query(resolved);
        } else {
          this.logger.debug(
            `resolveServiceByPath não encontrou serviço para "${folderForResolve}" (ini: "${iniPath}", Name no ini: "${rawServiceName ?? ''}")`,
          );
        }
      }

      // Dedup: serviços resolvidos colapsam pelo nome; os demais ficam
      // distintos pelo caminho do INI (cada AppServer sem [Service] Name
      // continua aparecendo como ambiente separado).
      const dedupKey = query.found ? serviceName : iniPath;
      if (seen.has(dedupKey)) {
        continue;
      }
      seen.add(dedupKey);

      let uniqueName = serviceName;
      if (!query.found) {
        let n = 2;
        while (usedNames.has(uniqueName)) {
          uniqueName = `${serviceName} (${n++})`;
        }
      }
      usedNames.add(uniqueName);
      serviceName = uniqueName;

      const displayName = file.getServiceDisplayName();
      const environment = new ProtheusEnvironment({
        iniPath,
        serviceName,
        serviceDisplayName: displayName,
        type: type === 'appserver' ? inferTypeFromIni(file) : type,
        config: file.document,
      });

      environment.setState(query.state, query.found);
      environments.push(environment);
      this.logger.log(
        `Ambiente identificado: serviço="${serviceName}" tipo=${environment.type} estado=${query.state}`,
      );
    }

    this.logger.log(
      `Varredura de "${binPath}" concluída: ${environments.length} ambiente(s).`,
    );
    return environments;
  }

  /**
   * Descobre o serviço de um componente especial (DBAccess, License ou TSS)
   * a partir da pasta raiz do componente.
   */
  async discoverSpecial(
    kind: SpecialKind,
    rootPath: string,
  ): Promise<ProtheusEnvironment | null> {
    const spec = SPECIAL_INI[kind];
    const iniPath = await this.findIniRecursive(rootPath, spec.targetIni);
    if (!iniPath) {
      this.logger.warn(
        `Nenhum ${kind} reconhecido em "${rootPath}" (procurado "${spec.targetIni}" em todos os níveis).`,
      );
      return null;
    }

    let file: IniFile;
    try {
      file = await IniFile.read(iniPath);
    } catch (error) {
      this.logger.warn(`Falha ao ler "${iniPath}": ${String(error)}`);
      return null;
    }

    let serviceName =
      (file.getServiceName() ?? '').trim() || spec.serviceFallback;
    let query = await this.sc.query(serviceName);
    if (!query.found) {
      const resolved = await this.sc.resolveServiceByPath(
        iniPath.split(/[\\/]/).slice(0, -1).join('\\'),
      );
      if (resolved) {
        serviceName = resolved;
        query = await this.sc.query(resolved);
      }
    }

    const environment = new ProtheusEnvironment({
      iniPath,
      serviceName,
      serviceDisplayName: file.getServiceDisplayName(),
      type: spec.type,
      config: file.document,
      isMiddleware: kind === 'dbaccess',
    });
    environment.setState(query.state, query.found);
    this.logger.log(
      `Componente ${kind} identificado: serviço="${serviceName}" (${kind === 'dbaccess' ? 'middleware DBAccess' : kind}) estado=${query.state}`,
    );
    return environment;
  }

  /**
   * Retorna a quantidade de arquivos .ini encontrados na árvore (todos os níveis).
   */
  async countIniFiles(dir: string): Promise<number> {
    const files = await this.walkForIniFiles(dir);
    return files.length;
  }

  /**
   * Lista os caminhos completos dos arquivos .ini na árvore (todos os
   * níveis, ordenados). Reaproveitado pelo editor de .ini.
   */
  async listIniFiles(dir: string): Promise<string[]> {
    return this.walkForIniFiles(dir);
  }

  /**
   * Procura o primeiro arquivo .ini com o nome informado em todos os níveis
   * de profundidade da árvore (ex.: achar "appserver.ini" mesmo quando está em
   * BIN\APPSERVER\appserver.ini).
   *
   * Fast-path: testa o próprio `<dir>\<target>` antes de varrer a árvore —
   * no caso comum (appserver.ini na raiz da pasta) evita o walk inteiro.
   * Usa readdir({withFileTypes:true}) em vez de stat() por entrada: em
   * servidores reais (ex.: TSS em disco lento) o stat-entry-a-entry custava
   * 20-50s por pasta; com dirents o walk é uma ordem de grandeza mais rápido.
   */
  private async findIniRecursive(
    dir: string,
    targetName: string,
  ): Promise<string | undefined> {
    const target = targetName.toLowerCase();
    try {
      const direct = await stat(join(dir, targetName));
      if (direct.isFile()) {
        return join(dir, targetName);
      }
    } catch {
      /* não está na raiz: segue a varredura recursiva */
    }
    const pending = [dir];

    while (pending.length > 0) {
      const current = pending.shift()!;
      let entries: Dirent[];
      try {
        entries = await readdir(current, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        const full = join(current, entry.name);
        try {
          // withFileTypes não segue symlink/junction (o stat antigo seguia):
          // para símbolos (raros) confere o destino — pastas ligadas por
          // junction continuam varridas; o caso comum não paga stat algum.
          if (entry.isSymbolicLink()) {
            const s = await stat(full);
            if (s.isDirectory()) {
              pending.push(full);
            } else if (s.isFile() && entry.name.toLowerCase() === target) {
              return full;
            }
          } else if (entry.isDirectory()) {
            pending.push(full);
          } else if (entry.name.toLowerCase() === target) {
            return full;
          }
        } catch {
          continue;
        }
      }
    }

    return undefined;
  }

  /**
   * Percorre a pasta em todos os níveis de profundidade e retorna os caminhos
   * completos de todos os arquivos .ini encontrados. Usa
   * readdir({withFileTypes:true}) para não stat() cada entrada (ver
   * findIniRecursive — diferença de segundos para dezenas de segundos em
   * discos lentos de cliente).
   */
  private async walkForIniFiles(dir: string): Promise<string[]> {
    const results: string[] = [];
    const pending = [dir];

    while (pending.length > 0) {
      const current = pending.pop()!;
      let entries: Dirent[];
      try {
        entries = await readdir(current, { withFileTypes: true });
      } catch {
        // sem permissão ou não acessível: pula
        continue;
      }

      for (const entry of entries) {
        const full = join(current, entry.name);
        try {
          // Symlink/junction: withFileTypes não segue (ver findIniRecursive)
          if (entry.isSymbolicLink()) {
            const s = await stat(full);
            if (s.isDirectory()) {
              pending.push(full);
            } else if (
              s.isFile() &&
              entry.name.toLowerCase().endsWith('.ini')
            ) {
              results.push(full);
            }
          } else if (entry.isDirectory()) {
            pending.push(full);
          } else if (entry.name.toLowerCase().endsWith('.ini')) {
            results.push(full);
          }
        } catch {
          continue;
        }
      }
    }

    // Ordena por caminho para resultado estável
    return results.sort();
  }
}
