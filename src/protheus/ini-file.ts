import { readFile } from 'node:fs/promises';
import * as ini from 'ini';
import * as iconv from 'iconv-lite';

export interface IniSection {
  [key: string]: string | undefined;
}

export interface IniDocument {
  [section: string]: IniSection | string | undefined;
}

export interface ScQueryOutput {
  serviceName: string;
  displayName: string;
  state: string;
}

export type ServiceStateEnum =
  | 'RUNNING'
  | 'STOPPED'
  | 'START_PENDING'
  | 'STOP_PENDING'
  | 'PAUSED'
  | 'CONTINUE_PENDING'
  | 'PAUSE_PENDING'
  | 'UNKNOWN';

export type EnvType =
  'appserver' | 'dbaccess' | 'license' | 'tss' | 'rest' | 'portal' | 'unknown';

export interface DiscoveredEnvironment {
  id: string;
  name: string;
  type: EnvType;
  binPath: string;
  iniPath: string;
  serviceName: string;
  serviceDisplayName: string | undefined;
  serviceState: ServiceStateEnum;
  config: IniDocument;
}

export class IniFile {
  readonly path: string;
  private constructor(
    path: string,
    readonly document: IniDocument,
  ) {
    this.path = path;
  }

  static async read(path: string): Promise<IniFile> {
    const buffer = await readFile(path);
    let text: string;
    // Trata BOM UTF-8 (EF BB BF) que alguns editores gravam mesmo em .ini "CP1252":
    // se o arquivo começa com BOM, decodifica como UTF-8 sem o BOM; senão CP1252.
    if (
      buffer.length >= 3 &&
      buffer[0] === 0xef &&
      buffer[1] === 0xbb &&
      buffer[2] === 0xbf
    ) {
      text = buffer.subarray(3).toString('utf8');
    } else {
      text = iconv.decode(buffer, 'cp1252');
      // Quando UTF-8 com BOM foi decodificado como CP1252, vira "ï»¿" no início
      if (text.startsWith('ï»¿')) {
        text = text.slice(3);
      }
    }
    if (text.charCodeAt(0) === 0xfeff) {
      text = text.slice(1);
    }
    return new IniFile(path, ini.parse(text));
  }

  section(name: string): IniSection {
    const lower = name.toLowerCase();
    for (const k of Object.keys(this.document)) {
      if (k.toLowerCase() === lower) {
        const value = this.document[k];
        if (value && typeof value === 'object') return value as IniSection;
      }
    }
    return {};
  }

  get(section: string, key: string): string | undefined {
    const sec = this.section(section);
    const lowerKey = key.toLowerCase();
    for (const k of Object.keys(sec)) {
      if (k.toLowerCase() === lowerKey) return sec[k];
    }
    return undefined;
  }

  /** Busca uma chave em qualquer seção (case-insensitive para seção e chave). */
  getFromAnySection(key: string): string | undefined {
    const lowerKey = key.toLowerCase();
    for (const secName of Object.keys(this.document)) {
      const sec = this.document[secName];
      if (!sec || typeof sec !== 'object') continue;
      for (const k of Object.keys(sec as Record<string, unknown>)) {
        if (k.toLowerCase() === lowerKey) {
          const v = (sec as Record<string, unknown>)[k];
          if (v !== undefined && v !== null) return String(v);
        }
      }
    }
    return undefined;
  }

  private static stripOuterQuotes(value: string): string {
    let v = value.trim();
    if (
      (v.startsWith('"') && v.endsWith('"') && v.length >= 2) ||
      (v.startsWith("'") && v.endsWith("'") && v.length >= 2)
    ) {
      v = v.slice(1, -1).trim();
    }
    return v;
  }

  /** Nome do serviço: prioridade para [Service] Name, fallback SERVICE_NAME em qualquer seção. */
  getServiceName(): string | undefined {
    const direct = this.get('Service', 'Name');
    if (direct !== undefined && direct.trim() !== '') {
      return IniFile.stripOuterQuotes(direct);
    }
    const alt = this.getFromAnySection('SERVICE_NAME');
    if (alt !== undefined && alt.trim() !== '') {
      return IniFile.stripOuterQuotes(alt);
    }
    return undefined;
  }

  /** DisplayName do serviço: prioridade para [Service] DisplayName, fallback SERVICE_DISPLAY_NAME em qualquer seção. */
  getServiceDisplayName(): string | undefined {
    const direct = this.get('Service', 'DisplayName');
    if (direct !== undefined && direct.trim() !== '') {
      return IniFile.stripOuterQuotes(direct);
    }
    const alt = this.getFromAnySection('SERVICE_DISPLAY_NAME');
    if (alt !== undefined && alt.trim() !== '') {
      return IniFile.stripOuterQuotes(alt);
    }
    return undefined;
  }

  hasService(): boolean {
    return this.getServiceName() !== undefined;
  }
}
