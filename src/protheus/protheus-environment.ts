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
  }) {
    this.iniPath = environment.iniPath;
    this.binPath = environment.iniPath.split(/[\\/]/).slice(0, -1).join('\\');
    this.config = environment.config;
    this.type = environment.type;
    this.serviceName = environment.serviceName;
    this.serviceDisplayName = environment.serviceDisplayName;
    this.id = this.serviceName;
  }

  type: EnvType;
  serviceName: string;
  serviceDisplayName: string | undefined;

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
    const s = this.config[section];
    if (s && typeof s === 'object') {
      const value = (s as Record<string, unknown>)[key];
      return typeof value === 'string' ? value : undefined;
    }
    return undefined;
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
    };
  }
}
