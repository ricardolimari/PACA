import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import * as iconv from 'iconv-lite';
import {
  RpoDeployService,
  normalizeVersionsBase,
  rpoAnchorFolder,
  rpoFolderNameFor,
  rpoVersionPrefix,
  stampNow,
  type RpoConfig,
} from './rpo-deploy.service';
import { ScService } from './sc.service';
import { AuditLogService, SettingsRepository } from '../persistence';
import { NotifyService } from './notify.service';
import { pacaConfig } from '../config/paca.config';
import { runWithEnv } from '../persistence/env-context';

function makeSettings(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    get: (key: string) => map.get(key) ?? null,
    set: (key: string, value: string) => {
      map.set(key, value);
    },
    all: () => Object.fromEntries(map),
  } as unknown as SettingsRepository;
}

const fakeSc = {
  query: () => Promise.resolve({ found: true, state: 'RUNNING' as const }),
  start: () => Promise.resolve({ found: true, state: 'RUNNING' as const }),
  stop: () => Promise.resolve({ found: true, state: 'STOPPED' as const }),
  restart: () => Promise.resolve({ found: true, state: 'RUNNING' as const }),
} as unknown as ScService;

function buildConfigObject(basePath: string) {
  const prodIni = join(basePath, 'prod', 'BIN', 'appserver.ini');
  return {
    compilaService: 'compila',
    compilaIni: join(basePath, 'compila', 'BIN', 'appserver.ini'),
    compilaServer: 'localhost',
    prodServices: ['prodsvc'],
    prodInis: [prodIni],
    iniServices: { [prodIni]: 'prodsvc' },
    advplsPath: join(basePath, 'advpls', 'advpls.exe'),
    advplsArgs: '{script}',
    validateAction: 'patchValidate',
    applyAction: 'patchApply',
    includesDir: join(basePath, 'includes'),
  };
}

function cfgJson(basePath: string): string {
  return JSON.stringify(buildConfigObject(basePath));
}

