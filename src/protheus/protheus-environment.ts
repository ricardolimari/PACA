import { join } from 'node:path';
import type { EnvType, IniDocument, ServiceStateEnum } from './ini-file';

export type ProtheusServiceKind = 'appserver' | 'dbaccess' | 'license' | 'tss';

export class ProtheusEnvironment {
  readonly id: string;
  readonly iniPath: string;
  readonly binPath: string;
  readonly config: IniDocument;

  private stateValue: ServiceStateEnum = 'UNKNOWN';
  private serviceFound = false;

  constructor(environment: {
    iniPath: string;
    serviceName: string;
    serviceDisplayName: string | undefined;
    type: EnvType;
    config: IniDocument;
    isMiddleware?: boolean;
  }) {
    this.iniPath = environment.iniPath;
    this.binPath = environment.iniPath.split(/[\\/]/).slice(0, -1).join('\\');
    this.config = environment.config;
    this.type = environment.type;
    this.serviceName = environment.serviceName;
    this.serviceDisplayName = environment.serviceDisplayName;
    this.id = this.serviceName;
    this.isMiddleware = environment.isMiddleware ?? false;
  }

  type: EnvType;
  serviceName: string;
  serviceDisplayName: string | undefined;
  isMiddleware: boolean;

  get kind(): ProtheusServiceKind {
    switch (this.type) {
      case 'dbaccess':
        return 'dbaccess';
      case 'license':
        return 'license';
      case 'tss':
        return 'tss';
      default:
        return 'appserver';
    }
  }

  get state(): ServiceStateEnum {
    return this.stateValue;
  }

  get isFound(): boolean {
    return this.serviceFound;
  }

  setState(state: ServiceStateEnum, found: boolean): void {
    this.stateValue = state;
    this.serviceFound = found;
  }

  get configPath(): string {
    return this.iniPath;
  }

  get rpoPath(): string | undefined {
    const rpo =
      this.getConfigValue('RPO', 'Name') || this.getConfigValue('RPO', 'Path');
    if (!rpo) {
      return undefined;
    }
    return this.resolveFromBin(rpo);
  }

  getConfigValue(section: string, key: string): string | undefined {
    const lowerSec = section.toLowerCase();
    const secName = Object.keys(this.config).find(
      (k) => k.toLowerCase() === lowerSec,
    );
    if (!secName) return undefined;
    const s = this.config[secName];
    if (!s || typeof s !== 'object') return undefined;
    const rec = s as Record<string, unknown>;
    const lowerKey = key.toLowerCase();
    const keyName = Object.keys(rec).find((k) => k.toLowerCase() === lowerKey);
    if (!keyName) return undefined;
    const value = rec[keyName];
    return typeof value === 'string' ? value : undefined;
  }

  /**
   * Todas as seções que representam um ambiente Protheus (heurística: possuem SourcePath).
   * Cada seção corresponde a um RPO distinto dentro do mesmo appserver.ini.
   */
  get rpoEnvironments(): Array<{
    name: string;
    sourcePath: string;
    isDefault: boolean;
  }> {
    const result: Array<{
      name: string;
      sourcePath: string;
      isDefault: boolean;
    }> = [];
    const defaultEnv = this.getConfigValue(
      'General',
      'App_Environment',
    )?.trim();
    for (const [sectionName, sectionVal] of Object.entries(this.config)) {
      if (!sectionVal || typeof sectionVal !== 'object') continue;
      const rec = sectionVal as Record<string, unknown>;
      const key = Object.keys(rec).find(
        (k) => k.toLowerCase() === 'sourcepath',
      );
      if (!key) continue;
      const raw = rec[key];
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const isDefault = Boolean(
        defaultEnv && sectionName.toLowerCase() === defaultEnv.toLowerCase(),
      );
      result.push({ name: sectionName, sourcePath: raw.trim(), isDefault });
    }
    // Ordena: default primeiro, depois alfabético
    result.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return result;
  }

  get defaultEnvironmentName(): string | undefined {
    const def = this.getConfigValue('General', 'App_Environment')?.trim();
    if (def)
      return def
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .join(', ');
    const envs = this.rpoEnvironments;
    return envs.length ? envs[0].name : undefined;
  }

  resolveFromBin(relativeOrAbsolute: string): string {
    if (
      /^[a-zA-Z]:[\\/]/.test(relativeOrAbsolute) ||
      relativeOrAbsolute.startsWith('\\\\')
    ) {
      return relativeOrAbsolute;
    }
    return join(this.binPath, relativeOrAbsolute);
  }

  toJSON() {
    return {
      id: this.id,
      type: this.type,
      binPath: this.binPath,
      iniPath: this.iniPath,
      serviceName: this.serviceName,
      serviceDisplayName: this.serviceDisplayName,
      serviceFound: this.serviceFound,
      state: this.stateValue,
      rpoEnvironments: this.rpoEnvironments,
      defaultEnvironment: this.defaultEnvironmentName,
      isMiddleware: this.isMiddleware,
    };
  }
}
