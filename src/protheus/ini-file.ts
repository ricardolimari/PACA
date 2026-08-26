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
    const text = iconv.decode(buffer, 'cp1252');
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
}