describe('RpoDeployService', () => {
  let base: string;
  let service: RpoDeployService;
  let audit: { record: jest.Mock };
  let notify: { notify: jest.Mock };
  let settings: ReturnType<typeof makeSettings>;
  const advplsRuns: Array<{ command: string; args: string[] }> = [];
  const scriptsSeen: Buffer[] = [];

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-rpo-test-'));
    const realBase = join(base, 'protheus-test');
    const absCompilaIni = join(realBase, 'compila', 'BIN', 'appserver.ini');
    const absCompilaRpo = join(realBase, 'compila', 'rpo');
    const absProdIni = join(realBase, 'prod', 'BIN', 'appserver.ini');
    const absProdRpo = join(realBase, 'prod', 'rpo');

    mkdirSync(join(realBase, 'compila', 'BIN'), { recursive: true });
    mkdirSync(join(realBase, 'prod', 'BIN'), { recursive: true });
    mkdirSync(absCompilaRpo, { recursive: true });
    mkdirSync(absProdRpo, { recursive: true });
    mkdirSync(join(absProdRpo, 'sub'), { recursive: true });
    writeFileSync(absProdRpo + '\\dominio.rpo', 'RPO-PROD');
    writeFileSync(join(absProdRpo, 'sub', 'lib.dll'), 'LIB-PROD');
    writeFileSync(absCompilaRpo + '\\dominio.rpo', 'RPO-COMPILA-DIVERGENTE');
    writeFileSync(
      absProdIni,
      '; comentário preservado\r\n[General]\r\nBuildKillUsers=1\r\nPort=9002\r\n[ENV1]\r\nSourcePath=' +
        absProdRpo +
        '\r\nRpoCustom=' +
        join(absProdRpo, 'custom.rpo') +
        '\r\n[ENV2]\r\nSourcePath=C:\\outro\\rpo\r\n',
    );
    // [ENV2] exige pasta existente (filtro de pasta inexistente em resolveProd):
    // mesmo conteúdo do RPO de produção para continuarem sincronizados.
    mkdirSync('C:\\outro\\rpo', { recursive: true });
    mkdirSync(join('C:\\outro\\rpo', 'sub'), { recursive: true });
    writeFileSync('C:\\outro\\rpo\\dominio.rpo', 'RPO-PROD');
    writeFileSync(join('C:\\outro\\rpo', 'sub', 'lib.dll'), 'LIB-PROD');
    writeFileSync(
      absCompilaIni,
      '[General]\r\nPort=9001\r\n[TDS]\r\nAllowApplyPatch=*\r\n[ENV1]\r\nSourcePath=' +
        absCompilaRpo +
        '\r\n',
    );
    mkdirSync(join(realBase, 'patch'));

    mkdirSync(join(realBase, 'advpls'), { recursive: true });
    writeFileSync(join(realBase, 'advpls', 'advpls.exe'), 'dummy');

    settings = makeSettings({ 'rpo.ENV1': cfgJson(realBase) });
    audit = { record: jest.fn() };
    notify = { notify: jest.fn().mockResolvedValue([]) };
    service = new RpoDeployService(
      fakeSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');

    advplsRuns.length = 0;
    scriptsSeen.length = 0;
    service.runner = (command, args) => {
      advplsRuns.push({ command, args });
      const scriptPath = args.find((a) => a.endsWith('.ini')) ?? '';
      const bytes = readFileSync(scriptPath);
      scriptsSeen.push(bytes);
      return Promise.resolve({
        exitCode: 0,
        stdout: `[INFO] leu ${bytes.length} bytes\n`,
        stderr: '',
      });
    };
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
    rmSync('C:\\outro\\rpo', { recursive: true, force: true });
  });

  it('check(): serviço do compila parado vira bloqueio próprio, antes de confundir com outras falhas', async () => {
    const stoppedSc = {
      query: () => Promise.resolve({ found: true, state: 'STOPPED' as const }),
    } as unknown as ScService;
    const svc = new RpoDeployService(
      stoppedSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    const check = await svc.check('ENV1');
    expect(check.ok).toBe(false);
    const stopped = check.items.filter(
      (i) =>
        i.level === 'block' &&
        i.message.includes('compila') &&
        i.message.includes('STOPPED'),
    );
    expect(stopped).toHaveLength(1);
    expect(stopped[0].message).toContain('inicie o serviço');

    // Serviço em execução não bloqueia e aparece como item "ok".
    const running = await service.check('ENV1');
    expect(running.ok).toBe(true);
    expect(
      running.items.some(
        (i) => i.level === 'ok' && i.message.includes('em execução'),
      ),
    ).toBe(true);
  });

  it('usa o advpls embarcado quando advplsPath não está configurado', async () => {
    const embedded = service['embeddedAdvplsPath'];
    const realBase = join(base, 'protheus-test');
    mkdirSync(dirname(embedded), { recursive: true });
    writeFileSync(embedded, 'dummy');
    try {
      const cfg: RpoConfig = {
        ...buildConfigObject(realBase),
        advplsPath: '',
        tdsUser: 'admin',
        tdsPsw: 'senha',
        includesDir: '',
      };
      expect(service.resolveAdvplsPath(cfg)).toBe(embedded);

      settings.set(
        'rpo.ENV1',
        cfgJson(realBase).replace(/"advplsPath":"[^"]*"/, '"advplsPath":""'),
      );
      const check = await service.check('ENV1');
      const block = check.items.filter(
        (i) => i.level === 'block' && i.message.includes('advpls'),
      );
      expect(block).toHaveLength(0);
      expect(check.items.some((i) => i.message.includes('embarcado'))).toBe(
        true,
      );

      const result = await service.deploy(
        'ENV1',
        join(realBase, 'patch'),
        'web-ui',
        {
          confirmCloneCompila: true,
        },
      );
      expect(result.ok).toBe(true);
      expect(advplsRuns[0].command).toBe(embedded);
    } finally {
      rmSync(embedded, { force: true });
    }
  });

  it('gera script advpls em CP1252 (sem BOM) e aplica o deploy completo', async () => {
    const result = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );

    expect(result.ok).toBe(true);
    expect(result.folder).toBeDefined();
    expect(result.stamp).toBeDefined();

    // script gravado em CP1252: sem BOM UTF-8 e bytes latinos
    expect(advplsRuns.length).toBe(3);
    expect(scriptsSeen.length).toBe(3);
    for (const bytes of scriptsSeen) {
      expect(bytes[0]).not.toBe(0xef);
      expect(bytes[1]).not.toBe(0xbb);
    }
    // 1º: autenticação prévia (só a seção [authentication]); 2º: validate; 3º: apply
    expect(scriptsSeen[0].toString('latin1')).toContain(
      'action=authentication',
    );
    expect(scriptsSeen[0].toString('latin1')).not.toContain('patchValidate');
    expect(scriptsSeen[1].toString('latin1')).toContain('patchValidate');
    expect(scriptsSeen[2].toString('latin1')).toContain('patchApply');
    // saída verbosa do TDS-CLI habilitada (mesmas mensagens da extensão VS Code)
    for (const bytes of scriptsSeen) {
      expect(bytes.toString('latin1')).toContain('showConsoleOutput=true');
    }

    // compila clonado da produção
    const compilaRpo = join(base, 'protheus-test', 'compila', 'rpo');
    expect(readFileSync(join(compilaRpo, 'dominio.rpo'), 'utf8')).toBe(
      'RPO-PROD',
    );

    // pasta nova criada ao lado do RPO de produção com o conteúdo patchado
    const prodIniPath = join(
      base,
      'protheus-test',
      'prod',
      'BIN',
      'appserver.ini',
    );
    const content = readFileSync(prodIniPath, 'utf8');
    const match = /SourcePath=(.*rpo_\d{4}-\d{2}-\d{2}_\d{4})/i.exec(content);
    expect(match).not.toBeNull();
    const newFolder = match![1];
    expect(existsSync(newFolder)).toBe(true);
    expect(readFileSync(join(newFolder, 'dominio.rpo'), 'utf8')).toBe(
      'RPO-PROD',
    );
    expect(content).toContain('; comentário preservado');
    expect(content).toContain('SourcePath=C:\\outro\\rpo');
    // RpoCustom anda junto com o SourcePath: mesmo diretório, mesmo arquivo
    expect(content).toContain(`RpoCustom=${join(newFolder, 'custom.rpo')}`);
    expect(content).not.toContain(
      join(base, 'protheus-test', 'prod', 'rpo', 'custom.rpo'),
    );

    // manifest gravado
    const manifestPath = join(
      base,
      'data',
      'rpo',
      'ENV1',
      `rpo_${result.stamp}.json`,
    );
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      environmentId: string;
      inis: unknown[];
      buildKillUsers: boolean;
      productionHash: string;
      compilaHashAfter: string;
    };
    expect(manifest.environmentId).toBe('ENV1');
    expect(manifest.inis).toHaveLength(1);
    expect(manifest.buildKillUsers).toBe(true);
    // o runner fake não aplica alteração real: compila fica idêntico à produção
    expect(manifest.productionHash).toBe(manifest.compilaHashAfter);

    // auditoria + notificação
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'Aplicação de patch',
        result: 'success',
      }),
    );
    expect(notify.notify).toHaveBeenCalledWith(
      'ENV1',
      'Aplicação de patch',
      true,
      expect.any(String),
    );
  });

  it('Homologação/Desenvolvimento guardam histórico com a mesma retenção da Produção', () => {
    const retention = (): number =>
      (
        service as unknown as { getRetentionLimit(id: string): number }
      ).getRetentionLimit('ENV1');
    expect(retention()).toBe(10); // sem etiqueta: padrão
    for (const env of ['prod', 'hml', 'dev'] as const) {
      runWithEnv(env, () => expect(retention()).toBe(10));
    }
  });

  it('rollback reaponta o SourcePath para a pasta do manifest e reinicia', async () => {
    const deployed = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    expect(deployed.ok).toBe(true);

    const rolled = await service.rollback('ENV1', deployed.stamp!);

    expect(rolled.ok).toBe(true);
    const prodIniPath = join(
      base,
      'protheus-test',
      'prod',
      'BIN',
      'appserver.ini',
    );
    const content = readFileSync(prodIniPath, 'utf8');
    expect(content).toContain(
      `SourcePath=${join(base, 'protheus-test', 'prod', 'rpo')}`,
    );
    expect(rolled.log).toContain(prodIniPath);
  });

  it('rollback realinha o compila ao principal revertido', async () => {
    const deployed = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    expect(deployed.ok).toBe(true);

    // Simula divergência pós-deploy: compila com conteúdo diferente do principal
    const realBase = join(base, 'protheus-test');
    const compilaRpo = join(realBase, 'compila', 'rpo');
    writeFileSync(
      join(compilaRpo, 'dominio.rpo'),
      'RPO-COMPILA-DIVERGENTE-NOVO',
    );

    const rolled = await service.rollback('ENV1', deployed.stamp!);

    expect(rolled.ok).toBe(true);
    expect(rolled.log).toContain('compila realinhado ao principal revertido');
    // Compila agora espelha o principal revertido (apontado pelo SourcePath)
    const prodContent = readFileSync(
      join(realBase, 'prod', 'BIN', 'appserver.ini'),
      'utf8',
    );
    const srcMatch = /SourcePath=(.*rpo_\d{4}-\d{2}-\d{2}_\d{4})/i.exec(
      prodContent,
    );
    expect(srcMatch).not.toBeNull();
    const principalFolder = srcMatch![1].trim();
    expect(readFileSync(join(compilaRpo, 'dominio.rpo'), 'utf8')).toBe(
      readFileSync(join(principalFolder, 'dominio.rpo'), 'utf8'),
    );
    // Sem confirmação nova: clone-preview não acusaria mais divergência
    const preview = await service.getClonePreview('ENV1');
    expect(preview.needsConfirmation).toBe(false);
  });

  it('falha ao realinhar o compila sinaliza rollback parcial sem corromper o principal', async () => {
    const deployed = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    expect(deployed.ok).toBe(true);

    const realBase = join(base, 'protheus-test');
    const compilaRpo = join(realBase, 'compila', 'rpo');
    writeFileSync(
      join(compilaRpo, 'dominio.rpo'),
      'RPO-COMPILA-DIVERGENTE-NOVO',
    );

    // Força EBUSY só na cópia do compila; demais clones passam normalmente
    const origClone = (
      service as unknown as {
        cloneFolder: (s: string, d: string) => Promise<void>;
      }
    ).cloneFolder.bind(service);
    const cloneSpy = jest
      .spyOn(
        service as unknown as {
          cloneFolder: (s: string, d: string) => Promise<void>;
        },
        'cloneFolder',
      )
      .mockImplementation((src: string, dest: string) => {
        if (dest.toLowerCase() === compilaRpo.toLowerCase()) {
          return Promise.reject(new Error('EBUSY simulado'));
        }
        return origClone(src, dest);
      });

    const rolled = await service.rollback('ENV1', deployed.stamp!);
    cloneSpy.mockRestore();

    expect(rolled.ok).toBe(false);
    expect(rolled.error).toMatch(/parcial/i);
    expect(rolled.error).toMatch(/compila/i);
    expect(rolled.log).toContain('FALHA ao realinhar o compila');
    // Principal intacto: ini continua apontando para a pasta revertida
    const prodContent = readFileSync(
      join(realBase, 'prod', 'BIN', 'appserver.ini'),
      'utf8',
    );
    expect(prodContent).toMatch(/rpo_\d{4}-\d{2}-\d{2}_\d{4}/);
  });

  it('realinhamento anota ambiente-irmão quando o compila divide serviço com a produção', async () => {
    const realBase = join(base, 'protheus-test');
    // Compila no mesmo serviço da produção (ambiente-irmão, mesmo processo)
    settings.set(
      'rpo.ENV1',
      JSON.stringify({
        ...buildConfigObject(realBase),
        compilaService: 'prodsvc',
      }),
    );
    const deployed = await service.deploy(
      'ENV1',
      join(realBase, 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    expect(deployed.ok).toBe(true);

    const compilaRpo = join(realBase, 'compila', 'rpo');
    writeFileSync(
      join(compilaRpo, 'dominio.rpo'),
      'RPO-COMPILA-DIVERGENTE-NOVO',
    );

    const rolled = await service.rollback('ENV1', deployed.stamp!);

    expect(rolled.ok).toBe(true);
    expect(rolled.log).toContain('compila realinhado ao principal revertido');
    expect(rolled.log).toMatch(/ambiente-irmão/);
  });

  it('aborta com patchValidate exit code != 0 sem promover nada', async () => {
    // Falha apenas na validação: autenticação prévia passa (exit 0).
    service.runner = (cmd, args) => {
      const scriptPath = args.find((a) => a.endsWith('.ini')) ?? '';
      const fail = readFileSync(scriptPath)
        .toString('latin1')
        .includes('patchValidate');
      return Promise.resolve({
        exitCode: fail ? 7 : 0,
        stdout: fail ? '[LOG] problema no patch\n' : 'ok',
        stderr: '',
      });
    };

    const result = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('patchValidate');
    const content = readFileSync(
      join(base, 'protheus-test', 'prod', 'BIN', 'appserver.ini'),
      'utf8',
    );
    expect(content).not.toMatch(/rpo_\d/);
  });

  it('usa patchValidate/patchApply quando o patch é um arquivo .ptm (mesmo com ação compile configurada)', async () => {
    // Cenário do usuário: config com validateAction/applyAction = 'compile',
    // mas o patch é um PACOTE DE CORREÇÃO (.ptm). O TDS-CLI exige
    // patchFile= (actions patchValidate/patchApply) — passar o .ptm na ação
    // compile gera "You should use program or programList but not both."
    const patchDir = join(base, 'protheus-test', 'patch-ptm');
    mkdirSync(patchDir, { recursive: true });
    const ptm = join(patchDir, 'PACOTE_DE_CORRECAO_000000_DSERTSS1.ptm');
    writeFileSync(ptm, 'dummy-patch');

    const result = await service.deploy('ENV1', ptm, 'web-ui', {
      confirmCloneCompila: true,
    });

    expect(result.ok).toBe(true);
    expect(scriptsSeen.length).toBe(3);
    const validate = scriptsSeen[1].toString('latin1');
    const apply = scriptsSeen[2].toString('latin1');
    expect(validate).toContain('[patchValidate]');
    expect(validate).toContain('action=patchValidate');
    expect(validate).toContain(`patchFile=${ptm}`);
    expect(validate).toContain('localPatch=True');
    expect(validate).not.toContain('program=');
    expect(validate).not.toContain('programList');
    expect(apply).toContain('[patchApply]');
    expect(apply).toContain('action=patchApply');
    expect(apply).toContain(`patchFile=${ptm}`);
    // continua promovendo: pasta nova + ini reescrito
    const content = readFileSync(
      join(base, 'protheus-test', 'prod', 'BIN', 'appserver.ini'),
      'utf8',
    );
    expect(content).toMatch(/rpo_\d{4}-\d{2}-\d{2}_\d{4}/);
  });

  it('vários .ptm: cada patch é validado e aplicado, na ordem (antes só o primeiro era aplicado)', async () => {
    const patchDir = join(base, 'protheus-test', 'patch-multi');
    mkdirSync(patchDir, { recursive: true });
    const ptms = ['A_dserctr1.ptm', 'B_dsfin.ptm', 'C_dmanmat01.ptm'].map(
      (n) => {
        const f = join(patchDir, n);
        writeFileSync(f, 'dummy-patch');
        return f;
      },
    );

    const result = await service.deploy('ENV1', ptms, 'web-ui', {
      confirmCloneCompila: true,
    });

    expect(result.ok).toBe(true);
    const scripts = scriptsSeen.map((b) => b.toString('latin1'));
    const filesOf = (action: string) =>
      scripts
        .filter((sc) => sc.includes(`action=${action}`))
        .map((sc) => /patchFile=(.+)/.exec(sc)?.[1]?.trim());
    expect(filesOf('patchValidate')).toEqual(ptms);
    expect(filesOf('patchApply')).toEqual(ptms);
  });

  it('vários .ptm: falha de um patch para os seguintes e nada é promovido', async () => {
    const patchDir = join(base, 'protheus-test', 'patch-multi-fail');
    mkdirSync(patchDir, { recursive: true });
    const ptms = ['A_ok.ptm', 'B_ruim.ptm', 'C_nunca.ptm'].map((n) => {
      const f = join(patchDir, n);
      writeFileSync(f, 'dummy-patch');
      return f;
    });
    const seen: string[] = [];
    service.runner = (_cmd: string, args: string[]) => {
      const scriptPath = args.find((a) => a.endsWith('.ini')) ?? '';
      let text = '';
      try {
        text = readFileSync(scriptPath).toString('latin1');
      } catch {
        /* argumento sem script */
      }
      const m = /patchFile=(.+)/.exec(text);
      if (m) {
        const act = text.includes('[patchApply]')
          ? 'patchApply'
          : 'patchValidate';
        seen.push(`${act}:${m[1].trim()}`);
      }
      const bad = m && m[1].includes('B_ruim');
      return Promise.resolve({
        exitCode: bad ? 7 : 0,
        stdout: bad ? '[LOG] patch inválido\n' : 'ok',
        stderr: '',
      });
    };

    const result = await service.deploy('ENV1', ptms, 'web-ui', {
      confirmCloneCompila: true,
    });

    expect(result.ok).toBe(false);
    expect(seen.some((x) => x.includes('C_nunca'))).toBe(false);
    expect(seen).toContain(`patchValidate:${ptms[1]}`);
  });

  it('detecta o .ptm dentro da PASTA do pacote de correção (como MATA103)', async () => {
    // O usuário seleciona a pasta do pacote (ex.: "...\gse atualizações\MATA103")
    // que contém o .ptm dentro. O deploy deve usar patchValidate/patchApply
    // apontando para o arquivo de patch, não a ação compile.
    const packageDir = join(base, 'protheus-test', 'MATA103');
    mkdirSync(packageDir, { recursive: true });
    const ptm = join(
      packageDir,
      '30152014_dmanmat02-57485_12_1_2510_tttm120_op.ptm',
    );
    writeFileSync(ptm, 'dummy-patch');
    writeFileSync(join(packageDir, 'leiame.txt'), 'pacote');

    const result = await service.deploy('ENV1', packageDir, 'web-ui', {
      confirmCloneCompila: true,
    });

    expect(result.ok).toBe(true);
    expect(scriptsSeen.length).toBe(3);
    const validate = scriptsSeen[1].toString('latin1');
    const apply = scriptsSeen[2].toString('latin1');
    expect(validate).toContain('action=patchValidate');
    expect(validate).toContain(`patchFile=${ptm}`);
    expect(validate).not.toContain('program=');
    expect(apply).toContain('action=patchApply');
    expect(apply).toContain(`patchFile=${ptm}`);
    // sem fontes e sem patch deve falhar com mensagem clara
    // (config real do usuário: validateAction/applyAction = 'compile')
    service.saveConfig('ENV1', {
      ...buildConfigObject(join(base, 'protheus-test')),
      tdsUser: 'admin',
      tdsPsw: 'senha',
      includesDir: '',
      validateAction: 'compile',
      applyAction: 'compile',
    });
    const emptyDir = join(base, 'protheus-test', 'pasta-vazia');
    mkdirSync(emptyDir, { recursive: true });
    writeFileSync(join(emptyDir, 'nada.txt'), 'x');
    const bad = await service.deploy('ENV1', emptyDir, 'web-ui', {
      confirmCloneCompila: true,
    });
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('Nenhum fonte');
  });

  it('com applyOldProgram=true, validação com recursos antigos NÃO aborta e o apply usa applyOldProgram=True', async () => {
    const ptm = join(base, 'protheus-test', 'patch', 'correcao.ptm');
    writeFileSync(ptm, 'dummy-patch');
    service.saveConfig('ENV1', {
      ...buildConfigObject(join(base, 'protheus-test')),
      tdsUser: 'admin',
      tdsPsw: 'senha',
      includesDir: '',
      validateAction: 'patchValidate',
      applyAction: 'patchApply',
      applyOldProgram: true,
    });
    service.runner = (command, args) => {
      const scriptPath = args.find((a) => a.endsWith('.ini')) ?? '';
      const bytes = readFileSync(scriptPath);
      scriptsSeen.push(bytes);
      const script = bytes.toString('latin1');
      if (script.includes('action=patchValidate')) {
        return Promise.resolve({
          exitCode: 5,
          stdout:
            '[WARN] Patch validated with problems. There are resources in patch file older than RPO.\n[WARN] Outdated sources and/or resources detected.',
          stderr: '',
        });
      }
      return Promise.resolve({
        exitCode: 0,
        stdout: `[INFO] leu ${bytes.length} bytes\n`,
        stderr: '',
      });
    };

    const result = await service.deploy('ENV1', ptm, 'web-ui', {
      confirmCloneCompila: true,
    });

    expect(result.ok).toBe(true);
    const apply = scriptsSeen[2].toString('latin1');
    expect(apply).toContain('action=patchApply');
    expect(apply).toContain('applyOldProgram=True');
  });

  it('com applyOldProgram DESLIGADO (padrão do VS Code), recursos antigos NÃO abortam e o apply aplica SÓ os novos', async () => {
    const ptm = join(base, 'protheus-test', 'patch', 'correcao.ptm');
    writeFileSync(ptm, 'dummy-patch');
    service.saveConfig('ENV1', {
      ...buildConfigObject(join(base, 'protheus-test')),
      tdsUser: 'admin',
      tdsPsw: 'senha',
      includesDir: '',
      validateAction: 'patchValidate',
      applyAction: 'patchApply',
      applyOldProgram: false,
    });
    // validação falha com recursos antigos → NÃO é bloqueante
    service.runner = (command, args) => {
      const scriptPath = args.find((a) => a.endsWith('.ini')) ?? '';
      const bytes = readFileSync(scriptPath);
      scriptsSeen.push(bytes);
      const script = bytes.toString('latin1');
      if (script.includes('action=patchValidate')) {
        return Promise.resolve({
          exitCode: 5,
          stdout: '[WARN] There are resources in patch file older than RPO.',
          stderr: '',
        });
      }
      return Promise.resolve({
        exitCode: 0,
        stdout: `[INFO] leu ${bytes.length} bytes\n`,
        stderr: '',
      });
    };

    const result = await service.deploy('ENV1', ptm, 'web-ui', {
      confirmCloneCompila: true,
    });

    expect(result.ok).toBe(true);
    const apply = scriptsSeen[2].toString('latin1');
    expect(apply).toContain('action=patchApply');
    expect(apply).not.toContain('applyOldProgram');
  });

  it('sem applyOldProgram, validação com ERRO REAL (não recursos antigos) ABORTA o deploy', async () => {
    const ptm = join(base, 'protheus-test', 'patch', 'correcao.ptm');
    writeFileSync(ptm, 'dummy-patch');
    service.runner = (command, args) => {
      const scriptPath = args.find((a) => a.endsWith('.ini')) ?? '';
      const bytes = readFileSync(scriptPath);
      scriptsSeen.push(bytes);
      const script = bytes.toString('latin1');
      if (script.includes('action=patchValidate')) {
        return Promise.resolve({
          exitCode: 5,
          stdout: '[WARN] Build failed: some program error.',
          stderr: '',
        });
      }
      return Promise.resolve({
        exitCode: 0,
        stdout: `[INFO] leu ${bytes.length} bytes\n`,
        stderr: '',
      });
    };

    const result = await service.deploy('ENV1', ptm, 'web-ui', {
      confirmCloneCompila: true,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('patchValidate falhou');
    expect(scriptsSeen.length).toBe(2); // auth + validate, sem apply
  });

  it('falha de compilação por include ausente mostra o motivo real (C2090), não a mensagem genérica do advpls', async () => {
    const srcDir = join(base, 'protheus-test', 'src-include');
    mkdirSync(srcDir, { recursive: true });
    const prw = join(srcDir, 'ATFR072_CUSTOM.PRW');
    writeFileSync(
      prw,
      '#include "ATFR072C.ch"\r\nUser Function ATFR072()\r\nReturn\r\n',
    );
    const cfgObj = buildConfigObject(join(base, 'protheus-test'));
    cfgObj.validateAction = 'compile';
    cfgObj.applyAction = 'compile';
    settings = makeSettings({ 'rpo.ENV1': JSON.stringify(cfgObj) });
    service = new RpoDeployService(
      fakeSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');
    service.runner = (command, args) => {
      const scriptPath = args.find((a) => a.endsWith('.ini')) ?? '';
      const script = readFileSync(scriptPath).toString('latin1');
      if (
        script.includes('action=compile') ||
        script.includes('action=recompile')
      ) {
        return Promise.resolve({
          exitCode: 255,
          stdout:
            '[ERROR] File C:/x/ATFR072_CUSTOM.PRW has no valid content after precompiled.\n' +
            '[SERVER MESSAGE] APPRE41.PRW(2) Error C2090  File not found ATFR072C.ch\n' +
            '[SERVER MESSAGE] (1) Error Can not compile files without valid content\n',
          stderr: '',
        });
      }
      return Promise.resolve({
        exitCode: 0,
        stdout: '[INFO] ok\n',
        stderr: '',
      });
    };

    const result = await service.deploy('ENV1', prw, 'web-ui', {
      confirmCloneCompila: true,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('include "ATFR072C.ch" não encontrado');
    // dados estruturados para o painel mostrar o arquivo e a pasta do servidor
    // o rótulo "APPRE41.PRW" do servidor não é usado: sem o fonte para conferir a linha, a origem fica vazia
    expect(result.missingIncludes).toEqual([
      { file: 'ATFR072C.ch', from: '', line: 2 },
    ]);
    expect(result.includesDir).toBe(join(base, 'protheus-test', 'includes'));
    expect(result.error).toContain('Nada foi promovido');
    // a linha ERRO: do log de deploy também carrega o motivo (é de onde o painel o extrai)
    const logDir = join(base, 'data', 'rpo-logs', 'ENV1');
    const logFile = readdirSync(logDir).sort().pop()!;
    const logText = readFileSync(join(logDir, logFile), 'utf8');
    expect(logText).toMatch(
      /\[\d{2}:\d{2}:\d{2}\] ERRO: include "ATFR072C\.ch" não encontrado/,
    );
  });

  it('fonte sem pasta de Includes configurada é barrado antes de autenticar ou parar serviço (GMS, 03/11)', async () => {
    const srcDir = join(base, 'protheus-test', 'src-sem-includes');
    mkdirSync(srcDir, { recursive: true });
    const prw = join(srcDir, 'PRODQUALT.PRW');
    writeFileSync(prw, 'User Function PRODQUALT()\r\nReturn\r\n');
    const cfgObj = {
      ...buildConfigObject(join(base, 'protheus-test')),
      validateAction: 'compile',
      applyAction: 'compile',
      includesDir: '',
    };
    settings = makeSettings({ 'rpo.ENV1': JSON.stringify(cfgObj) });
    service = new RpoDeployService(
      fakeSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');
    const runner = jest.fn();
    service.runner = runner;

    const result = await service.deploy('ENV1', prw, 'web-ui', {
      confirmCloneCompila: true,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(
      /^A pasta de Includes não está configurada .*Nada foi alterado\.$/,
    );
    expect(runner).not.toHaveBeenCalled();
  });

  it('reaplicar no mesmo minuto depois de uma falha começa um log limpo (o painel não confunde o ERRO antigo com o deploy novo)', async () => {
    jest.useFakeTimers({
      now: new Date(2026, 9, 31, 14, 6, 30),
      doNotFake: [
        'nextTick',
        'setImmediate',
        'setTimeout',
        'setInterval',
        'clearTimeout',
        'clearInterval',
        'queueMicrotask',
        'hrtime',
        'performance',
      ],
    });
    try {
      const srcDir = join(base, 'protheus-test', 'src-mesmo-minuto');
      mkdirSync(srcDir, { recursive: true });
      const prw = join(srcDir, 'ZZMINUTO.PRW');
      writeFileSync(prw, 'User Function ZZMINUTO()\r\nReturn\r\n');
      const cfgObj = buildConfigObject(join(base, 'protheus-test'));
      cfgObj.validateAction = 'compile';
      cfgObj.applyAction = 'compile';
      settings = makeSettings({ 'rpo.ENV1': JSON.stringify(cfgObj) });
      service = new RpoDeployService(
        fakeSc,
        audit as unknown as AuditLogService,
        settings,
        notify as unknown as NotifyService,
      );
      pacaConfig.dataDir = join(base, 'data');
      let fail = true;
      service.runner = (command, args) => {
        const script = readFileSync(
          args.find((a) => a.endsWith('.ini')) ?? '',
        ).toString('latin1');
        if (fail && /action=(re)?compile/.test(script)) {
          return Promise.resolve({
            exitCode: 255,
            stdout:
              '[SERVER MESSAGE] APPRE41.PRW(2) Error C2090  File not found X.ch\n',
            stderr: '',
          });
        }
        return Promise.resolve({
          exitCode: 0,
          stdout: '[INFO] ok\n',
          stderr: '',
        });
      };
      const first = await service.deploy('ENV1', prw, 'web-ui', {
        confirmCloneCompila: true,
        description: 'tentativa 1',
      });
      expect(first.ok).toBe(false);
      expect((await service.deployLog('ENV1')).lines).toContain('ERRO:');

      fail = false;
      const second = await service.deploy('ENV1', prw, 'web-ui', {
        confirmCloneCompila: true,
        description: 'tentativa 2',
      });
      expect(second.ok).toBe(true);
      const log = await service.deployLog('ENV1');
      expect(log.stamp).toBe('2026-10-31_1406');
      expect(log.lines).not.toContain('ERRO:');
      expect(log.lines).not.toContain('X.ch');
    } finally {
      jest.useRealTimers();
    }
  });

  describe('upload após falha de compilação', () => {
    const INCLUDE_FAIL_OUTPUT =
      '[ERROR] File C:/x/ATFR072_CUSTOM.PRW has no valid content after precompiled.\n' +
      '[SERVER MESSAGE] APPRE41.PRW(2) Error C2090  File not found ATFR072C.ch\n';

    function setupSourceDeploy(
      failOutput: (includesDir: string) => string | null,
    ) {
      const incDir = join(base, 'protheus-test', 'includes-retomada');
      mkdirSync(incDir, { recursive: true });
      const cfgObj = buildConfigObject(join(base, 'protheus-test'));
      cfgObj.validateAction = 'compile';
      cfgObj.applyAction = 'compile';
      Object.assign(cfgObj, { includesDir: incDir });
      settings = makeSettings({ 'rpo.ENV1': JSON.stringify(cfgObj) });
      service = new RpoDeployService(
        fakeSc,
        audit as unknown as AuditLogService,
        settings,
        notify as unknown as NotifyService,
      );
      pacaConfig.dataDir = join(base, 'data');
      // fonte "enviado pelo navegador": dentro de <dataDir>\uploads\<uuid>
      const uploadDir = join(base, 'data', 'uploads', 'u-retomada');
      mkdirSync(uploadDir, { recursive: true });
      const prw = join(uploadDir, 'ATFR072_CUSTOM.PRW');
      writeFileSync(
        prw,
        '#include "ATFR072C.ch"\r\nUser Function ATFR072()\r\nReturn\r\n',
      );
      service.runner = (command, args) => {
        const scriptPath = args.find((a) => a.endsWith('.ini')) ?? '';
        const script = readFileSync(scriptPath).toString('latin1');
        if (
          script.includes('action=compile') ||
          script.includes('action=recompile')
        ) {
          const out = failOutput(incDir);
          if (out !== null) {
            return Promise.resolve({ exitCode: 255, stdout: out, stderr: '' });
          }
        }
        return Promise.resolve({
          exitCode: 0,
          stdout: '[INFO] ok\n',
          stderr: '',
        });
      };
      return { incDir, uploadDir, prw };
    }

    const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

    it('include ausente MANTÉM o upload e o mesmo deploy segue depois que o include é colocado', async () => {
      const { incDir, uploadDir, prw } = setupSourceDeploy((dir) =>
        existsSync(join(dir, 'ATFR072C.ch')) ? null : INCLUDE_FAIL_OUTPUT,
      );

      const first = await service.deploy('ENV1', prw, 'web-ui', {
        confirmCloneCompila: true,
      });
      await settle();
      expect(first.ok).toBe(false);
      expect(first.missingIncludes?.[0].file).toBe('ATFR072C.ch');
      expect(first.includesDir).toBe(incDir);
      // o arquivo continua lá para a retomada (antes era apagado: "Arquivo não encontrado")
      expect(existsSync(prw)).toBe(true);
      expect(existsSync(uploadDir)).toBe(true);

      // o operador envia o include e o painel reaplica com os MESMOS arquivos
      writeFileSync(join(incDir, 'ATFR072C.ch'), '#define X 1\r\n');
      const second = await service.deploy('ENV1', prw, 'web-ui', {
        confirmCloneCompila: true,
      });
      expect(second.error ?? '').not.toMatch(/Arquivo não encontrado/);
      expect(second.missingIncludes).toBeUndefined();
      expect(second.ok).toBe(true);
    });

    it('multiusuário: o deploy registra QUEM o iniciou (busyActors durante, last.actor depois)', async () => {
      let during: Record<string, string> = {};
      const { incDir, prw } = setupSourceDeploy((dir) => {
        during = service.getBusyActors();
        return existsSync(join(dir, 'ATFR072C.ch'))
          ? null
          : INCLUDE_FAIL_OUTPUT;
      });
      expect(incDir).toBeTruthy();

      const result = await service.deploy('ENV1', prw, 'operador1', {
        confirmCloneCompila: true,
      });
      await settle();
      expect(result.missingIncludes?.length).toBe(1);
      expect(during).toEqual({ ENV1: 'operador1' });
      expect(service.getLastDeployResult('ENV1')?.actor).toBe('operador1');
      // lock liberado: ninguém é dono de mais nada
      expect(service.getBusyActors()).toEqual({});
      expect(service.getDeployStatus('ENV1').busyActors).toEqual({});
    });

    it('qualquer falha MANTÉM o upload (nova tentativa sem reenviar); só o descarte ou o sucesso apagam', async () => {
      const { uploadDir, prw } = setupSourceDeploy(
        () => '[SERVER MESSAGE] MATA010.PRW(10) Error C2001  Syntax error\n',
      );

      const result = await service.deploy('ENV1', prw, 'web-ui', {
        confirmCloneCompila: true,
      });
      await settle();
      expect(result.ok).toBe(false);
      expect(result.missingIncludes).toBeUndefined();
      // o painel mantém a lista de arquivos e o operador clica em "Aplicar Agora" de novo
      expect(existsSync(uploadDir)).toBe(true);
      expect(existsSync(prw)).toBe(true);
    });

    it('cleanupPendingUpload (usado quando o operador desiste) apaga o upload mantido', async () => {
      const { uploadDir, prw } = setupSourceDeploy(() => INCLUDE_FAIL_OUTPUT);
      await service.deploy('ENV1', prw, 'web-ui', {
        confirmCloneCompila: true,
      });
      await settle();
      expect(existsSync(uploadDir)).toBe(true);

      service.cleanupPendingUpload([prw]);
      await settle();
      expect(existsSync(uploadDir)).toBe(false);
    });
  });

  describe('divergência de RPOs: visão estruturada para o modal', () => {
    /** Cria 3 appservers de produção (principal + REST + SCHEDULE), cada um com seu custom.rpo. */
    function setupThree(
      content: { principal: string; rest: string; schedule: string },
      opts: { withServiceNames?: boolean } = {},
    ) {
      const root = join(base, 'div');
      const make = (label: string, text: string) => {
        const folder = join(root, 'APO', `APO_${label}`);
        const ini = join(root, 'BIN', `APPSERVER_${label}`, 'appserver.ini');
        mkdirSync(folder, { recursive: true });
        mkdirSync(join(root, 'BIN', `APPSERVER_${label}`), { recursive: true });
        writeFileSync(join(folder, 'custom.rpo'), text);
        writeFileSync(
          ini,
          `[General]\r\n[ENV1]\r\nSourcePath=${folder}\r\nRPOCustom=${join(folder, 'custom.rpo')}\r\n`,
        );
        return { folder, ini };
      };
      const principal = make('TESTE', content.principal);
      const rest = make('REST_TESTE', content.rest);
      const sched = make('SCHEDULE_TESTE', content.schedule);
      const cfgObj = buildConfigObject(join(base, 'protheus-test'));
      cfgObj.prodInis = [principal.ini, rest.ini, sched.ini];
      cfgObj.prodServices = [
        'appserver_teste',
        'appserver_rest_teste',
        'schedule_teste',
      ];
      cfgObj.iniServices =
        opts.withServiceNames === false
          ? {}
          : {
              [principal.ini]: 'appserver_teste',
              [rest.ini]: 'appserver_rest_teste',
              [sched.ini]: 'schedule_teste',
            };
      Object.assign(cfgObj, { primaryProdIni: principal.ini });
      settings = makeSettings({ 'rpo.ENV1': JSON.stringify(cfgObj) });
      service = new RpoDeployService(
        fakeSc,
        audit as unknown as AuditLogService,
        settings,
        notify as unknown as NotifyService,
      );
      pacaConfig.dataDir = join(base, 'data');
      return { principal, rest, sched };
    }

    it('caso do cliente: principal difere e REST/SCHEDULE são iguais entre si — só os dois são destinos', async () => {
      const { principal, rest, sched } = setupThree({
        principal: 'RPO-NOVO',
        rest: 'RPO-VELHO',
        schedule: 'RPO-VELHO',
      });
      const disc = await service.discover('ENV1');
      expect(disc.divergent).toBe(true);
      expect(disc.divergence).toBeDefined();
      // o principal é a referência e NÃO está na lista do que será sobrescrito
      expect(disc.divergence!.principals).toEqual([
        { folder: principal.folder, services: ['appserver_teste'] },
      ]);
      expect(disc.divergence!.targets.map((t) => t.folder).sort()).toEqual(
        [rest.folder, sched.folder].sort(),
      );
      const byFolder = Object.fromEntries(
        disc.divergence!.targets.map((t) => [t.folder, t]),
      );
      expect(byFolder[rest.folder].services).toEqual(['appserver_rest_teste']);
      expect(byFolder[sched.folder].services).toEqual(['schedule_teste']);
      expect(byFolder[rest.folder].differing).toEqual([
        { file: 'custom.rpo', state: 'diferente' },
      ]);
      // o texto técnico continua disponível para "Detalhes técnicos"
      const msg = disc.items.find((i) => i.level === 'block')!.message;
      expect(msg).toContain('custom.rpo');
      expect(msg).toContain('backup temporário');
      expect(msg).not.toContain('backup antes de cada sobrescrita');
    });

    it('só um secundário difere: o que já é igual ao principal não entra na lista', async () => {
      const { rest } = setupThree({
        principal: 'RPO-NOVO',
        rest: 'RPO-VELHO',
        schedule: 'RPO-NOVO',
      });
      const disc = await service.discover('ENV1');
      expect(disc.divergent).toBe(true);
      expect(disc.divergence!.targets).toHaveLength(1);
      expect(disc.divergence!.targets[0].folder).toBe(rest.folder);
    });

    it('deploy a quente (sem reinício) religa os RPOs separados que o PACA parou para sobrescrever', async () => {
      setupThree({
        principal: 'RPO-NOVO',
        rest: 'RPO-VELHO',
        schedule: 'RPO-VELHO',
      });
      const stops: string[] = [];
      const starts: string[] = [];
      const spySc = {
        query: () =>
          Promise.resolve({ found: true, state: 'RUNNING' as const }),
        start: (name: string) => {
          starts.push(name);
          return Promise.resolve({ found: true, state: 'RUNNING' as const });
        },
        stop: (name: string) => {
          stops.push(name);
          return Promise.resolve({ found: true, state: 'STOPPED' as const });
        },
        restart: (name: string) => {
          starts.push(name);
          return Promise.resolve({ found: true, state: 'RUNNING' as const });
        },
      } as unknown as ScService;
      service = new RpoDeployService(
        spySc,
        audit as unknown as AuditLogService,
        settings,
        notify as unknown as NotifyService,
      );
      service.runner = () =>
        Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      pacaConfig.dataDir = join(base, 'data');
      const result = await service.deploy('ENV1', [], 'admin', {
        restart: false,
        confirmCloneCompila: true,
        confirmDivergentOverwrite: true,
        removeSources: ['A.PRW'],
        description: 'quente',
      });
      expect(result.ok).toBe(true);
      const separates = ['appserver_rest_teste', 'schedule_teste'];
      for (const svc of separates) {
        expect(stops).toContain(svc);
        expect(starts).toContain(svc);
      }
      expect(starts).not.toContain('appserver_teste');
    });

    it('sem divergência: não há visão estruturada', async () => {
      setupThree({ principal: 'IGUAL', rest: 'IGUAL', schedule: 'IGUAL' });
      const disc = await service.discover('ENV1');
      expect(disc.divergent).toBe(false);
      expect(disc.divergence).toBeUndefined();
    });

    it('sem nome de serviço configurado, usa o nome da pasta do .ini', async () => {
      setupThree(
        { principal: 'RPO-NOVO', rest: 'RPO-VELHO', schedule: 'RPO-VELHO' },
        { withServiceNames: false },
      );
      const disc = await service.discover('ENV1');
      const services = disc
        .divergence!.targets.flatMap((t) => t.services)
        .sort();
      expect(services).toEqual([
        'APPSERVER_REST_TESTE',
        'APPSERVER_SCHEDULE_TESTE',
      ]);
      expect(disc.divergence!.principals[0].services).toEqual([
        'APPSERVER_TESTE',
      ]);
    });
  });

  describe('opção por deploy "aplicar fontes/recursos mais antigos que o RPO"', () => {
    /** Deploy de patch com a config salva e a opção por deploy dadas; devolve o script do patchApply. */
    const applyScript = async (
      saved: boolean,
      perDeploy?: boolean,
    ): Promise<string> => {
      const runner = service.runner;
      const cfgObj = buildConfigObject(join(base, 'protheus-test'));
      Object.assign(cfgObj, { applyOldProgram: saved });
      settings = makeSettings({ 'rpo.ENV1': JSON.stringify(cfgObj) });
      service = new RpoDeployService(
        fakeSc,
        audit as unknown as AuditLogService,
        settings,
        notify as unknown as NotifyService,
      );
      pacaConfig.dataDir = join(base, 'data');
      service.runner = runner;
      scriptsSeen.length = 0;
      const result = await service.deploy(
        'ENV1',
        join(base, 'protheus-test', 'patch'),
        'web-ui',
        {
          confirmCloneCompila: true,
          ...(perDeploy === undefined ? {} : { applyOldProgram: perDeploy }),
        },
      );
      expect(result.ok).toBe(true);
      return (
        scriptsSeen
          .map((b) => b.toString('latin1'))
          .find((sc) => sc.includes('action=patchApply')) ?? ''
      );
    };

    it('ligada na requisição vale mesmo com a configuração salva desligada (operador não grava configuração)', async () => {
      const script = await applyScript(false, true);
      expect(script).toContain('action=patchApply');
      expect(script).toContain('applyOldProgram=True');
    });

    it('desligada na requisição vale mesmo com a configuração salva ligada', async () => {
      const script = await applyScript(true, false);
      expect(script).toContain('action=patchApply');
      expect(script).not.toContain('applyOldProgram');
    });

    it('sem a opção na requisição (API antiga/agendado antigo), segue a configuração salva', async () => {
      expect(await applyScript(true)).toContain('applyOldProgram=True');
    });
  });

  describe('desfragmentar RPO no fluxo versionado (defragRPO)', () => {
    it('roda defragRPO no compila e promove como um deploy (pasta nova, histórico, auditoria)', async () => {
      const result = await service.deploy('ENV1', [], 'operador', {
        confirmCloneCompila: true,
        defragRpo: true,
        description: 'desfragmentação programada',
      });
      expect(result.ok).toBe(true);
      expect(result.folder).toBeTruthy();
      const scripts = scriptsSeen.map((b) => b.toString('latin1'));
      const script = scripts.find((sc) => sc.includes('action=defragRPO'));
      expect(script).toContain('[defragRPO]');
      expect(scripts.some((sc) => sc.includes('patchApply'))).toBe(false);
      expect(scripts.some((sc) => sc.includes('deleteProg'))).toBe(false);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'Desfragmentação de RPO',
          result: 'success',
        }),
      );
      expect(JSON.stringify(await service.listHistory('ENV1'))).toContain(
        'Desfragmentação do RPO',
      );
    });

    it('falha do defragRPO aborta sem promover nenhuma pasta', async () => {
      const runner = service.runner;
      service.runner = (command, args) => {
        const script = args
          .map((a) => (existsSync(a) ? readFileSync(a).toString('latin1') : ''))
          .join('');
        if (script.includes('action=defragRPO')) {
          return Promise.resolve({
            exitCode: 1,
            stdout: '[ERROR] defrag failed',
            stderr: '',
          });
        }
        return runner(command, args);
      };
      const result = await service.deploy('ENV1', [], 'operador', {
        confirmCloneCompila: true,
        defragRpo: true,
        description: 'x',
      });
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/desfragmentação falhou no compila/);
    });
  });

  describe('remoção de fonte do RPO (deleteProg)', () => {
    const removeScripts = (): string[] =>
      scriptsSeen.map((b) => b.toString('latin1'));

    it('executa deleteProg no compila e segue o fluxo versionado (pasta nova, histórico, auditoria)', async () => {
      const result = await service.deploy('ENV1', [], 'admin', {
        confirmCloneCompila: true,
        removeSources: ['MATA010.PRW', 'zzteste.prw'],
        description: 'tirar fontes de teste',
      });
      expect(result.ok).toBe(true);
      expect(result.folder).toBeTruthy();
      const script = removeScripts().find((sc) =>
        sc.includes('action=deleteProg'),
      );
      expect(script).toContain('[deleteProg]');
      expect(script).toContain('program=MATA010.PRW,zzteste.prw');
      expect(removeScripts().some((sc) => sc.includes('patchApply'))).toBe(
        false,
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'Remoção de fonte do RPO',
          result: 'success',
          detail: expect.objectContaining({
            removedSources: ['MATA010.PRW', 'zzteste.prw'],
          }) as unknown,
        }),
      );
      const history = await service.listHistory('ENV1');
      expect(JSON.stringify(history)).toContain(
        'Remoção do RPO: MATA010.PRW, zzteste.prw',
      );
    });

    it('recusa nome com caminho ou separador sem tocar no compila', async () => {
      const result = await service.deploy('ENV1', [], 'admin', {
        confirmCloneCompila: true,
        removeSources: ['..\\evil.prw'],
      });
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/Nome de fonte inválido/);
      expect(
        removeScripts().some((sc) => sc.includes('action=deleteProg')),
      ).toBe(false);
    });

    it('falha do deleteProg aborta sem promover nenhuma pasta', async () => {
      const runner = service.runner;
      service.runner = (command, args) => {
        const script = args
          .map((a) => (existsSync(a) ? readFileSync(a).toString('latin1') : ''))
          .join('');
        if (script.includes('action=deleteProg')) {
          return Promise.resolve({
            exitCode: 1,
            stdout: '[ERROR] program not found',
            stderr: '',
          });
        }
        return runner(command, args);
      };
      const result = await service.deploy('ENV1', [], 'admin', {
        confirmCloneCompila: true,
        removeSources: ['NAOEXISTE.PRW'],
        description: 'x',
      });
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/remoção falhou no compila/);
    });
  });

  it('falha de autenticação aborta SEM parar/subir nenhum serviço', async () => {
    const stops: string[] = [];
    const starts: string[] = [];
    const spySc = {
      query: () => Promise.resolve({ found: true, state: 'RUNNING' as const }),
      start: (name: string) => {
        starts.push(name);
        return Promise.resolve({ found: true, state: 'RUNNING' as const });
      },
      stop: (name: string) => {
        stops.push(name);
        return Promise.resolve({ found: true, state: 'STOPPED' as const });
      },
      restart: () =>
        Promise.resolve({ found: true, state: 'RUNNING' as const }),
    } as unknown as ScService;
    service = new RpoDeployService(
      spySc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');
    service.runner = () =>
      Promise.resolve({
        exitCode: 13,
        stdout: '[ERR] usuario ou senha invalidos',
        stderr: '',
      });

    const result = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/autentica/i);
    expect(stops).toHaveLength(0);
    expect(starts).toHaveLength(0);
    const content = readFileSync(
      join(base, 'protheus-test', 'prod', 'BIN', 'appserver.ini'),
      'utf8',
    );
    expect(content).not.toMatch(/rpo_\d/);

    // log de deploy gravado com o erro (base da tela de progresso)
    const logDir = join(base, 'data', 'rpo-logs', 'ENV1');
    expect(existsSync(logDir)).toBe(true);
    const logName = readdirSync(logDir)[0];
    const logText = readFileSync(join(logDir, logName), 'utf8');
    expect(logText).toMatch(/ERRO: Autentica/);
    expect(logText).toContain('usuario ou senha invalidos');
  });

  it('deployLog devolve o stamp e as linhas do deploy mais recente', async () => {
    const deployed = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    expect(deployed.ok).toBe(true);

    const log = await service.deployLog('ENV1');
    expect(log.ok).toBe(true);
    expect(log.stamp).toBe(deployed.stamp);
    expect(log.lines).toContain('Deploy iniciado');
    expect(log.lines).toContain('Concluído');
  });

  it('cria a pasta nova AO LADO (mesmo nível) quando o RPO atual já é pasta de deploy', async () => {
    // Cenário do usuário: RPO atual é "...\apo\apo_exclusivo\apo_<stamp1>\apo_<stamp2>"
    // (aninhado por deploys antigos); o próximo deploy deve virar
    // "...\apo\apo_exclusivo\apo_<stamp3>", NUNCA mais um nível de aninhamento.
    const realBase4 = join(base, 'protheus-test4');
    const oldDeploy = join(
      realBase4,
      'apo',
      'apo_exclusivo',
      'apo_2026-08-19_1710',
      'apo_2026-08-19_1810',
    );
    const absProdIni4 = join(realBase4, 'apo', 'BIN', 'appserver.ini');
    mkdirSync(join(realBase4, 'apo', 'BIN'), { recursive: true });
    mkdirSync(oldDeploy, { recursive: true });
    writeFileSync(join(oldDeploy, 'dominio.rpo'), 'RPO-PROD');
    writeFileSync(
      absProdIni4,
      '[General]\r\nPort=9006\r\n[ENV1]\r\nSourcePath=' + oldDeploy + '\r\n',
    );

    const cfgObj = buildConfigObject(join(base, 'protheus-test'));
    cfgObj.prodInis = [absProdIni4];
    cfgObj.prodServices = ['prodsvc'];
    cfgObj.iniServices = { [absProdIni4]: 'prodsvc' };
    settings = makeSettings({ 'rpo.ENV1': JSON.stringify(cfgObj) });
    service = new RpoDeployService(
      fakeSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');
    service.runner = () =>
      Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });

    const result = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    expect(result.ok).toBe(true);
    // a pasta nova fica no primeiro ancestral que NÃO é pasta de deploy
    expect(dirname(result.folder!)).toBe(
      join(realBase4, 'apo', 'apo_exclusivo'),
    );
    expect(result.folder).not.toMatch(/rpo_\d.*rpo_\d/);
    expect(existsSync(result.folder!)).toBe(true);

    const content = readFileSync(absProdIni4, 'utf8');
    expect(content).toContain(`SourcePath=${result.folder}`);
    // o deploy anterior NÃO virou pai do novo
    expect(content).not.toMatch(
      /apo_\d{4}-\d{2}-\d{2}_\d{4}.{0,80}apo_\d{4}-\d{2}-\d{2}_\d{4}/,
    );
  });

  it('pasta antiga com carimbo AAAAMMDD-HHMMSS (outro processo): pasta nova nasce AO LADO, sem aninhar', async () => {
    // Caso real de cliente: SourcePath=...\APO_PROD\20261020-121522 e RpoCustom
    // com caminho completo. A versão nova deve ir para ...\APO_PROD, não para
    // dentro de 20261020-121522, e o RpoCustom acompanha o SourcePath.
    const realBase5 = join(base, 'protheus-test5');
    const apoProd = join(realBase5, 'APO', 'APO_PROD');
    const oldFolder = join(apoProd, '20261020-121522');
    const absProdIni5 = join(realBase5, 'APO', 'BIN', 'appserver.ini');
    mkdirSync(join(realBase5, 'APO', 'BIN'), { recursive: true });
    mkdirSync(oldFolder, { recursive: true });
    writeFileSync(join(oldFolder, 'prod.rpo'), 'RPO-PROD');
    writeFileSync(
      absProdIni5,
      '[General]\r\nPort=9007\r\n[ENV1]\r\nSourcePath=' +
        oldFolder +
        '\r\nRPOCustom=' +
        join(oldFolder, 'prod.rpo') +
        '\r\n',
    );

    const cfgObj = buildConfigObject(join(base, 'protheus-test'));
    cfgObj.prodInis = [absProdIni5];
    cfgObj.prodServices = ['prodsvc'];
    cfgObj.iniServices = { [absProdIni5]: 'prodsvc' };
    settings = makeSettings({ 'rpo.ENV1': JSON.stringify(cfgObj) });
    service = new RpoDeployService(
      fakeSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');
    service.runner = () =>
      Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });

    const result = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    expect(result.ok).toBe(true);
    expect(dirname(result.folder!)).toBe(apoProd);
    expect(basename(result.folder!)).toMatch(/^APO_\d{4}-\d{2}-\d{2}_\d{4}$/);
    expect(existsSync(result.folder!)).toBe(true);

    const content = readFileSync(absProdIni5, 'utf8');
    expect(content).toContain(`SourcePath=${result.folder}`);
    expect(content).toContain(`RPOCustom=${join(result.folder!, 'prod.rpo')}`);
    // nada foi criado dentro da pasta antiga
    expect(existsSync(join(oldFolder, basename(result.folder!)))).toBe(false);
  });

  it('Pasta base das versões definida pelo operador vale mesmo com layout sem padrão de nome', async () => {
    const realBase6 = join(base, 'protheus-test6');
    const versionsBase = join(realBase6, 'RPOS');
    const oldFolder = join(versionsBase, 'ativo', 'v1');
    const absProdIni6 = join(realBase6, 'BIN', 'appserver.ini');
    mkdirSync(join(realBase6, 'BIN'), { recursive: true });
    mkdirSync(oldFolder, { recursive: true });
    writeFileSync(join(oldFolder, 'dominio.rpo'), 'RPO-PROD');
    writeFileSync(
      absProdIni6,
      '[General]\r\nPort=9008\r\n[ENV1]\r\nSourcePath=' + oldFolder + '\r\n',
    );

    const cfgObj = buildConfigObject(join(base, 'protheus-test'));
    cfgObj.prodInis = [absProdIni6];
    cfgObj.prodServices = ['prodsvc'];
    cfgObj.iniServices = { [absProdIni6]: 'prodsvc' };
    Object.assign(cfgObj, { versionsBaseFolder: versionsBase + '\\' });
    settings = makeSettings({ 'rpo.ENV1': JSON.stringify(cfgObj) });
    service = new RpoDeployService(
      fakeSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');
    service.runner = () =>
      Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });

    // a config salva é normalizada (sem barra final) e sugerida a partir do Principal
    expect(service.getConfig('ENV1')?.versionsBaseFolder).toBe(versionsBase);
    const suggestion = await service.suggestVersionsBase('ENV1');
    expect(suggestion.configured).toBe(versionsBase);
    expect(suggestion.principalFolder).toBe(oldFolder);

    const check = await service.check('ENV1');
    expect(
      check.items.some((i) => i.message.includes('Pasta base das versões')),
    ).toBe(true);

    const result = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    expect(result.ok).toBe(true);
    expect(dirname(result.folder!)).toBe(versionsBase);
    expect(readFileSync(absProdIni6, 'utf8')).toContain(
      `SourcePath=${result.folder}`,
    );
  });

  it('aborta quando os RPOs dos caminhos distintos já estão divergentes', async () => {
    const realBase = join(base, 'protheus-test');
    const absProdIni2 = join(realBase, 'prod2', 'BIN', 'appserver.ini');
    const absProdRpo2 = join(realBase, 'prod2', 'rpo');
    mkdirSync(join(realBase, 'prod2', 'BIN'), { recursive: true });
    mkdirSync(absProdRpo2, { recursive: true });
    writeFileSync(join(absProdRpo2, 'dominio.rpo'), 'RPO-DIVERGENTE');
    writeFileSync(
      absProdIni2,
      '[General]\r\nPort=9004\r\n[ENV1]\r\nSourcePath=' + absProdRpo2 + '\r\n',
    );

    const cfgObj = buildConfigObject(realBase);
    cfgObj.prodInis = [cfgObj.prodInis[0], absProdIni2];
    cfgObj.prodServices = ['prodsvc', 'prodsvc2'];
    cfgObj.iniServices = {
      ...cfgObj.iniServices,
      [absProdIni2]: 'prodsvc2',
    };
    settings = makeSettings({ 'rpo.ENV1': JSON.stringify(cfgObj) });
    service = new RpoDeployService(
      fakeSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');
    service.runner = () =>
      Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });

    const result = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/diverg/i);
    const content = readFileSync(
      join(base, 'protheus-test', 'prod', 'BIN', 'appserver.ini'),
      'utf8',
    );
    expect(content).not.toMatch(/rpo_\d/);
  });

  it('com confirmDivergentOverwrite, deploy sobrepõe o secundário divergente e conclui', async () => {
    // Mesmo cenário do teste de aborto acima, agora com sobrescrita
    // confirmada: o deploy completa e o RPO do secundário fica IGUAL ao do
    // compila (conteúdo clonado da produção).
    const realBase = join(base, 'protheus-test');
    const absProdIni2 = join(realBase, 'prod2', 'BIN', 'appserver.ini');
    const absProdRpo2 = join(realBase, 'prod2', 'rpo');
    mkdirSync(join(realBase, 'prod2', 'BIN'), { recursive: true });
    mkdirSync(absProdRpo2, { recursive: true });
    writeFileSync(join(absProdRpo2, 'dominio.rpo'), 'RPO-DIVERGENTE');
    writeFileSync(
      absProdIni2,
      '[General]\r\nPort=9004\r\n[ENV1]\r\nSourcePath=' + absProdRpo2 + '\r\n',
    );
    const cfgObj = buildConfigObject(realBase);
    cfgObj.prodInis = [cfgObj.prodInis[0], absProdIni2];
    cfgObj.prodServices = ['prodsvc', 'prodsvc2'];
    cfgObj.iniServices = {
      ...cfgObj.iniServices,
      [absProdIni2]: 'prodsvc2',
    };
    settings.set('rpo.ENV1', JSON.stringify(cfgObj));
    service = new RpoDeployService(
      fakeSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    service.runner = (command, args) => {
      const scriptPath = args.find((a) => a.endsWith('.ini')) ?? '';
      const bytes = readFileSync(scriptPath);
      scriptsSeen.push(bytes);
      return Promise.resolve({
        exitCode: 0,
        stdout: `[INFO] leu ${bytes.length} bytes\n`,
        stderr: '',
      });
    };

    const result = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true, confirmDivergentOverwrite: true },
    );

    expect(result.ok).toBe(true);
    // Secundário separado sobreposto: dominio.rpo vira cópia do compila
    // (que recebeu a clonagem da produção antes do patch: 'RPO-PROD').
    expect(readFileSync(join(absProdRpo2, 'dominio.rpo'), 'utf8')).toBe(
      'RPO-PROD',
    );
    // .ini do secundário NÃO é reescrito (sobrescrita direta, sem pasta nova)
    expect(readFileSync(absProdIni2, 'utf8')).not.toMatch(/rpo_\d/);
  });

  it('discover: pasta com conjunto de RPO próprio (fallback) entre comparáveis não bloqueia', async () => {
    // Cenário real (AGRO): duas pastas com RpoCustom comparável sincronizado
    // + uma pasta cujo conjunto efetivo declarado não existe nela
    // (fallback pasta inteira, conteúdo totalmente distinto) → a fallback
    // vira warn e NÃO provoca divergence.
    const realBase = join(base, 'protheus-test');
    const folderA = join(base, 'protheus-test-own', 'a', 'rpo');
    const folderB = join(base, 'protheus-test-own', 'b', 'rpo');
    const folderOwn = join(base, 'protheus-test-own', 'own', 'rpo');
    const iniA = join(base, 'protheus-test-own', 'a', 'appserver.ini');
    const iniB = join(base, 'protheus-test-own', 'b', 'appserver.ini');
    const iniOwn = join(base, 'protheus-test-own', 'own', 'appserver.ini');
    for (const f of [folderA, folderB, folderOwn])
      mkdirSync(f, { recursive: true });
    mkdirSync(dirname(iniA), { recursive: true });
    mkdirSync(dirname(iniB), { recursive: true });
    mkdirSync(dirname(iniOwn), { recursive: true });
    writeFileSync(join(folderA, 'custom.rpo'), 'RPO-EFETIVO-IGUAL');
    writeFileSync(join(folderB, 'custom.rpo'), 'RPO-EFETIVO-IGUAL');
    writeFileSync(join(folderOwn, 'agro.rpo'), 'CONJUNTO-PROPRIO-ENORME');
    const mk = (ini: string, folder: string, custom: boolean) =>
      writeFileSync(
        ini,
        '[General]\r\nPort=9100\r\n[ENV1]\r\nSourcePath=' +
          folder +
          (custom ? '\r\nRpoCustom=' + join(folder, 'custom.rpo') : '') +
          '\r\n',
      );
    mk(iniA, folderA, true);
    mk(iniB, folderB, true);
    mk(iniOwn, folderOwn, false);
    settings.set(
      'rpo.ENV1',
      JSON.stringify({
        ...buildConfigObject(realBase),
        prodInis: [iniA, iniB, iniOwn],
      }),
    );

    const discovery = await service.discover('ENV1');

    expect(discovery.distinct).toHaveLength(3);
    expect(discovery.divergent).toBe(false);
    expect(discovery.ok).toBe(true);
    const warns = discovery.items.filter((i) => i.level === 'warn');
    expect(warns.some((w) => w.message.includes(folderOwn))).toBe(true);
    expect(warns.some((w) => w.message.includes('não é comparável'))).toBe(
      true,
    );
  });

  it('discover: entrada ::ENV sem seção correspondente vira warn e é ignorada', async () => {
    const realBase = join(base, 'protheus-test');
    const prodIni = join(realBase, 'prod', 'BIN', 'appserver.ini');
    settings.set(
      'rpo.ENV1',
      JSON.stringify({
        ...buildConfigObject(realBase),
        prodInis: [prodIni, prodIni + '::NOPE'],
      }),
    );

    const discovery = await service.discover('ENV1');

    // A entrada ::NOPE não soma seções: só as pastas do ini legível entram.
    expect(discovery.divergent).toBe(false);
    const warns = discovery.items.filter((i) => i.level === 'warn');
    expect(warns.some((w) => w.message.includes('NOPE'))).toBe(true);
  });

  it('deploy aplicado sem reinício grava restartPending e restartNow reinicia', async () => {
    const deployed = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { restart: false, confirmCloneCompila: true },
    );
    expect(deployed.ok).toBe(true);
    expect(deployed.restartPending).toBe(true);

    const manifest = await service.loadManifest('ENV1', deployed.stamp!);
    expect(manifest?.restartPending).toBe(true);
    expect(manifest?.restartedAt).toBeUndefined();

    const restarted = await service.restartNow('ENV1', deployed.stamp!);
    expect(restarted.ok).toBe(true);

    const after = await service.loadManifest('ENV1', deployed.stamp!);
    expect(after?.restartPending).toBe(false);
    expect(after?.restartedAt).toBeDefined();
  });

  it('deploy com múltiplos principais: cada principal ganha a própria pasta versionada', async () => {
    const realBase = join(base, 'protheus-test');
    const absProdIni = join(realBase, 'prod', 'BIN', 'appserver.ini');
    const absProd2Ini = join(realBase, 'prod2', 'BIN', 'appserver.ini');
    const absProd2Rpo = join(realBase, 'prod2', 'rpo');
    mkdirSync(join(realBase, 'prod2', 'BIN'), { recursive: true });
    mkdirSync(join(absProd2Rpo, 'sub'), { recursive: true });
    // Mesmo conteúdo do RPO do primeiro principal: sem divergência entre
    // caminhos de produção (o bloqueio de divergência não deve disparar).
    writeFileSync(absProd2Rpo + '\\dominio.rpo', 'RPO-PROD');
    writeFileSync(join(absProd2Rpo, 'sub', 'lib.dll'), 'LIB-PROD');
    writeFileSync(
      absProd2Ini,
      '; segundo principal\r\n[General]\r\nPort=9004\r\n[ENV1]\r\nSourcePath=' +
        absProd2Rpo +
        '\r\n',
    );
    service.saveConfig('ENV1', {
      ...buildConfigObject(realBase),
      prodInis: [absProdIni, absProd2Ini],
      iniServices: { [absProdIni]: 'prodsvc', [absProd2Ini]: 'prodsvc' },
      primaryProdInis: [absProdIni, absProd2Ini],
    });

    const deployed = await service.deploy(
      'ENV1',
      join(realBase, 'patch'),
      'web-ui',
      { restart: false, confirmCloneCompila: true },
    );
    expect(deployed.ok).toBe(true);

    // Uma pasta versionada POR principal (SourcePath distintos → clones separados)
    const newA = readdirSync(join(realBase, 'prod', 'rpo')).filter((n) =>
      n.startsWith('rpo_'),
    );
    const newB = readdirSync(absProd2Rpo).filter((n) => n.startsWith('rpo_'));
    expect(newA).toHaveLength(1);
    expect(newB).toHaveLength(1);
    // Manifest registra a lista múltipla (legado singular = o primeiro)
    const manifest = await service.loadManifest('ENV1', deployed.stamp!);
    expect(manifest?.primaryProdInis).toEqual([absProdIni, absProd2Ini]);
    expect(manifest?.primaryProdIni).toBe(absProdIni);
    // Ambos os .ini dos principais foram reapontados
    expect(manifest?.inis.map((i) => i.ini).sort()).toEqual(
      [absProdIni, absProd2Ini].sort(),
    );
  });

  it('vários principais na MESMA pasta (broker + slaves): uma versão só por deploy, todos os .ini reapontados, um rollback só', async () => {
    // O carimbo das versões tem granularidade de minuto: trava só o Date (o resto
    // dos timers segue real) para fazer dois deploys em minutos distintos.
    jest.useFakeTimers({
      now: new Date(2026, 9, 29, 10, 0, 0),
      doNotFake: [
        'nextTick',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
        'queueMicrotask',
        'performance',
        'hrtime',
      ],
    });
    try {
      const realBase = join(base, 'protheus-test');
      const sharedRpo = join(realBase, 'prod', 'rpo');
      const absProdIni = join(realBase, 'prod', 'BIN', 'appserver.ini');
      // .ini de uma única seção (o padrão do harness tem um [ENV2] de RPO separado)
      writeFileSync(
        absProdIni,
        `[General]\r\nPort=9002\r\n[ENV1]\r\nSourcePath=${sharedRpo}\r\n`,
      );
      // dois appservers a mais (ex.: slaves) cujo .ini aponta para a MESMA pasta
      const mk = (name: string, port: number) => {
        const dir = join(realBase, 'prod', 'BIN_' + name);
        mkdirSync(dir, { recursive: true });
        const ini = join(dir, 'appserver.ini');
        writeFileSync(
          ini,
          `[General]\r\nPort=${port}\r\n[ENV1]\r\nSourcePath=${sharedRpo}\r\n`,
        );
        return ini;
      };
      const slave1 = mk('slave1', 9101);
      const slave2 = mk('slave2', 9102);
      const principals = [absProdIni, slave1, slave2];
      service.saveConfig('ENV1', {
        ...buildConfigObject(realBase),
        prodInis: principals,
        prodServices: ['prodsvc', 'slave1svc', 'slave2svc'],
        iniServices: {
          [absProdIni]: 'prodsvc',
          [slave1]: 'slave1svc',
          [slave2]: 'slave2svc',
        },
        primaryProdInis: principals,
      });
      // SourcePath de cada .ini (as linhas, não o arquivo: o prefixo da pasta
      // base também casaria com a pasta versionada)
      const sourcePathOf = (ini: string): string[] =>
        readFileSync(ini, 'utf8')
          .split(/\r?\n/)
          .filter((l) => l.startsWith('SourcePath='));
      const deployOnce = () =>
        service.deploy('ENV1', join(realBase, 'patch'), 'web-ui', {
          restart: false,
          confirmCloneCompila: true,
        });

      // ---- 1º deploy: UMA pasta versionada para os três principais ----
      const first = await deployOnce();
      expect(first.ok).toBe(true);
      const v1 = first.folder!;
      expect(
        readdirSync(sharedRpo).filter((n) => n.startsWith('rpo_')),
      ).toHaveLength(1);
      for (const ini of principals) {
        expect(sourcePathOf(ini)).toEqual([`SourcePath=${v1}`]);
      }
      const manifest = await service.loadManifest('ENV1', first.stamp!);
      expect(manifest?.newFolders).toHaveLength(1);
      expect(manifest?.inis.map((i) => i.ini).sort()).toEqual(
        [...principals].sort(),
      );
      // histórico: UMA entrada por deploy (não uma por principal)
      expect(await service.listHistory('ENV1')).toHaveLength(1);

      // ---- 2º deploy (outro minuto): nova versão única para os três ----
      jest.setSystemTime(new Date(2026, 9, 29, 10, 5, 0));
      const second = await deployOnce();
      expect(second.ok).toBe(true);
      expect(second.stamp).not.toBe(first.stamp);
      const v2 = second.folder!;
      expect(v2).not.toBe(v1);
      expect(
        readdirSync(sharedRpo).filter((n) => n.startsWith('rpo_')),
      ).toHaveLength(2);
      for (const ini of principals) {
        expect(sourcePathOf(ini)).toEqual([`SourcePath=${v2}`]);
      }
      expect(await service.listHistory('ENV1')).toHaveLength(2);

      // ---- UM rollback para a 1ª versão devolve os três juntos ----
      const rolled = await service.rollback('ENV1', first.stamp!);
      expect(rolled.ok).toBe(true);
      for (const ini of principals) {
        expect(sourcePathOf(ini)).toEqual([`SourcePath=${v1}`]);
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it('getPrimaryProdInis: fallback ao legado singular quando a lista não foi configurada', () => {
    const realBase = join(base, 'protheus-test');
    const cfg = {
      ...buildConfigObject(realBase),
    };
    expect(service.getPrimaryProdInis(cfg as never)).toEqual([cfg.prodInis[0]]);
  });

  it('restartNow recusa um manifest sem reinício adiado', async () => {
    const deployed = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    expect(deployed.ok).toBe(true);

    const restarted = await service.restartNow('ENV1', deployed.stamp!);
    expect(restarted.ok).toBe(false);
    expect(restarted.error).toMatch(/aplicado sem reinício|restartPending/i);
  });

  it('rollback e restart registram last-result com stamp operacional (retomada)', async () => {
    const deployed = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { restart: false, confirmCloneCompila: true },
    );
    expect(deployed.ok).toBe(true);

    const restarted = await service.restartNow('ENV1', deployed.stamp!);
    expect(restarted.ok).toBe(true);
    const rsLast = service.getLastRestartResult('ENV1');
    expect(rsLast).not.toBeNull();
    expect(rsLast!.result.ok).toBe(true);
    expect(rsLast!.stamp).toBeTruthy();

    const rolled = await service.rollback('ENV1', deployed.stamp!);
    expect(rolled.ok).toBe(true);
    const rbLast = service.getLastRollbackResult('ENV1');
    expect(rbLast).not.toBeNull();
    expect(rbLast!.result.ok).toBe(true);
    expect(rbLast!.stamp).toBeTruthy();
    // log da operação gravado no diretório do ambiente (a retomada lê via GET /log)
    const firstRbLine = String(rolled.log || '')
      .split('\n')
      .find((l) => l.trim());
    expect(firstRbLine).toBeTruthy();
    const rbLog = await service.deployLog('ENV1');
    expect(rbLog.lines).toContain(firstRbLine!);
    // lock liberado e sem kind pendente
    expect(service.getBusyKinds()).toEqual({});
    expect(service.getDeployStatus('ENV1').busy).toBe(false);
  });

  it('discover detecta caminhos distintos e sincronizados', async () => {
    const discovery = await service.discover('ENV1');
    expect(discovery.configured).toBe(true);
    // [ENV1] (pasta do .ini) + [ENV2] (C:\outro\rpo): pastas distintas com
    // conteúdo idêntico (fixture sincronizada) — 2 caminhos, sem divergência.
    expect(discovery.distinct).toHaveLength(2);
    expect(discovery.distinct.map((d) => d.folder).sort()).toEqual(
      [join(base, 'protheus-test', 'prod', 'rpo'), 'C:\\outro\\rpo'].sort(),
    );
    expect(new Set(discovery.distinct.map((d) => d.hash)).size).toBe(1);
    expect(discovery.divergent).toBe(false);
    expect(discovery.ok).toBe(true);
  });

  it('discover ignora arquivos mortos fora do RpoCustom (custom_old.rpo extra nao diverge)', async () => {
    const realBase = join(base, 'protheus-test');
    const folderA = join(realBase, 'prod', 'rpo');
    const folderB = join(base, 'protheus-test-dead', 'prod', 'rpo');
    const iniA = join(base, 'protheus-test-dead', 'a', 'appserver.ini');
    const iniB = join(base, 'protheus-test-dead', 'b', 'appserver.ini');
    mkdirSync(folderB, { recursive: true });
    mkdirSync(join(base, 'protheus-test-dead', 'a'), { recursive: true });
    mkdirSync(join(base, 'protheus-test-dead', 'b'), { recursive: true });
    // Efetivo identico nos dois lados; morto so no principal.
    writeFileSync(join(folderA, 'custom.rpo'), 'RPO-EFETIVO-IGUAL');
    writeFileSync(join(folderB, 'custom.rpo'), 'RPO-EFETIVO-IGUAL');
    writeFileSync(join(folderA, 'custom_old.rpo'), 'RESTO-MORTO-DIFERENTE');
    writeFileSync(join(folderA, 'tttm120.rpo'), 'OUTRO-RESTO');
    writeFileSync(
      iniA,
      '[General]\r\nPort=9002\r\n[ENV1]\r\nSourcePath=' +
        folderA +
        '\r\nRpoCustom=' +
        join(folderA, 'custom.rpo') +
        '\r\n',
    );
    writeFileSync(
      iniB,
      '[General]\r\nPort=9003\r\n[ENV1]\r\nSourcePath=' +
        folderB +
        '\r\nRpoCustom=' +
        join(folderB, 'custom.rpo') +
        '\r\n',
    );
    settings.set(
      'rpo.ENV1',
      JSON.stringify({
        ...buildConfigObject(realBase),
        prodInis: [iniA, iniB],
      }),
    );

    const discovery = await service.discover('ENV1');

    expect(discovery.distinct).toHaveLength(2);
    expect(discovery.divergent).toBe(false);
    expect(discovery.ok).toBe(true);
    expect(discovery.distinct[0].hash).toBe(discovery.distinct[1].hash);
    expect(discovery.distinct[0].fallback).toBe(false);
    expect(discovery.distinct[0].files).toEqual(['custom.rpo']);
  });

  it('discover diverge quando o RpoCustom efetivo tem conteudo diferente (com detalhe por arquivo)', async () => {
    const folderA = join(base, 'protheus-test-diff', 'a', 'rpo');
    const folderB = join(base, 'protheus-test-diff', 'b', 'rpo');
    const iniA = join(base, 'protheus-test-diff', 'a', 'appserver.ini');
    const iniB = join(base, 'protheus-test-diff', 'b', 'appserver.ini');
    mkdirSync(folderA, { recursive: true });
    mkdirSync(folderB, { recursive: true });
    writeFileSync(join(folderA, 'custom.rpo'), 'RPO-VERSAO-A');
    writeFileSync(join(folderB, 'custom.rpo'), 'RPO-VERSAO-B');
    writeFileSync(
      iniA,
      '[General]\r\nPort=9002\r\n[ENV1]\r\nSourcePath=' +
        folderA +
        '\r\nRpoCustom=' +
        join(folderA, 'custom.rpo') +
        '\r\n',
    );
    writeFileSync(
      iniB,
      '[General]\r\nPort=9003\r\n[ENV1]\r\nSourcePath=' +
        folderB +
        '\r\nRpoCustom=' +
        join(folderB, 'custom.rpo') +
        '\r\n',
    );
    const realBase = join(base, 'protheus-test');
    settings.set(
      'rpo.ENV1',
      JSON.stringify({
        ...buildConfigObject(realBase),
        prodInis: [iniA, iniB],
      }),
    );

    const discovery = await service.discover('ENV1');

    expect(discovery.distinct).toHaveLength(2);
    expect(discovery.divergent).toBe(true);
    expect(discovery.ok).toBe(false);
    const block = discovery.items.find((i) => i.level === 'block');
    expect(block).toBeDefined();
    expect(block!.message).toContain('RPOs fora de sincronia');
    expect(block!.message).toContain('custom.rpo');
    expect(block!.message).toContain('≠');
  });

  it('discover NAO diverge quando o RpoCustom tem o mesmo conteudo com case diferente (FS Windows case-insensitive)', async () => {
    // Falso-positivo real: um .ini declara RpoCustom=custom.rpo e outro
    // CUSTOM.RPO — mesmo arquivo no Windows, mas o hash agregado divergia
    // porque o case original entrava no hash.update.
    const folderA = join(base, 'protheus-test-case', 'a', 'rpo');
    const folderB = join(base, 'protheus-test-case', 'b', 'rpo');
    const iniA = join(base, 'protheus-test-case', 'a', 'appserver.ini');
    const iniB = join(base, 'protheus-test-case', 'b', 'appserver.ini');
    mkdirSync(folderA, { recursive: true });
    mkdirSync(folderB, { recursive: true });
    writeFileSync(join(folderA, 'custom.rpo'), 'RPO-EFETIVO-IGUAL');
    writeFileSync(join(folderB, 'CUSTOM.RPO'), 'RPO-EFETIVO-IGUAL');
    writeFileSync(
      iniA,
      '[General]\r\nPort=9002\r\n[ENV1]\r\nSourcePath=' +
        folderA +
        '\r\nRpoCustom=' +
        join(folderA, 'custom.rpo') +
        '\r\n',
    );
    writeFileSync(
      iniB,
      '[General]\r\nPort=9003\r\n[ENV1]\r\nSourcePath=' +
        folderB +
        '\r\nRpoCustom=' +
        join(folderB, 'CUSTOM.RPO') +
        '\r\n',
    );
    const realBase = join(base, 'protheus-test');
    settings.set(
      'rpo.ENV1',
      JSON.stringify({
        ...buildConfigObject(realBase),
        prodInis: [iniA, iniB],
      }),
    );

    const discovery = await service.discover('ENV1');

    expect(discovery.distinct).toHaveLength(2);
    expect(discovery.divergent).toBe(false);
    expect(discovery.ok).toBe(true);
    expect(discovery.distinct[0].hash).toBe(discovery.distinct[1].hash);
    expect(discovery.distinct[0].fallback).toBe(false);
    expect(discovery.distinct[1].fallback).toBe(false);
  });

  it('discover DIVERGE quando o RpoCustom tem conteudo diferente (mesmo tamanho)', async () => {
    const folderA = join(base, 'protheus-test-content', 'a', 'rpo');
    const folderB = join(base, 'protheus-test-content', 'b', 'rpo');
    const iniA = join(base, 'protheus-test-content', 'a', 'appserver.ini');
    const iniB = join(base, 'protheus-test-content', 'b', 'appserver.ini');
    mkdirSync(folderA, { recursive: true });
    mkdirSync(folderB, { recursive: true });
    writeFileSync(join(folderA, 'custom.rpo'), 'RPO-VERSAO-AAAA');
    writeFileSync(join(folderB, 'custom.rpo'), 'RPO-VERSAO-BBBB');
    writeFileSync(
      iniA,
      '[General]\r\nPort=9002\r\n[ENV1]\r\nSourcePath=' +
        folderA +
        '\r\nRpoCustom=' +
        join(folderA, 'custom.rpo') +
        '\r\n',
    );
    writeFileSync(
      iniB,
      '[General]\r\nPort=9003\r\n[ENV1]\r\nSourcePath=' +
        folderB +
        '\r\nRpoCustom=' +
        join(folderB, 'custom.rpo') +
        '\r\n',
    );
    const realBase = join(base, 'protheus-test');
    settings.set(
      'rpo.ENV1',
      JSON.stringify({
        ...buildConfigObject(realBase),
        prodInis: [iniA, iniB],
      }),
    );

    const discovery = await service.discover('ENV1');

    expect(discovery.distinct).toHaveLength(2);
    expect(discovery.divergent).toBe(true);
    expect(discovery.ok).toBe(false);
    expect(discovery.distinct[0].hash).not.toBe(discovery.distinct[1].hash);
    const block = discovery.items.find((i) => i.level === 'block');
    expect(block).toBeDefined();
    expect(block!.message).toContain('RPOs fora de sincronia');
    expect(block!.message).toContain('custom.rpo');
    // mensagem enxuta: só o arquivo que difere, hash curto de 8 chars e
    // pastas — o hash completo/tamanho ficou para o diagnóstico de suporte
    expect(block!.message).toContain('≠');
    expect(block!.message).toMatch(/[0-9a-f]{8}/);
    expect(block!.message).not.toContain('sha256=');
    expect(block!.message).not.toContain('bytes');
  });

  it('discover DIVERGE quando os tamanhos do RpoCustom diferem', async () => {
    const folderA = join(base, 'protheus-test-size', 'a', 'rpo');
    const folderB = join(base, 'protheus-test-size', 'b', 'rpo');
    const iniA = join(base, 'protheus-test-size', 'a', 'appserver.ini');
    const iniB = join(base, 'protheus-test-size', 'b', 'appserver.ini');
    mkdirSync(folderA, { recursive: true });
    mkdirSync(folderB, { recursive: true });
    writeFileSync(join(folderA, 'custom.rpo'), 'RPO-CURTO');
    writeFileSync(
      join(folderB, 'custom.rpo'),
      'RPO-BEM-MAIS-LONGO-QUE-O-OUTRO',
    );
    writeFileSync(
      iniA,
      '[General]\r\nPort=9002\r\n[ENV1]\r\nSourcePath=' +
        folderA +
        '\r\nRpoCustom=' +
        join(folderA, 'custom.rpo') +
        '\r\n',
    );
    writeFileSync(
      iniB,
      '[General]\r\nPort=9003\r\n[ENV1]\r\nSourcePath=' +
        folderB +
        '\r\nRpoCustom=' +
        join(folderB, 'custom.rpo') +
        '\r\n',
    );
    const realBase = join(base, 'protheus-test');
    settings.set(
      'rpo.ENV1',
      JSON.stringify({
        ...buildConfigObject(realBase),
        prodInis: [iniA, iniB],
      }),
    );

    const discovery = await service.discover('ENV1');

    expect(discovery.distinct).toHaveLength(2);
    expect(discovery.divergent).toBe(true);
    expect(discovery.ok).toBe(false);
    const block = discovery.items.find((i) => i.level === 'block');
    expect(block).toBeDefined();
    // mensagem enxuta: só o arquivo que difere, com hash curto de 8 chars
    // e as pastas — sem tamanho/sha256 cheio (isso fica no diagnóstico)
    expect(block!.message).toContain('custom.rpo');
    expect(block!.message).toContain('≠');
    expect(block!.message).toMatch(/[0-9a-f]{8}/);
  });

  it('discover usa fallback da pasta inteira sem RpoCustom legivel', async () => {
    const folderA = join(base, 'protheus-test-fb', 'a', 'rpo');
    const folderB = join(base, 'protheus-test-fb', 'b', 'rpo');
    const iniA = join(base, 'protheus-test-fb', 'a', 'appserver.ini');
    const iniB = join(base, 'protheus-test-fb', 'b', 'appserver.ini');
    mkdirSync(folderA, { recursive: true });
    mkdirSync(folderB, { recursive: true });
    writeFileSync(join(folderA, 'dominio.rpo'), 'MESMO-CONTEUDO');
    writeFileSync(join(folderB, 'dominio.rpo'), 'MESMO-CONTEUDO');
    writeFileSync(
      iniA,
      '[General]\r\nPort=9002\r\n[ENV1]\r\nSourcePath=' + folderA + '\r\n',
    );
    writeFileSync(
      iniB,
      '[General]\r\nPort=9003\r\n[ENV1]\r\nSourcePath=' + folderB + '\r\n',
    );
    const realBase = join(base, 'protheus-test');
    settings.set(
      'rpo.ENV1',
      JSON.stringify({
        ...buildConfigObject(realBase),
        prodInis: [iniA, iniB],
      }),
    );

    const synced = await service.discover('ENV1');
    expect(synced.distinct).toHaveLength(2);
    expect(synced.divergent).toBe(false);
    expect(synced.distinct[0].fallback).toBe(true);
    expect(synced.distinct[0].files).toEqual([]);

    // No fallback a pasta inteira conta: arquivo extra diverge como antes.
    writeFileSync(join(folderA, 'custom_old.rpo'), 'RESTO-EXTRA');
    const diverged = await service.discover('ENV1');
    expect(diverged.divergent).toBe(true);
  });

  it('separateRpoEnvironments retorna [] quando tudo compartilha o mesmo SourcePath (cenário 1)', async () => {
    const separate = await service.separateRpoEnvironments('ENV1');
    expect(separate).toEqual([]);
  });

  it('separateRpoEnvironments detecta ambiente com RPO separado via ::ENV (cenário 2)', async () => {
    const realBase = join(base, 'protheus-test');
    const prodIni = join(realBase, 'prod', 'BIN', 'appserver.ini');
    settings.set(
      'rpo.ENV1',
      JSON.stringify({
        ...buildConfigObject(realBase),
        // Principal escopado via ::ENV (sem sufixo o principal abrangeria
        // TODAS as seções do .ini, incluindo a ENV2 — cenário 1, não 2).
        prodInis: [`${prodIni}::ENV1`, `${prodIni}::ENV2`],
        primaryProdIni: `${prodIni}::ENV1`,
      }),
    );
    const separate = await service.separateRpoEnvironments('ENV1');
    expect(separate).toHaveLength(1);
    expect(separate[0].environment).toBe('ENV2');
    expect(separate[0].ini).toBe(prodIni);
    expect(separate[0].folder).toBe('C:\\outro\\rpo');
    expect(separate[0].service).toBe('prodsvc');
  });

  it('dryRun expõe separateRpos para a confirmação do agendamento', async () => {
    const realBase = join(base, 'protheus-test');
    const prodIni = join(realBase, 'prod', 'BIN', 'appserver.ini');
    settings.set(
      'rpo.ENV1',
      JSON.stringify({
        ...buildConfigObject(realBase),
        // Mesmo escopo do cenário 2 acima: principal = ENV1, separada = ENV2.
        prodInis: [`${prodIni}::ENV1`, `${prodIni}::ENV2`],
        primaryProdIni: `${prodIni}::ENV1`,
      }),
    );
    const dry = await service.dryRun('ENV1', []);
    expect(Array.isArray(dry.separateRpos)).toBe(true);
    expect(dry.separateRpos.map((s) => s.environment)).toEqual(['ENV2']);
  });

  it('separateRpos com stamp usa os secundários do manifest (rollback)', async () => {
    const realBase = join(base, 'protheus-test');
    const prodIni = join(realBase, 'prod', 'BIN', 'appserver.ini');
    const stamp = '2026-09-08_1010';
    const dir = join(base, 'data', 'rpo', 'ENV1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `rpo_${stamp}.json`),
      JSON.stringify({
        environmentId: 'ENV1',
        stamp,
        rpoFolder: join(realBase, 'prod', 'rpo'),
        newFolders: [],
        inis: [],
        secondaryOverwrites: [{ ini: prodIni, folder: 'C:\\outro\\rpo' }],
      }),
    );
    const separate = await service.separateRpos('ENV1', stamp);
    expect(separate).toHaveLength(1);
    expect(separate[0].environment).toBe('ENV2');
    expect(separate[0].ini).toBe(prodIni);
    expect(separate[0].service).toBe('prodsvc');
  });

  it('retorna check sem configuração com bloqueio', async () => {
    const noConfig = new RpoDeployService(
      fakeSc,
      audit as unknown as AuditLogService,
      makeSettings(),
      notify as unknown as NotifyService,
    );
    noConfig.runner = service.runner;
    pacaConfig.dataDir = join(base, 'data');

    const check = await noConfig.check('ENV1');
    expect(check.configured).toBe(false);
    expect(check.ok).toBe(false);
    expect(check.items[0].level).toBe('block');
  });

  it('stampNow gera rpo_AAAA-MM-DD_HHMM', () => {
    const stamp = stampNow();
    expect(stamp).toMatch(/^\d{4}-\d{2}-\d{2}_\d{4}$/);
  });

  it('rpoFolderNameFor herda o prefixo da pasta antiga antes do "_"', () => {
    expect(
      rpoFolderNameFor(
        'C:\\TOTVS\\Protheus\\apo\\apo_exclusivo',
        '2026-08-19_0506',
      ),
    ).toBe('apo_2026-08-19_0506');
    expect(
      rpoFolderNameFor('C:\\TOTVS\\Protheus\\apo', '2026-08-19_0506'),
    ).toBe('apo_2026-08-19_0506');
    expect(rpoFolderNameFor('C:\\rpo', '2026-08-19_0506')).toBe(
      'rpo_2026-08-19_0506',
    );
  });

  it('rpoAnchorFolder reconhece carimbo AAAAMMDD-HHMMSS (pasta de outro processo) como pasta de versão', () => {
    // Caso real do cliente: pasta antiga "20261020-121522" e a versão do PACA
    // aninhada dentro dela. A âncora é sempre a pasta-pai do agrupamento.
    const apoProd = 'C:\\Totvs12\\PROTHEUS2210\\PRODUCAO\\APO\\APO_PROD';
    expect(rpoAnchorFolder(`${apoProd}\\20261020-121522`)).toBe(apoProd);
    expect(
      rpoAnchorFolder(
        `${apoProd}\\20261020-121522\\20261020-121522_2026-10-28_0020`,
      ),
    ).toBe(apoProd);
    // sufixo de carimbo também vale, e o padrão antigo continua valendo
    expect(rpoAnchorFolder(`${apoProd}\\apo_20261020-121522`)).toBe(apoProd);
    expect(rpoAnchorFolder(`${apoProd}\\apo_2026-08-19_1710`)).toBe(apoProd);
    // pasta comum (sem carimbo) é a própria âncora
    expect(rpoAnchorFolder(apoProd)).toBe(apoProd);
    // número de versão curto não é carimbo
    expect(rpoAnchorFolder('C:\\TOTVS\\apo\\2210')).toBe(
      'C:\\TOTVS\\apo\\2210',
    );
  });

  it('rpoAnchorFolder: a Pasta base das versões vence a heurística quando contém o RPO atual', () => {
    const base = 'C:\\Clientes\\X\\RPO';
    expect(rpoAnchorFolder(`${base}\\layout_estranho\\v1`, base)).toBe(base);
    expect(rpoAnchorFolder(base, base)).toBe(base);
    // case-insensitive, aceita barra final e barras mistas
    expect(
      rpoAnchorFolder('c:/clientes/x/rpo/v1', 'C:\\Clientes\\X\\RPO\\'),
    ).toBe('C:\\Clientes\\X\\RPO');
    // fora da base: ignora e usa a heurística
    expect(rpoAnchorFolder('C:\\Outro\\apo_2026-08-19_1710', base)).toBe(
      'C:\\Outro',
    );
    // prefixo de nome parecido não conta como "dentro" (RPO vs RPO2)
    expect(rpoAnchorFolder('C:\\Clientes\\X\\RPO2\\v1', base)).toBe(
      'C:\\Clientes\\X\\RPO2\\v1',
    );
  });

  it('rpoVersionPrefix/rpoFolderNameFor: carimbo puro herda o prefixo da âncora', () => {
    const anchor = 'C:\\TOTVS\\apo\\APO_PROD';
    expect(rpoVersionPrefix(`${anchor}\\20261020-121522`, anchor)).toBe('APO');
    expect(
      rpoFolderNameFor(`${anchor}\\20261020-121522`, '2026-10-28_0020', anchor),
    ).toBe('APO_2026-10-28_0020');
    // sem âncora informada, mantém o comportamento antigo
    expect(
      rpoFolderNameFor('C:\\rpo\\20261020-121522', '2026-10-28_0020'),
    ).toBe('20261020-121522_2026-10-28_0020');
    // prefixo normal não muda
    expect(rpoVersionPrefix(`${anchor}\\apo_2026-08-19_1710`, anchor)).toBe(
      'apo',
    );
  });

  it('normalizeVersionsBase tira espaços e barra final; vazio vira undefined', () => {
    expect(normalizeVersionsBase('  C:\\a\\b\\  ')).toBe('C:\\a\\b');
    expect(normalizeVersionsBase('   ')).toBeUndefined();
    expect(normalizeVersionsBase(undefined)).toBeUndefined();
    expect(normalizeVersionsBase(42)).toBeUndefined();
  });

  it('preserva bytes CP1252 não-ASCII ao reescrever o ini de produção', async () => {
    const prodIniPath = join(
      base,
      'protheus-test',
      'prod',
      'BIN',
      'appserver.ini',
    );
    const prodRpo = join(base, 'protheus-test', 'prod', 'rpo');
    // '—' (0x97) e 'ç'/'ã' só decodificam certo como CP1252; como UTF-8
    // (bug antigo) o 0x97 sozinho é sequência inválida e vira U+FFFD.
    const original =
      '; Configuração de produção — não remover\r\n' +
      '[General]\r\nBuildKillUsers=1\r\nPort=9002\r\n[ENV1]\r\nSourcePath=' +
      prodRpo +
      '\r\n[ENV2]\r\nSourcePath=C:\\outro\\rpo\r\n';
    writeFileSync(prodIniPath, iconv.encode(original, 'cp1252'));

    const result = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );

    expect(result.ok).toBe(true);
    const rewritten = iconv.decode(readFileSync(prodIniPath), 'cp1252');
    expect(rewritten).toContain('; Configuração de produção — não remover');
    expect(rewritten).not.toContain('\uFFFD');
  });

  it('cria uma pasta de RPO separada para cada prodIni com localização própria', async () => {
    const realBase2 = join(base, 'protheus-test2');
    const absProdIni2 = join(realBase2, 'prod', 'BIN', 'appserver.ini');
    const absProdRpo2 = join(realBase2, 'prod', 'rpo');
    mkdirSync(join(realBase2, 'prod', 'BIN'), { recursive: true });
    mkdirSync(absProdRpo2, { recursive: true });
    // Mesmo conteúdo do RPO de prod (necessário: a checagem de divergência
    // exige RPOs sincronizados entre os caminhos distintos).
    writeFileSync(join(absProdRpo2, 'dominio.rpo'), 'RPO-PROD');
    mkdirSync(join(absProdRpo2, 'sub'), { recursive: true });
    writeFileSync(join(absProdRpo2, 'sub', 'lib.dll'), 'LIB-PROD');
    writeFileSync(
      absProdIni2,
      '[General]\r\nPort=9003\r\n[ENV1]\r\nSourcePath=' + absProdRpo2 + '\r\n',
    );

    const cfgObj = buildConfigObject(join(base, 'protheus-test'));
    cfgObj.prodInis = [cfgObj.prodInis[0], absProdIni2];
    cfgObj.iniServices = {
      ...cfgObj.iniServices,
      [absProdIni2]: 'prodsvc2',
    };
    settings = makeSettings({ 'rpo.ENV1': JSON.stringify(cfgObj) });
    service = new RpoDeployService(
      fakeSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');
    service.runner = () =>
      Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });

    const result = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    expect(result.ok).toBe(true);

    const content1 = readFileSync(
      join(base, 'protheus-test', 'prod', 'BIN', 'appserver.ini'),
      'utf8',
    );
    const content2 = readFileSync(absProdIni2, 'utf8');
    const m1 = /SourcePath=(.*rpo_\d{4}-\d{2}-\d{2}_\d{4})/i.exec(content1);
    const m2 = /SourcePath=(.*rpo_\d{4}-\d{2}-\d{2}_\d{4})/i.exec(content2);
    expect(m1).not.toBeNull();
    // Secundário separado: sobrescrita direta, sem pasta versionada própria — SourcePath permanece o original
    expect(m2).toBeNull();
    const folder1 = m1![1];
    expect(dirname(folder1)).toBe(join(base, 'protheus-test', 'prod', 'rpo'));
    expect(content2).toContain(`SourcePath=${absProdRpo2}`);
    // secundário foi sobrescrito diretamente com conteúdo do compila (que é RPO-PROD)
    expect(readFileSync(join(absProdRpo2, 'dominio.rpo'), 'utf8')).toBe(
      'RPO-PROD',
    );
    // não foi criada pasta versionada para o secundário separado
    const entries2 = readdirSync(absProdRpo2, { withFileTypes: true });
    const versioned2 = entries2.filter(
      (e) => e.isDirectory() && /rpo_\d{4}-\d{2}-\d{2}_\d{4}/.test(e.name),
    );
    expect(versioned2).toHaveLength(0);
    // manifest registra sobrescrita de secundário
    const manifestPath = join(
      base,
      'data',
      'rpo',
      'ENV1',
      `rpo_${result.stamp}.json`,
    );
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      secondaryOverwrites?: Array<{ ini: string; folder: string }>;
    };
    expect(manifest.secondaryOverwrites).toBeDefined();
    expect(
      manifest.secondaryOverwrites!.some((s) => s.folder === absProdRpo2),
    ).toBe(true);
  });

  it('cria a pasta nova DENTRO do RPO antigo herdando o nome dele', async () => {
    // Cenário do usuário: RPO antigo em "...\apo\apo_exclusivo" vira
    // "...\apo\apo_exclusivo\apo_<stamp>".
    const realBase3 = join(base, 'protheus-test3');
    const absProdIni3 = join(realBase3, 'apo', 'BIN', 'appserver.ini');
    const absProdRpo3 = join(realBase3, 'apo', 'apo_exclusivo');
    mkdirSync(join(realBase3, 'apo', 'BIN'), { recursive: true });
    mkdirSync(absProdRpo3, { recursive: true });
    writeFileSync(join(absProdRpo3, 'dominio.rpo'), 'RPO-PROD');
    writeFileSync(
      absProdIni3,
      '[General]\r\nPort=9005\r\n[ENV1]\r\nSourcePath=' + absProdRpo3 + '\r\n',
    );

    const cfgObj = buildConfigObject(join(base, 'protheus-test'));
    cfgObj.prodInis = [absProdIni3];
    cfgObj.prodServices = ['prodsvc'];
    cfgObj.iniServices = { [absProdIni3]: 'prodsvc' };
    settings = makeSettings({ 'rpo.ENV1': JSON.stringify(cfgObj) });
    service = new RpoDeployService(
      fakeSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');
    service.runner = () =>
      Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });

    const result = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    expect(result.ok).toBe(true);

    const content = readFileSync(absProdIni3, 'utf8');
    const match = /SourcePath=(.*apo_\d{4}-\d{2}-\d{2}_\d{4})/i.exec(content);
    expect(match).not.toBeNull();
    const newFolder = match![1];
    expect(newFolder).toBe(join(absProdRpo3, `apo_${result.stamp}`));
    expect(dirname(newFolder)).toBe(absProdRpo3);
    expect(existsSync(newFolder)).toBe(true);
    expect(readFileSync(join(newFolder, 'dominio.rpo'), 'utf8')).toBe(
      'RPO-PROD',
    );
  });

  it('reverte o deploy quando um prodIni fica sem seção do ambiente entre o check() e a reescrita', async () => {
    // check() e resolveProd() leem os inis em momentos diferentes (com o
    // patchValidate/patchApply do advpls no meio, minutos de intervalo);
    // simula esse race esvaziando o 2º ini DENTRO do runner mock (depois do
    // resolveProd/discover, antes da reescrita). O 2º ini precisa estar válido
    // no resolveProd (seção com pasta existente, compartilhada com o
    // principal) — ini sem seção válida é ignorado pelo filtro de pasta
    // inexistente e nunca chega à fase de reescrita.
    const realBase2 = join(base, 'protheus-test2');
    const absProdIni2 = join(realBase2, 'prod', 'BIN', 'appserver.ini');
    const absProdRpo = join(base, 'protheus-test', 'prod', 'rpo');
    mkdirSync(join(realBase2, 'prod', 'BIN'), { recursive: true });
    writeFileSync(
      absProdIni2,
      '[General]\r\nPort=9003\r\n[ENV1]\r\nSourcePath=' + absProdRpo + '\r\n',
    );

    const cfgObj = buildConfigObject(join(base, 'protheus-test'));
    cfgObj.prodInis = [cfgObj.prodInis[0], absProdIni2];
    cfgObj.iniServices = {
      ...cfgObj.iniServices,
      [absProdIni2]: 'prodsvc2',
    };
    settings = makeSettings({ 'rpo.ENV1': JSON.stringify(cfgObj) });
    service = new RpoDeployService(
      fakeSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');
    service.check = () =>
      Promise.resolve({ ok: true, configured: true, items: [] });
    service.runner = () => {
      // Edição externa no meio do deploy: esvazia o 2º ini durante as fases
      // do advpls (após resolveProd/discover, antes da reescrita).
      writeFileSync(absProdIni2, '[General]\r\nPort=9003\r\n');
      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
    };

    const result = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );

    expect(result.ok).toBe(false);
    expect(result.rolledBack).toBe(true);
    expect(result.error).toContain(absProdIni2);

    const content1 = readFileSync(
      join(base, 'protheus-test', 'prod', 'BIN', 'appserver.ini'),
      'utf8',
    );
    expect(content1).not.toMatch(/rpo_\d/);
  });

  it('rejeita um segundo deploy do mesmo ambiente enquanto o primeiro está em andamento', async () => {
    let runnerEntered: () => void;
    const entered = new Promise<void>((resolve) => {
      runnerEntered = resolve;
    });
    let releaseFirstRun: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirstRun = resolve;
    });
    let calls = 0;
    service.runner = async () => {
      calls += 1;
      if (calls === 1) {
        runnerEntered();
        await gate;
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const first = service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    await entered;

    const second = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    expect(second.ok).toBe(false);
    expect(second.error).toContain('em andamento');
    expect(second.rolledBack).toBeUndefined();

    releaseFirstRun!();
    const firstResult = await first;
    expect(firstResult.ok).toBe(true);
  });

  it('libera o lock após o deploy terminar, permitindo o próximo', async () => {
    const first = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    expect(first.ok).toBe(true);

    const second = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    expect(second.ok).toBe(true);
    expect(second.error).toBeUndefined();
  });

  it('compila divergente sem confirmação: pede confirmação e não toca em nada', async () => {
    const patch = join(base, 'protheus-test', 'patch');
    const compilaRpo = join(base, 'protheus-test', 'compila', 'rpo');
    const prodRpo = join(base, 'protheus-test', 'prod', 'rpo');

    // fakeSc local registra paradas/subidas
    const calls: string[] = [];
    const trackedSc = {
      query: () => Promise.resolve({ found: true, state: 'RUNNING' as const }),
      start: () => {
        calls.push('start');
        return Promise.resolve({ found: true, state: 'RUNNING' as const });
      },
      stop: () => {
        calls.push('stop');
        return Promise.resolve({ found: true, state: 'STOPPED' as const });
      },
      restart: () =>
        Promise.resolve({ found: true, state: 'RUNNING' as const }),
    } as unknown as ScService;
    const svc = new RpoDeployService(
      trackedSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');
    svc.runner = () => Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });

    const result = await svc.deploy('ENV1', patch, 'web-ui', {});

    expect(result.ok).toBe(false);
    expect(result.requireConfirmation).toBeDefined();
    expect(result.requireConfirmation!.type).toBe('cloneCompila');
    expect(result.error).toMatch(/diferente do principal/i);
    // nada foi tocado: compila continua divergente, produção intacta e
    // nenhum serviço foi parado/subido
    expect(readFileSync(join(compilaRpo, 'dominio.rpo'), 'utf8')).toBe(
      'RPO-COMPILA-DIVERGENTE',
    );
    expect(readFileSync(join(prodRpo, 'dominio.rpo'), 'utf8')).toBe('RPO-PROD');
    expect(calls).toHaveLength(0);
  });

  it('compila sincronizado com a produção: pula a clonagem e segue direto', async () => {
    const patch = join(base, 'protheus-test', 'patch');
    const compilaRpo = join(base, 'protheus-test', 'compila', 'rpo');
    // compila IDÊNTICO à produção
    mkdirSync(join(compilaRpo, 'sub'), { recursive: true });
    writeFileSync(join(compilaRpo, 'dominio.rpo'), 'RPO-PROD');
    writeFileSync(join(compilaRpo, 'sub', 'lib.dll'), 'LIB-PROD');

    // fakeSc local registra paradas/subidas do compila + restarts por serviço
    const calls: string[] = [];
    const restarts: string[] = [];
    const trackedSc = {
      query: () => Promise.resolve({ found: true, state: 'RUNNING' as const }),
      start: () => {
        calls.push('start');
        return Promise.resolve({ found: true, state: 'RUNNING' as const });
      },
      stop: () => {
        calls.push('stop');
        return Promise.resolve({ found: true, state: 'STOPPED' as const });
      },
      restart: (name: string) => {
        restarts.push(name);
        return Promise.resolve({ found: true, state: 'RUNNING' as const });
      },
    } as unknown as ScService;
    const svc = new RpoDeployService(
      trackedSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');
    svc.runner = (command, args) => {
      const scriptPath = args.find((a) => a.endsWith('.ini')) ?? '';
      scriptsSeen.push(readFileSync(scriptPath));
      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
    };

    const result = await svc.deploy('ENV1', patch, 'web-ui', {});

    expect(result.ok).toBe(true);
    // nenhum serviço foi parado/subido: clonagem dispensada
    expect(calls).toHaveLength(0);
    // restart do compila removido (redundante/nocivo p/ ambiente-irmão),
    // mas restart de produção mantido
    expect(restarts.filter((n) => n === 'compila')).toHaveLength(0);
    expect(restarts).toContain('prodsvc');
    // patch aplicado no compila (que segue sincronizado + patch)
    const applied = readFileSync(
      join(base, 'protheus-test', 'compila', 'rpo', 'dominio.rpo'),
      'utf8',
    );
    expect(applied).toContain('RPO-PROD');
    // promoção normal acontece
    expect(result.folder).toBeDefined();
    expect(result.stamp).toBeDefined();
  });

  it('compila divergente com confirmação: clona a produção e aplica o patch', async () => {
    const patch = join(base, 'protheus-test', 'patch');
    const compilaRpo = join(base, 'protheus-test', 'compila', 'rpo');

    // fakeSc local registra paradas/subidas do compila
    const calls: string[] = [];
    const trackedSc = {
      query: () => Promise.resolve({ found: true, state: 'RUNNING' as const }),
      start: () => {
        calls.push('start');
        return Promise.resolve({ found: true, state: 'RUNNING' as const });
      },
      stop: () => {
        calls.push('stop');
        return Promise.resolve({ found: true, state: 'STOPPED' as const });
      },
      restart: () =>
        Promise.resolve({ found: true, state: 'RUNNING' as const }),
    } as unknown as ScService;
    const svc = new RpoDeployService(
      trackedSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');
    svc.runner = (command, args) => {
      const scriptPath = args.find((a) => a.endsWith('.ini')) ?? '';
      scriptsSeen.push(readFileSync(scriptPath));
      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
    };

    const result = await svc.deploy('ENV1', patch, 'web-ui', {
      confirmCloneCompila: true,
    });

    expect(result.ok).toBe(true);
    // compila clonado da produção antes de aplicar
    expect(readFileSync(join(compilaRpo, 'dominio.rpo'), 'utf8')).toBe(
      'RPO-PROD',
    );
    // serviços do compila foram parados e subidos
    expect(calls).toEqual(['stop', 'start']);
  });

  it('promoção copia os efetivos + irmãos *.rpo (não-.rpo NÃO vai)', async () => {
    const root = join(base, 'protheus-test-select');
    const compilaRpo = join(root, 'compila', 'rpo');
    const prodRpo = join(root, 'prod', 'rpo');
    mkdirSync(join(root, 'compila', 'BIN'), { recursive: true });
    mkdirSync(join(root, 'prod', 'BIN'), { recursive: true });
    mkdirSync(compilaRpo, { recursive: true });
    mkdirSync(prodRpo, { recursive: true });
    mkdirSync(join(prodRpo, 'sub'), { recursive: true });
    mkdirSync(join(compilaRpo, 'sub'), { recursive: true });
    writeFileSync(join(prodRpo, 'custom.rpo'), 'RPO-EFETIVO');
    writeFileSync(join(prodRpo, 'resto_morto.rpo'), 'JUNK');
    writeFileSync(join(prodRpo, 'sub', 'junk.dll'), 'JUNK');
    writeFileSync(join(compilaRpo, 'custom.rpo'), 'RPO-DIVERGENTE');
    writeFileSync(join(compilaRpo, 'resto_compila.rpo'), 'JUNK-COMPILA');
    writeFileSync(join(compilaRpo, 'sub', 'keep.dll'), 'KEEP');
    const compilaIni = join(root, 'compila', 'BIN', 'appserver.ini');
    const prodIni = join(root, 'prod', 'BIN', 'appserver.ini');
    writeFileSync(
      compilaIni,
      '[General]\r\nPort=9011\r\n[TDS]\r\nAllowApplyPatch=*\r\n[ENV1]\r\nSourcePath=' +
        compilaRpo +
        '\r\nRpoCustom=' +
        join(compilaRpo, 'custom.rpo') +
        '\r\n',
    );
    writeFileSync(
      prodIni,
      '[General]\r\nPort=9012\r\n[ENV1]\r\nSourcePath=' +
        prodRpo +
        '\r\nRpoCustom=' +
        join(prodRpo, 'custom.rpo') +
        '\r\n',
    );
    const cfgObj = buildConfigObject(join(base, 'protheus-test'));
    cfgObj.compilaIni = compilaIni;
    cfgObj.prodInis = [prodIni];
    cfgObj.prodServices = ['prodsvc'];
    cfgObj.iniServices = { [prodIni]: 'prodsvc' };
    settings = makeSettings({ 'rpo.ENV1': JSON.stringify(cfgObj) });
    service = new RpoDeployService(
      fakeSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');
    service.runner = () =>
      Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });

    const result = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    expect(result.ok).toBe(true);

    // sincronização do compila (clone a partir do principal): efetivo
    // atualizado, irmão *.rpo da origem viaja junto, estranho pré-existente
    // no destino intacto, não-.rpo NÃO vem
    expect(readFileSync(join(compilaRpo, 'custom.rpo'), 'utf8')).toBe(
      'RPO-EFETIVO',
    );
    expect(readFileSync(join(compilaRpo, 'resto_compila.rpo'), 'utf8')).toBe(
      'JUNK-COMPILA',
    );
    expect(readFileSync(join(compilaRpo, 'sub', 'keep.dll'), 'utf8')).toBe(
      'KEEP',
    );
    expect(readFileSync(join(compilaRpo, 'resto_morto.rpo'), 'utf8')).toBe(
      'JUNK',
    );
    expect(existsSync(join(compilaRpo, 'sub', 'junk.dll'))).toBe(false);

    // pasta nova versionada do principal: efetivos + irmãos *.rpo
    const content = readFileSync(prodIni, 'utf8');
    const match = /SourcePath=(.*rpo_\d{4}-\d{2}-\d{2}_\d{4})/i.exec(content);
    expect(match).not.toBeNull();
    const newFolder = match![1];
    expect(readFileSync(join(newFolder, 'custom.rpo'), 'utf8')).toBe(
      'RPO-EFETIVO',
    );
    expect(readFileSync(join(newFolder, 'resto_morto.rpo'), 'utf8')).toBe(
      'JUNK',
    );
    expect(existsSync(join(newFolder, 'sub'))).toBe(false);
    // RpoCustom anda junto com o SourcePath para a pasta nova
    expect(content).toContain(`RpoCustom=${join(newFolder, 'custom.rpo')}`);
  });

  it('secundário sobrescrito com efetivos + irmãos *.rpo (caso tttm120)', async () => {
    const root = join(base, 'protheus-test-select-sec');
    const compilaRpo = join(root, 'compila', 'rpo');
    const prodRpo = join(root, 'prod', 'rpo');
    const secRpo = join(root, 'sec', 'rpo');
    mkdirSync(join(root, 'compila', 'BIN'), { recursive: true });
    mkdirSync(join(root, 'prod', 'BIN'), { recursive: true });
    mkdirSync(join(root, 'sec', 'BIN'), { recursive: true });
    mkdirSync(compilaRpo, { recursive: true });
    mkdirSync(prodRpo, { recursive: true });
    mkdirSync(secRpo, { recursive: true });
    writeFileSync(join(prodRpo, 'custom.rpo'), 'RPO-EFETIVO');
    writeFileSync(join(prodRpo, 'resto_morto.rpo'), 'JUNK');
    writeFileSync(join(compilaRpo, 'custom.rpo'), 'RPO-EFETIVO');
    writeFileSync(join(compilaRpo, 'tttm120.rpo'), 'REPOSITORIO-IRMAO');
    writeFileSync(join(secRpo, 'custom.rpo'), 'RPO-EFETIVO');
    writeFileSync(join(secRpo, 'resto_sec.rpo'), 'JUNK-SEC');
    const compilaIni = join(root, 'compila', 'BIN', 'appserver.ini');
    const prodIni = join(root, 'prod', 'BIN', 'appserver.ini');
    const secIni = join(root, 'sec', 'BIN', 'appserver.ini');
    writeFileSync(
      compilaIni,
      '[General]\r\nPort=9011\r\n[TDS]\r\nAllowApplyPatch=*\r\n[ENV1]\r\nSourcePath=' +
        compilaRpo +
        '\r\nRpoCustom=' +
        join(compilaRpo, 'custom.rpo') +
        '\r\n',
    );
    writeFileSync(
      prodIni,
      '[General]\r\nPort=9012\r\n[ENV1]\r\nSourcePath=' +
        prodRpo +
        '\r\nRpoCustom=' +
        join(prodRpo, 'custom.rpo') +
        '\r\n',
    );
    writeFileSync(
      secIni,
      '[General]\r\nPort=9013\r\n[ENV1]\r\nSourcePath=' +
        secRpo +
        '\r\nRpoCustom=' +
        join(secRpo, 'custom.rpo') +
        '\r\n',
    );
    const cfgObj = buildConfigObject(join(base, 'protheus-test'));
    cfgObj.compilaIni = compilaIni;
    cfgObj.prodInis = [prodIni, secIni];
    cfgObj.prodServices = ['prodsvc', 'secsvcsvc'];
    cfgObj.iniServices = { [prodIni]: 'prodsvc', [secIni]: 'secsvcsvc' };
    settings = makeSettings({ 'rpo.ENV1': JSON.stringify(cfgObj) });
    service = new RpoDeployService(
      fakeSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');
    service.runner = () =>
      Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });

    const result = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    expect(result.ok).toBe(true);

    // secundário sobrescrito com efetivo + irmãos *.rpo da origem (o rm
    // prévio apaga tudo, a cópia repõe custom + tttm irmão; o resto local
    // que não existe na origem NÃO volta)
    expect(readFileSync(join(secRpo, 'custom.rpo'), 'utf8')).toBe(
      'RPO-EFETIVO',
    );
    expect(readFileSync(join(secRpo, 'tttm120.rpo'), 'utf8')).toBe(
      'REPOSITORIO-IRMAO',
    );
    expect(existsSync(join(secRpo, 'resto_sec.rpo'))).toBe(false);
    expect(existsSync(join(secRpo, 'resto_morto.rpo'))).toBe(false);
    // manifest registra a sobrescrita
    const manifest = await service.loadManifest('ENV1', result.stamp!);
    expect(
      manifest?.secondaryOverwrites?.some((s) => s.folder === secRpo),
    ).toBe(true);
  });

  it('backup atômico do secundário continua integral (rollback restaura até o resto)', async () => {
    const root = join(base, 'protheus-test-select-bkp');
    const compilaRpo = join(root, 'compila', 'rpo');
    const prodRpo = join(root, 'prod', 'rpo');
    const secRpo = join(root, 'sec', 'rpo');
    mkdirSync(join(root, 'compila', 'BIN'), { recursive: true });
    mkdirSync(join(root, 'prod', 'BIN'), { recursive: true });
    mkdirSync(join(root, 'sec', 'BIN'), { recursive: true });
    mkdirSync(compilaRpo, { recursive: true });
    mkdirSync(prodRpo, { recursive: true });
    mkdirSync(secRpo, { recursive: true });
    writeFileSync(join(prodRpo, 'custom.rpo'), 'RPO-EFETIVO');
    writeFileSync(join(compilaRpo, 'custom.rpo'), 'RPO-EFETIVO');
    writeFileSync(join(secRpo, 'custom.rpo'), 'RPO-EFETIVO');
    writeFileSync(join(secRpo, 'resto_sec.rpo'), 'JUNK-SEC');
    const compilaIni = join(root, 'compila', 'BIN', 'appserver.ini');
    const prodIni = join(root, 'prod', 'BIN', 'appserver.ini');
    const secIni = join(root, 'sec', 'BIN', 'appserver.ini');
    writeFileSync(
      compilaIni,
      '[General]\r\nPort=9011\r\n[TDS]\r\nAllowApplyPatch=*\r\n[ENV1]\r\nSourcePath=' +
        compilaRpo +
        '\r\nRpoCustom=' +
        join(compilaRpo, 'custom.rpo') +
        '\r\n',
    );
    writeFileSync(
      prodIni,
      '[General]\r\nPort=9012\r\n[ENV1]\r\nSourcePath=' +
        prodRpo +
        '\r\nRpoCustom=' +
        join(prodRpo, 'custom.rpo') +
        '\r\n',
    );
    writeFileSync(
      secIni,
      '[General]\r\nPort=9013\r\n[ENV1]\r\nSourcePath=' +
        secRpo +
        '\r\nRpoCustom=' +
        join(secRpo, 'custom.rpo') +
        '\r\n',
    );
    const cfgObj = buildConfigObject(join(base, 'protheus-test'));
    cfgObj.compilaIni = compilaIni;
    cfgObj.prodInis = [prodIni, secIni];
    cfgObj.prodServices = ['prodsvc', 'secsvcsvc'];
    cfgObj.iniServices = { [prodIni]: 'prodsvc', [secIni]: 'secsvcsvc' };
    settings = makeSettings({ 'rpo.ENV1': JSON.stringify(cfgObj) });
    service = new RpoDeployService(
      fakeSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');
    service.runner = () =>
      Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });

    // Falha simulada SÓ na sobrescrita do secundário (depois do rm): o
    // rollback atômico restaura a pasta a partir do backup.
    const origCopy = (
      service as unknown as {
        copyRpoFiles: (s: string, d: string, f: string[]) => Promise<number>;
      }
    ).copyRpoFiles.bind(service);
    const copySpy = jest
      .spyOn(
        service as unknown as {
          copyRpoFiles: (s: string, d: string, f: string[]) => Promise<number>;
        },
        'copyRpoFiles',
      )
      .mockImplementation((src: string, dest: string, files: string[]) => {
        if (dest.toLowerCase() === secRpo.toLowerCase()) {
          return Promise.reject(new Error('falha simulada na sobrescrita'));
        }
        return origCopy(src, dest, files);
      });

    const result = await service.deploy(
      'ENV1',
      join(base, 'protheus-test', 'patch'),
      'web-ui',
      { confirmCloneCompila: true },
    );
    copySpy.mockRestore();

    expect(result.ok).toBe(false);
    expect(result.rolledBack).toBe(true);
    // backup era integral: o resto voltou junto na restauração (se o backup
    // fosse seletivo, resto_sec.rpo teria sumido no rm sem volta)
    expect(readFileSync(join(secRpo, 'resto_sec.rpo'), 'utf8')).toBe(
      'JUNK-SEC',
    );
    expect(readFileSync(join(secRpo, 'custom.rpo'), 'utf8')).toBe(
      'RPO-EFETIVO',
    );
  });

  describe('disco cheio no backup do secundário', () => {
    function setupSecondary(
      name: string,
      withSlave = false,
      secNoCustom = false,
    ) {
      const root = join(base, name);
      const compilaRpo = join(root, 'compila', 'rpo');
      const prodRpo = join(root, 'prod', 'rpo');
      const secRpo = join(root, 'sec', 'rpo');
      for (const d of ['compila', 'prod', 'sec']) {
        mkdirSync(join(root, d, 'BIN'), { recursive: true });
      }
      for (const d of [compilaRpo, prodRpo, secRpo]) {
        mkdirSync(d, { recursive: true });
        writeFileSync(join(d, 'custom.rpo'), 'RPO-EFETIVO');
      }
      const ini = (dir: string, port: number, rpo: string, extra = '') =>
        `[General]\r\nPort=${port}\r\n${extra}[ENV1]\r\nSourcePath=${rpo}\r\nRpoCustom=${join(rpo, 'custom.rpo')}\r\n`;
      const compilaIni = join(root, 'compila', 'BIN', 'appserver.ini');
      const prodIni = join(root, 'prod', 'BIN', 'appserver.ini');
      const secIni = join(root, 'sec', 'BIN', 'appserver.ini');
      writeFileSync(
        compilaIni,
        ini('compila', 9011, compilaRpo, '[TDS]\r\nAllowApplyPatch=*\r\n'),
      );
      writeFileSync(prodIni, ini('prod', 9012, prodRpo));
      writeFileSync(
        secIni,
        secNoCustom
          ? ini('sec', 9013, secRpo).replace('RpoCustom=', ';RpoCustom=')
          : ini('sec', 9013, secRpo),
      );
      // REST do cliente real: sem RpoCustom e com o tttm120.rpo próprio na pasta
      if (secNoCustom)
        writeFileSync(join(secRpo, 'tttm120.rpo'), 'RPO-PROPRIO');
      const cfgObj = buildConfigObject(join(base, 'protheus-test'));
      cfgObj.compilaIni = compilaIni;
      cfgObj.prodInis = [prodIni, secIni];
      cfgObj.prodServices = ['prodsvc', 'secsvcsvc'];
      cfgObj.iniServices = { [prodIni]: 'prodsvc', [secIni]: 'secsvcsvc' };
      if (withSlave) {
        // slave: outro appserver PRINCIPAL (mesmo RPO do principal, INI reapontado junto)
        const slaveIni = join(root, 'prod', 'BIN', 'slave', 'appserver.ini');
        mkdirSync(join(root, 'prod', 'BIN', 'slave'), { recursive: true });
        writeFileSync(slaveIni, ini('slave', 9014, prodRpo));
        cfgObj.prodInis = [prodIni, slaveIni, secIni];
        cfgObj.prodServices = ['prodsvc', 'slavesvc', 'secsvcsvc'];
        cfgObj.iniServices = {
          [prodIni]: 'prodsvc',
          [slaveIni]: 'slavesvc',
          [secIni]: 'secsvcsvc',
        };
      }
      const sc = {
        ...(fakeSc as unknown as Record<string, unknown>),
        stop: jest.fn(() =>
          Promise.resolve({ found: true, state: 'STOPPED' as const }),
        ),
        restart: jest.fn(() =>
          Promise.resolve({ found: true, state: 'RUNNING' as const }),
        ),
        start: jest.fn(() =>
          Promise.resolve({ found: true, state: 'RUNNING' as const }),
        ),
      };
      settings = makeSettings({ 'rpo.ENV1': JSON.stringify(cfgObj) });
      service = new RpoDeployService(
        sc as unknown as ScService,
        audit as unknown as AuditLogService,
        settings,
        notify as unknown as NotifyService,
      );
      pacaConfig.dataDir = join(base, 'data');
      service.runner = () =>
        Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      return { sc, secRpo };
    }
    type Priv = {
      cloneFolder: (s: string, d: string) => Promise<void>;
      freeBytesOn: (f: string) => Promise<number | null>;
    };

    it('ENOSPC no backup: mensagem diz o disco, reverte e religa o serviço do secundário que foi parado', async () => {
      const { sc, secRpo } = setupSecondary('enospc-bkp');
      const enospc = Object.assign(
        new Error('ENOSPC: no space left on device, copyfile'),
        { code: 'ENOSPC' },
      );
      const spy = jest
        .spyOn(service as unknown as Priv, 'cloneFolder')
        .mockRejectedValue(enospc);
      const result = await service.deploy(
        'ENV1',
        join(base, 'protheus-test', 'patch'),
        'web-ui',
        { confirmCloneCompila: true },
      );
      spy.mockRestore();
      expect(result.ok).toBe(false);
      expect(result.rolledBack).toBe(true);
      expect(result.error).toMatch(/Disco .* cheio ao criar o backup/);
      expect(sc.stop).toHaveBeenCalledWith('secsvcsvc');
      // o serviço parado para liberar o RPO volta mesmo com o deploy desfeito
      expect(sc.restart.mock.calls.map((c) => c[0])).toContain('secsvcsvc');
      // a produção (principal) NÃO é reiniciada à toa na reversão: nenhum serviço principal foi reiniciado
      expect(sc.restart.mock.calls.map((c) => c[0])).not.toContain('prodsvc');
      expect(readFileSync(join(secRpo, 'custom.rpo'), 'utf8')).toBe(
        'RPO-EFETIVO',
      );
    });

    it('restartScope "separates": reinicia só o secundário; nenhum principal (nem os slaves) reinicia', async () => {
      const { sc } = setupSecondary('separates-scope', true);
      const result = await service.deploy(
        'ENV1',
        join(base, 'protheus-test', 'patch'),
        'web-ui',
        {
          confirmCloneCompila: true,
          confirmDivergentOverwrite: true,
          restart: true,
          restartScope: 'separates',
        },
      );
      expect(result.ok).toBe(true);
      const restarted = sc.restart.mock.calls.map((c) => c[0]);
      expect(restarted).toContain('secsvcsvc');
      expect(restarted).not.toContain('prodsvc');
      expect(restarted).not.toContain('slavesvc');
    });

    it('secundário sem RpoCustom (REST do cliente): não bloqueia com "fora de sincronia" — é sobreposto com backup', async () => {
      setupSecondary('sec-no-custom', false, true);
      const result = await service.deploy(
        'ENV1',
        join(base, 'protheus-test', 'patch'),
        'web-ui',
        { confirmCloneCompila: true },
      );
      expect(result.error ?? '').not.toMatch(/fora de sincronia/);
      expect(result.ok).toBe(true);
    });

    it('.ini do principal sem permissão de gravação: aborta ANTES de criar pasta ou parar serviço ("nada foi alterado")', async () => {
      const { sc } = setupSecondary('ini-readonly');
      const prodIni = join(
        base,
        'ini-readonly',
        'prod',
        'BIN',
        'appserver.ini',
      );
      const before = readFileSync(prodIni, 'utf8');
      chmodSync(prodIni, 0o444);
      try {
        const result = await service.deploy(
          'ENV1',
          join(base, 'protheus-test', 'patch'),
          'web-ui',
          { confirmCloneCompila: true },
        );
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(
          /O Windows não deixou gravar .*Nada foi alterado/,
        );
        expect(readFileSync(prodIni, 'utf8')).toBe(before);
        expect(
          readdirSync(join(base, 'ini-readonly', 'prod')).some((n) =>
            n.startsWith('rpo_'),
          ),
        ).toBe(false);
        expect(sc.stop).not.toHaveBeenCalledWith('secsvcsvc');
      } finally {
        chmodSync(prodIni, 0o666);
      }
    });

    it('reversão que não consegue devolver um .ini MANTÉM a pasta nova e avisa qual .ini ficou apontando para ela', async () => {
      setupSecondary('rollback-partial');
      const enospc = Object.assign(new Error('ENOSPC: no space left'), {
        code: 'ENOSPC',
      });
      const clone = jest
        .spyOn(service as unknown as Priv, 'cloneFolder')
        .mockImplementation((_s: string, d: string) =>
          // só o backup do secundário falha; a pasta nova do principal é criada normalmente
          d.includes('sec_') ? Promise.reject(enospc) : Promise.resolve(),
        );
      const priv = service as unknown as {
        rewriteIniAtomic: (ini: string, t: unknown[]) => Promise<boolean>;
      };
      const original = priv.rewriteIniAtomic.bind(service);
      let calls = 0;
      const rw = jest
        .spyOn(priv, 'rewriteIniAtomic')
        .mockImplementation((ini: string, t: unknown[]) => {
          calls++;
          // 1ª chamada = reapontar o principal; as seguintes (reversão) batem em EPERM
          return calls === 1
            ? original(ini, t)
            : Promise.reject(
                Object.assign(new Error('EPERM: rename'), { code: 'EPERM' }),
              );
        });
      const result = await service.deploy(
        'ENV1',
        join(base, 'protheus-test', 'patch'),
        'web-ui',
        { confirmCloneCompila: true },
      );
      clone.mockRestore();
      rw.mockRestore();
      expect(result.ok).toBe(false);
      expect(result.rolledBack).toBe(false);
      expect(result.error).toMatch(/continuam apontando para a pasta nova/);
      expect(result.error).toMatch(/MANTIDA/);
    });

    it('cleanupNewFolders apaga a pasta nova da tentativa desfeita e devolve vazio; pasta ausente não é erro', async () => {
      setupSecondary('cleanup-new');
      const dir = join(base, 'cleanup-new', 'prod', 'rpo_novo');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'custom.rpo'), 'x');
      const priv = service as unknown as {
        cleanupNewFolders: (
          f: Array<{ oldFolder: string; newFolder: string }>,
          p?: (m: string) => Promise<void>,
        ) => Promise<string[]>;
      };
      const left = await priv.cleanupNewFolders([
        { oldFolder: 'a', newFolder: dir },
        { oldFolder: 'b', newFolder: join(base, 'nao-existe') },
      ]);
      expect(left).toEqual([]);
      expect(existsSync(dir)).toBe(false);
    });

    it('serviço do secundário travado ao parar: reversão não reinicia a produção e religa o secundário', async () => {
      const { sc } = setupSecondary('stuck-stop');
      sc.stop.mockImplementation(() =>
        Promise.resolve({
          found: true,
          state: 'STOP_PENDING' as const,
          stuck: { pid: 4321, state: 'STOP_PENDING' },
        } as never),
      );
      const result = await service.deploy(
        'ENV1',
        join(base, 'protheus-test', 'patch'),
        'web-ui',
        { confirmCloneCompila: true },
      );
      expect(result.ok).toBe(false);
      const restarted = sc.restart.mock.calls.map((c) => c[0]);
      expect(restarted).not.toContain('prodsvc');
      expect(restarted).toContain('secsvcsvc');
    });

    it('pré-cheque: sem espaço para o backup, falha ANTES de parar o serviço do secundário', async () => {
      const { sc } = setupSecondary('precheck-bkp');
      const spy = jest
        .spyOn(service as unknown as Priv, 'freeBytesOn')
        .mockImplementation((f: string) =>
          Promise.resolve(
            f.includes('rpo-backup-tmp') || f.includes('.paca-rpo-backup-tmp')
              ? 1024
              : 50_000_000_000,
          ),
        );
      const result = await service.deploy(
        'ENV1',
        join(base, 'protheus-test', 'patch'),
        'web-ui',
        { confirmCloneCompila: true },
      );
      spy.mockRestore();
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/Espaço insuficiente para o backup/);
      expect(sc.stop).not.toHaveBeenCalledWith('secsvcsvc');
    });
  });

  it('copyRpoFiles copia os resolvidos + irmãos *.rpo, ignora não-.rpo e loga a contagem', async () => {
    const src = join(base, 'sel-src');
    const dst = join(base, 'sel-dst');
    mkdirSync(src, { recursive: true });
    mkdirSync(dst, { recursive: true });
    writeFileSync(join(src, 'ttts001.rpo'), 'A');
    writeFileSync(join(src, 'custom.rpo'), 'B');
    writeFileSync(join(src, 'resto.rpo'), 'JUNK');
    writeFileSync(join(src, 'leia.txt'), 'NOT-RPO');
    writeFileSync(join(dst, 'estranho_local.rpo'), 'KEEP');
    const logSpy = jest
      .spyOn(
        (service as unknown as { logger: { log: (m: string) => void } }).logger,
        'log',
      )
      .mockImplementation(() => undefined);
    try {
      const n = await (
        service as unknown as {
          copyRpoFiles: (s: string, d: string, f: string[]) => Promise<number>;
        }
      ).copyRpoFiles(src, dst, ['ttts001.rpo', 'custom.rpo']);
      expect(n).toBe(3);
      expect(readFileSync(join(dst, 'ttts001.rpo'), 'utf8')).toBe('A');
      expect(readFileSync(join(dst, 'custom.rpo'), 'utf8')).toBe('B');
      expect(readFileSync(join(dst, 'resto.rpo'), 'utf8')).toBe('JUNK');
      expect(existsSync(join(dst, 'leia.txt'))).toBe(false);
      expect(readFileSync(join(dst, 'estranho_local.rpo'), 'utf8')).toBe(
        'KEEP',
      );
      const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toMatch(/copiados 3 arquivo\(s\) de RPO/);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('secundário preserva o repositório irmão tttm120.rpo (caso real de produção)', async () => {
    const src = join(base, 'irm-src');
    const dst = join(base, 'irm-dst');
    mkdirSync(src, { recursive: true });
    // Simula a pasta do compila após o patch: resolvidos + irmão legítimo.
    writeFileSync(join(src, 'custom.rpo'), 'RPO-EFETIVO');
    writeFileSync(join(src, 'tttm120.rpo'), 'REPOSITORIO-IRMAO');
    writeFileSync(join(src, 'TTTM121.RPO'), 'IRMAO-MAIUSCULO');
    // Simula o rm -rf da sobrescrita de secundários: destino começa vazio.
    mkdirSync(dst, { recursive: true });
    const n = await (
      service as unknown as {
        copyRpoFiles: (s: string, d: string, f: string[]) => Promise<number>;
      }
    ).copyRpoFiles(src, dst, ['custom.rpo']);
    expect(n).toBe(3);
    expect(readFileSync(join(dst, 'custom.rpo'), 'utf8')).toBe('RPO-EFETIVO');
    expect(readFileSync(join(dst, 'tttm120.rpo'), 'utf8')).toBe(
      'REPOSITORIO-IRMAO',
    );
    expect(readFileSync(join(dst, 'TTTM121.RPO'), 'utf8')).toBe(
      'IRMAO-MAIUSCULO',
    );
  });

  it('verificação pós-cópia falha alto quando falta arquivo no destino', async () => {
    const src = join(base, 'ver-src');
    const dst = join(base, 'ver-dst');
    mkdirSync(src, { recursive: true });
    mkdirSync(dst, { recursive: true });
    writeFileSync(join(src, 'custom.rpo'), 'RPO-EFETIVO');
    writeFileSync(join(src, 'tttm120.rpo'), 'REPOSITORIO-IRMAO');
    // Destino deliberadamente incompleto (simula perda no transporte).
    writeFileSync(join(dst, 'custom.rpo'), 'RPO-EFETIVO');
    expect(() =>
      (
        service as unknown as {
          assertRpoCopyComplete: (s: string, d: string) => void;
        }
      ).assertRpoCopyComplete(src, dst),
    ).toThrow(/ficou sem os arquivos.*tttm120\.rpo/);
  });

  it('verificação pós-cópia falha quando o tamanho diverge (rollback-realign idem)', async () => {
    const src = join(base, 'ver2-src');
    const dst = join(base, 'ver2-dst');
    mkdirSync(src, { recursive: true });
    mkdirSync(dst, { recursive: true });
    writeFileSync(join(src, 'custom.rpo'), 'RPO-EFETIVO');
    writeFileSync(join(src, 'tttm120.rpo'), 'REPOSITORIO-IRMAO-COMPLETO');
    writeFileSync(join(dst, 'custom.rpo'), 'RPO-EFETIVO');
    // Mesmo nome, conteúdo truncado: conta como ausente.
    writeFileSync(join(dst, 'tttm120.rpo'), 'TRUNCADO');
    expect(() =>
      (
        service as unknown as {
          assertRpoCopyComplete: (s: string, d: string) => void;
        }
      ).assertRpoCopyComplete(src, dst),
    ).toThrow(/ficou sem os arquivos.*tttm120\.rpo/);
  });

  it('copyRpoFiles sem efetivos resolvidos faz fallback integral (nunca destino vazio)', async () => {
    const src = join(base, 'fb-src');
    const dst = join(base, 'fb-dst');
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'dominio.rpo'), 'X');
    writeFileSync(join(src, 'resto.rpo'), 'JUNK');
    const n = await (
      service as unknown as {
        copyRpoFiles: (s: string, d: string, f: string[]) => Promise<number>;
      }
    ).copyRpoFiles(src, dst, []);
    expect(n).toBe(0);
    expect(readFileSync(join(dst, 'dominio.rpo'), 'utf8')).toBe('X');
    expect(readFileSync(join(dst, 'resto.rpo'), 'utf8')).toBe('JUNK');
  });

  it('deploy com fontes registra appliedSources (nome, sha256, tamanho) no manifest', async () => {
    const uploadDir = join(base, 'data', 'uploads', 'cmp-fontes');
    mkdirSync(uploadDir, { recursive: true });
    const a = join(uploadDir, 'MATA103.prw');
    const b = join(uploadDir, 'MATA103.tlpp');
    writeFileSync(a, 'fonte-a-conteudo');
    writeFileSync(b, 'fonte-b-conteudo');
    // Fontes usam a ação compile (o padrão do teste é patchValidate/patchApply)
    service.saveConfig('ENV1', {
      ...buildConfigObject(join(base, 'protheus-test')),
      tdsUser: 'admin',
      tdsPsw: 'senha',
      includesDir: join(base, 'protheus-test', 'includes'),
      validateAction: 'compile',
      applyAction: 'compile',
    });

    const result = await service.deploy('ENV1', [a, b], 'web-ui', {
      confirmCloneCompila: true,
    });
    expect(result.ok).toBe(true);

    const manifest = await service.loadManifest('ENV1', result.stamp!);
    expect(manifest?.appliedSources).toHaveLength(2);
    const byName = new Map(
      (manifest?.appliedSources ?? []).map((s) => [s.name, s]),
    );
    expect(byName.get('MATA103.prw')?.sha256).toBe(
      createHash('sha256').update('fonte-a-conteudo').digest('hex'),
    );
    expect(byName.get('MATA103.prw')?.size).toBe(
      Buffer.byteLength('fonte-a-conteudo'),
    );
    expect(byName.get('MATA103.tlpp')?.sha256).toBe(
      createHash('sha256').update('fonte-b-conteudo').digest('hex'),
    );
  });

  it('deploy com .ptm registra o hash do próprio patch em appliedSources', async () => {
    const uploadDir = join(base, 'data', 'uploads', 'cmp-ptm');
    mkdirSync(uploadDir, { recursive: true });
    const ptm = join(uploadDir, 'correcao.ptm');
    writeFileSync(ptm, 'dummy-patch-compare');

    const result = await service.deploy('ENV1', ptm, 'web-ui', {
      confirmCloneCompila: true,
    });
    expect(result.ok).toBe(true);

    const manifest = await service.loadManifest('ENV1', result.stamp!);
    expect(manifest?.appliedSources).toHaveLength(1);
    expect(manifest?.appliedSources?.[0].name).toBe('correcao.ptm');
    expect(manifest?.appliedSources?.[0].sha256).toBe(
      createHash('sha256').update('dummy-patch-compare').digest('hex'),
    );
  });

  // Fixture local dos testes de deploy misto: reescreve o ini de produção
  // com seção única [ENV1]. O harness padrão declara também [ENV2] →
  // C:\outro\rpo (pasta existente e sincronizada via beforeEach); a seção
  // única isola os testes mistos desse ambiente-irmão.
  function singleSectionProdIni(): void {
    const realBase = join(base, 'protheus-test');
    const absProdRpo = join(realBase, 'prod', 'rpo');
    writeFileSync(
      join(realBase, 'prod', 'BIN', 'appserver.ini'),
      '; comentário preservado\r\n[General]\r\nBuildKillUsers=1\r\nPort=9002\r\n[ENV1]\r\nSourcePath=' +
        absProdRpo +
        '\r\nRpoCustom=' +
        join(absProdRpo, 'custom.rpo') +
        '\r\n',
    );
  }

  it('deploy misto (.ptm + fontes) valida/aplica o patch e compila os fontes com promoção única', async () => {
    singleSectionProdIni();
    const uploadDir = join(base, 'data', 'uploads', 'misto');
    mkdirSync(uploadDir, { recursive: true });
    const ptm = join(uploadDir, 'correcao.ptm');
    const prwA = join(uploadDir, 'MATA103.prw');
    const prwB = join(uploadDir, 'MATA104.prw');
    writeFileSync(ptm, 'dummy-patch-misto');
    writeFileSync(prwA, 'fonte-a');
    writeFileSync(prwB, 'fonte-b');
    // Compilação configurada (fontes usam compile; o patch usa patchValidate/patchApply)
    service.saveConfig('ENV1', {
      ...buildConfigObject(join(base, 'protheus-test')),
      tdsUser: 'admin',
      tdsPsw: 'senha',
      includesDir: join(base, 'protheus-test', 'includes'),
      validateAction: 'compile',
      applyAction: 'compile',
    });

    const result = await service.deploy('ENV1', [ptm, prwA, prwB], 'web-ui', {
      confirmCloneCompila: true,
    });

    expect(result.ok).toBe(true);
    // auth + patchValidate + patchApply + compile
    expect(advplsRuns).toHaveLength(4);
    expect(scriptsSeen).toHaveLength(4);
    const validate = scriptsSeen[1].toString('latin1');
    expect(validate).toContain('action=patchValidate');
    expect(validate).toContain(`patchFile=${ptm}`);
    const apply = scriptsSeen[2].toString('latin1');
    expect(apply).toContain('action=patchApply');
    expect(apply).toContain(`patchFile=${ptm}`);
    const compile = scriptsSeen[3].toString('latin1');
    expect(compile).toContain('action=compile');
    expect(compile).toContain(`program=${prwA},${prwB}`);
    expect(compile).not.toContain('patchFile=');
    // Promoção única: uma pasta nova + um manifest
    const prodRpoDir = join(base, 'protheus-test', 'prod', 'rpo');
    const newFolders = readdirSync(prodRpoDir).filter((n) =>
      n.startsWith('rpo_'),
    );
    expect(newFolders).toHaveLength(1);
    const manifests = await service.listManifests('ENV1');
    expect(manifests).toHaveLength(1);
    const manifest = await service.loadManifest('ENV1', result.stamp!);
    expect(manifest?.appliedSources).toHaveLength(3);
    const names = (manifest?.appliedSources ?? []).map((s) => s.name).sort();
    expect(names).toEqual(
      ['MATA103.prw', 'MATA104.prw', 'correcao.ptm'].sort(),
    );
  });

  it('deploy misto com falha no compile dos fontes aborta sem promover nada', async () => {
    singleSectionProdIni();
    const uploadDir = join(base, 'data', 'uploads', 'misto-falha-compile');
    mkdirSync(uploadDir, { recursive: true });
    const ptm = join(uploadDir, 'correcao.ptm');
    const prwA = join(uploadDir, 'MATA103.prw');
    const prwB = join(uploadDir, 'MATA104.prw');
    writeFileSync(ptm, 'dummy-patch');
    writeFileSync(prwA, 'fonte-a');
    writeFileSync(prwB, 'fonte-b');
    service.saveConfig('ENV1', {
      ...buildConfigObject(join(base, 'protheus-test')),
      tdsUser: 'admin',
      tdsPsw: 'senha',
      includesDir: join(base, 'protheus-test', 'includes'),
      validateAction: 'compile',
      applyAction: 'compile',
    });
    let calls = 0;
    service.runner = (command, args) => {
      calls++;
      advplsRuns.push({ command, args });
      const scriptPath = args.find((a) => a.endsWith('.ini')) ?? '';
      const bytes = readFileSync(scriptPath);
      scriptsSeen.push(bytes);
      if (calls === 4) {
        return Promise.resolve({
          exitCode: 7,
          stdout: '[LOG] erro de compilação nos fontes\n',
          stderr: '',
        });
      }
      return Promise.resolve({
        exitCode: 0,
        stdout: `[INFO] leu ${bytes.length} bytes\n`,
        stderr: '',
      });
    };

    const result = await service.deploy('ENV1', [ptm, prwA, prwB], 'web-ui', {
      confirmCloneCompila: true,
    });

    expect(result.ok).toBe(false);
    expect(advplsRuns).toHaveLength(4);
    // Nenhuma pasta nova criada, nada promovido
    const prodRpoDir = join(base, 'protheus-test', 'prod', 'rpo');
    const newFolders = readdirSync(prodRpoDir).filter((n) =>
      n.startsWith('rpo_'),
    );
    expect(newFolders).toHaveLength(0);
    const content = readFileSync(
      join(base, 'protheus-test', 'prod', 'BIN', 'appserver.ini'),
      'utf8',
    );
    expect(content).not.toMatch(/rpo_\d/);
    expect(await service.listManifests('ENV1')).toHaveLength(0);
  });

  it('deploy misto com patchValidate falhando aborta antes do compile', async () => {
    singleSectionProdIni();
    const uploadDir = join(base, 'data', 'uploads', 'misto-falha-validate');
    mkdirSync(uploadDir, { recursive: true });
    const ptm = join(uploadDir, 'correcao.ptm');
    const prw = join(uploadDir, 'MATA103.prw');
    writeFileSync(ptm, 'dummy-patch');
    writeFileSync(prw, 'fonte-a');
    service.saveConfig('ENV1', {
      ...buildConfigObject(join(base, 'protheus-test')),
      tdsUser: 'admin',
      tdsPsw: 'senha',
      includesDir: join(base, 'protheus-test', 'includes'),
      validateAction: 'compile',
      applyAction: 'compile',
    });
    let calls = 0;
    service.runner = (command, args) => {
      calls++;
      advplsRuns.push({ command, args });
      const scriptPath = args.find((a) => a.endsWith('.ini')) ?? '';
      const bytes = readFileSync(scriptPath);
      scriptsSeen.push(bytes);
      if (calls === 2) {
        return Promise.resolve({
          exitCode: 7,
          stdout: '[LOG] problema no patch\n',
          stderr: '',
        });
      }
      return Promise.resolve({
        exitCode: 0,
        stdout: `[INFO] leu ${bytes.length} bytes\n`,
        stderr: '',
      });
    };

    const result = await service.deploy('ENV1', [ptm, prw], 'web-ui', {
      confirmCloneCompila: true,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('patchValidate');
    // auth + patchValidate que falhou: sem patchApply, sem compile
    expect(advplsRuns).toHaveLength(2);
    for (const bytes of scriptsSeen) {
      expect(bytes.toString('latin1')).not.toContain('action=patchApply');
      expect(bytes.toString('latin1')).not.toContain('action=compile');
    }
  });

  it("normalizePatchFiles puro mantém retrocompat ('patch' e 'source')", async () => {
    const uploadDir = join(base, 'data', 'uploads', 'normalize-puro');
    mkdirSync(uploadDir, { recursive: true });
    const ptm = join(uploadDir, 'correcao.ptm');
    const prw = join(uploadDir, 'MATA103.prw');
    writeFileSync(ptm, 'dummy-patch');
    writeFileSync(prw, 'fonte-a');
    const normalize = (
      service as unknown as {
        normalizePatchFiles: (p: string[]) => {
          type: string;
          files: string[];
          patchFiles: string[];
          sourceFiles: string[];
        };
      }
    ).normalizePatchFiles.bind(service);

    const onlyPatch = normalize([ptm]);
    expect(onlyPatch.type).toBe('patch');
    expect(onlyPatch.files).toEqual([ptm]);
    expect(onlyPatch.patchFiles).toEqual([ptm]);
    expect(onlyPatch.sourceFiles).toEqual([]);

    const onlySource = normalize([prw]);
    expect(onlySource.type).toBe('source');
    expect(onlySource.files).toEqual([prw]);
    expect(onlySource.patchFiles).toEqual([]);
    expect(onlySource.sourceFiles).toEqual([prw]);
  });

  it('normalizePatchFiles misto classifica patch e fontes sem lançar erro', async () => {
    const uploadDir = join(base, 'data', 'uploads', 'normalize-misto');
    mkdirSync(uploadDir, { recursive: true });
    const ptm = join(uploadDir, 'correcao.ptm');
    const prw = join(uploadDir, 'MATA103.prw');
    writeFileSync(ptm, 'dummy-patch');
    writeFileSync(prw, 'fonte-a');
    const normalize = (
      service as unknown as {
        normalizePatchFiles: (p: string[]) => {
          type: string;
          files: string[];
          patchFiles: string[];
          sourceFiles: string[];
        };
      }
    ).normalizePatchFiles.bind(service);

    const mixed = normalize([ptm, prw]);
    expect(mixed.type).toBe('mixed');
    expect(mixed.patchFiles).toEqual([ptm]);
    expect(mixed.sourceFiles).toEqual([prw]);
    expect(mixed.files).toEqual(expect.arrayContaining([ptm, prw]));
  });

  // --------------------------------------------- dicionário (systemload)

  function setupDictEnv(): {
    primaryIni: string;
    secondaryIni: string;
    rootA: string;
    rootB: string;
  } {
    const envBase = join(base, 'dictenv');
    const primaryIni = join(envBase, 'prod', 'BIN', 'appserver.ini');
    const secondaryIni = join(envBase, 'prod2', 'BIN', 'appserver.ini');
    const rpoA = join(envBase, 'rpoA');
    const rpoB = join(envBase, 'rpoB');
    const rootA = join(envBase, 'protheus_data');
    const rootB = join(envBase, 'protheus_data_2');
    for (const d of [
      join(envBase, 'prod', 'BIN'),
      join(envBase, 'prod2', 'BIN'),
      rpoA,
      rpoB,
      rootA,
      rootB,
    ]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(
      primaryIni,
      `[ENV1]\r\nSourcePath=${rpoA}\r\nRootPath=${rootA}\r\n`,
    );
    writeFileSync(
      secondaryIni,
      `[ENV1]\r\nSourcePath=${rpoB}\r\nRootPath=${rootB}\r\n`,
    );
    settings.set(
      'rpo.DICTENV',
      JSON.stringify({
        compilaService: 'compila',
        compilaIni: join(envBase, 'compila', 'BIN', 'appserver.ini'),
        compilaServer: 'localhost',
        prodServices: [],
        prodInis: [primaryIni, secondaryIni],
        iniServices: {},
        advplsPath: '',
        advplsArgs: '{script}',
        validateAction: 'patchValidate',
        applyAction: 'patchApply',
        tdsUser: '',
        tdsPsw: '',
        includesDir: '',
      }),
    );
    return { primaryIni, secondaryIni, rootA, rootB };
  }

  it('resolveDictTarget lê RootPath da seção do principal e lista appservers divergentes', async () => {
    const { primaryIni, secondaryIni, rootA, rootB } = setupDictEnv();

    const target = await service.resolveDictTarget('DICTENV');

    expect(target.systemLoadPath).toBe(join(rootA, 'systemload'));
    expect(target.primaryIniPath).toBe(primaryIni);
    expect(target.divergent).toEqual([
      { iniPath: secondaryIni, rootPath: rootB },
    ]);
  });

  it('copyDictionaryToSystemLoad copia arquivo novo, faz backup de existente e audita com label próprio', async () => {
    const { rootA } = setupDictEnv();
    const systemLoad = join(rootA, 'systemload');
    mkdirSync(systemLoad, { recursive: true });
    writeFileSync(join(systemLoad, 'sxsbra.txt'), 'VELHO');
    const upDir = join(pacaConfig.dataDir, 'uploads', 'dict-1');
    mkdirSync(upDir, { recursive: true });
    writeFileSync(join(upDir, 'sxsbra.txt'), 'NOVO');
    writeFileSync(join(upDir, 'sx2.unq'), 'UNQ');

    const result = await service.copyDictionaryToSystemLoad(
      'DICTENV',
      [join(upDir, 'sxsbra.txt'), join(upDir, 'sx2.unq')],
      { actor: 'tester' },
    );

    expect(result.ok).toBe(true);
    expect(result.systemLoadPath).toBe(systemLoad);
    // novo (sx2.unq) e sobrescrito com backup (sxsbra.txt)
    expect(result.copied).toEqual(['sxsbra.txt', 'sx2.unq']);
    expect(result.backedUp).toEqual(['sxsbra.txt']);
    expect(readFileSync(join(systemLoad, 'sxsbra.txt'), 'utf8')).toBe('NOVO');
    expect(readFileSync(join(systemLoad, 'sx2.unq'), 'utf8')).toBe('UNQ');
    // backup versionado com o conteúdo anterior
    const backupRoot = join(pacaConfig.dataDir, 'backups', 'dict-systemload');
    const stamps = readdirSync(backupRoot);
    expect(stamps).toHaveLength(1);
    expect(
      readFileSync(join(backupRoot, stamps[0], 'sxsbra.txt'), 'utf8'),
    ).toBe('VELHO');
    // auditoria própria, distinta de 'Aplicação de patch'
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'tester',
        action: 'Cópia de dicionário (systemload)',
        target: 'DICTENV',
        result: 'success',
      }),
    );
  });

  it('copyDictionaryToSystemLoad com audit:false não grava auditoria própria (vai no patch)', async () => {
    const { rootA } = setupDictEnv();
    const systemLoad = join(rootA, 'systemload');
    mkdirSync(systemLoad, { recursive: true });
    const upDir = join(pacaConfig.dataDir, 'uploads', 'dict-2');
    mkdirSync(upDir, { recursive: true });
    writeFileSync(join(upDir, 'sx2.unq'), 'UNQ');

    const result = await service.copyDictionaryToSystemLoad(
      'DICTENV',
      [join(upDir, 'sx2.unq')],
      { actor: 'tester', stamp: 'S1', audit: false },
    );

    expect(result.ok).toBe(true);
    expect(audit.record).not.toHaveBeenCalled();
  });
});
