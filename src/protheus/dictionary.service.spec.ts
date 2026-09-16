import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import * as iconv from 'iconv-lite';
import {
  DictionaryService,
  type DictionaryTarget,
} from './dictionary.service';
import { ScService } from './sc.service';
import { AuditLogService } from '../persistence';
import { NotifyService } from './notify.service';
import { pacaConfig } from '../config/paca.config';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('DictionaryService', () => {
  let base: string;
  let service: DictionaryService;
  let audit: { record: jest.Mock };
  let notify: { notify: jest.Mock };
  let sc: {
    restart: jest.Mock;
    query: jest.Mock;
    start: jest.Mock;
    stop: jest.Mock;
  };

  let uploadDir: string;
  let systemLoadDir: string;
  let systemDir: string;
  let appserverDir: string;
  let startPathDir: string;

  function target(extra?: Partial<DictionaryTarget>): DictionaryTarget {
    return {
      systemLoadDir,
      systemDir,
      appserverDir,
      startPathDir,
      ...extra,
    };
  }

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-dict-test-'));
    pacaConfig.dataDir = join(base, 'data');

    uploadDir = join(base, 'upload');
    systemLoadDir = join(base, 'protheus', 'systemload');
    systemDir = join(base, 'protheus', 'system');
    appserverDir = join(base, 'protheus', 'appserver');
    startPathDir = join(base, 'protheus', 'startpath');
    for (const dir of [
      uploadDir,
      systemLoadDir,
      systemDir,
      appserverDir,
      startPathDir,
    ]) {
      mkdirSync(dir, { recursive: true });
    }

    // Pacote: arquivos de dicionário + arquivo irrelevante (não vai).
    writeFileSync(join(uploadDir, 'hlpdf001.txt'), 'HLPD');
    writeFileSync(join(uploadDir, 'sdf001.txt'), 'SDF');
    writeFileSync(join(uploadDir, 'menu.xnu'), 'XNU');
    writeFileSync(join(uploadDir, 'leia-me.doc'), 'IGNORE');

    // Arquivos sujeitos à limpeza do roteiro + arquivos que devem ficar.
    writeFileSync(join(systemLoadDir, 'sx2.dbf'), 'DBF');
    writeFileSync(join(systemLoadDir, 'sx2.dtc'), 'DTC');
    writeFileSync(join(systemLoadDir, 'sx2.idx'), 'IDX');
    writeFileSync(join(systemLoadDir, 'keep.txt'), 'KEEP');
    writeFileSync(join(systemDir, 'totvsapp.log'), 'LOG');
    writeFileSync(join(systemDir, 'TOTVSPDB.TXT'), 'TOTVSP');
    writeFileSync(join(systemDir, 'config.ini'), 'KEEP');
    writeFileSync(join(appserverDir, 'job.tsk'), 'TSK');
    writeFileSync(join(appserverDir, 'appserver.log'), 'LOG');
    writeFileSync(join(appserverDir, 'appserver.exe'), 'KEEP');

    audit = { record: jest.fn() };
    notify = { notify: jest.fn().mockResolvedValue([]) };
    sc = {
      restart: jest.fn().mockResolvedValue({ found: true, state: 'RUNNING' }),
      query: jest.fn().mockResolvedValue({ found: true, state: 'RUNNING' }),
      start: jest.fn().mockResolvedValue({ found: true, state: 'RUNNING' }),
      stop: jest.fn().mockResolvedValue({ found: true, state: 'STOPPED' }),
    };
    service = new DictionaryService(
      sc as unknown as ScService,
      audit as unknown as AuditLogService,
      notify as unknown as NotifyService,
    );
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('prepare move a limpeza para backup versionado e copia o pacote para o StartPath', async () => {
    const result = await service.prepare(uploadDir, target(), {
      environmentId: 'ENV1',
    });

    expect(result.ok).toBe(true);
    expect(result.backupDir).toBeTruthy();
    // Removidos do lugar (reversível via backup).
    expect(existsSync(join(systemLoadDir, 'sx2.dbf'))).toBe(false);
    expect(existsSync(join(systemDir, 'totvsapp.log'))).toBe(false);
    expect(existsSync(join(appserverDir, 'job.tsk'))).toBe(false);
    // Arquivos fora do roteiro ficam onde estão.
    expect(existsSync(join(systemLoadDir, 'keep.txt'))).toBe(true);
    expect(existsSync(join(systemDir, 'config.ini'))).toBe(true);
    expect(existsSync(join(appserverDir, 'appserver.exe'))).toBe(true);
    // Backup contém o conteúdo original (reversível).
    const backupDbf = join(result.backupDir as string, 'systemload', 'sx2.dbf');
    expect(existsSync(backupDbf)).toBe(true);
    expect(readFileSync(backupDbf, 'utf-8')).toBe('DBF');
    // Pacote copiado para o StartPath (hlpdf/sdf/xnu, sem o .doc).
    expect(existsSync(join(startPathDir, 'hlpdf001.txt'))).toBe(true);
    expect(existsSync(join(startPathDir, 'sdf001.txt'))).toBe(true);
    expect(existsSync(join(startPathDir, 'menu.xnu'))).toBe(true);
    expect(existsSync(join(startPathDir, 'leia-me.doc'))).toBe(false);
    expect(result.removed).toHaveLength(7);
    expect(result.copied).toHaveLength(3);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'Preparação dicionário',
        result: 'success',
      }),
    );
  });

  it('prepare falha com mensagem amigável quando o upload não existe', async () => {
    const result = await service.prepare(join(base, 'nao-existe'), target());
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/não encontrada/i);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'Preparação dicionário',
        result: 'failure',
      }),
    );
  });

  it('ensureJobConfig cria [UPDJOB]/[ONSTART] e é idempotente', async () => {
    const iniPath = join(base, 'appserver.ini');
    writeFileSync(
      iniPath,
      iconv.encode(
        '; comentário com acento: preparação çã\n[General]\nApp_Environment=ENV1\n',
        'cp1252',
      ),
    );

    const first = await service.ensureJobConfig(iniPath, 'ENV1');
    expect(first.changed).toBe(true);
    expect(first.backupPath).toBeTruthy();

    const second = await service.ensureJobConfig(iniPath, 'ENV1');
    expect(second.changed).toBe(false);

    const text = iconv.decode(readFileSync(iniPath), 'cp1252');
    expect(text).toMatch(/\[UPDJOB\]/i);
    expect(text).toMatch(/MAIN\s*=\s*UPDDISTR/i);
    expect(text).toMatch(/ENVIRONMENT\s*=\s*ENV1/i);
    expect(text).toMatch(/\[ONSTART\]/i);
    const jobsLines = text
      .split(/\r?\n/)
      .filter((l) => /^\s*jobs\s*=/i.test(l));
    expect(jobsLines).toHaveLength(1);
    expect(jobsLines[0]).toMatch(/UPDJOB/i);
    // Comentário com acento preservado em CP1252 (sem mojibake).
    expect(text).toContain('preparação çã');
  });

  it('ensureJobConfig preserva jobs existentes sem duplicar UPDJOB', async () => {
    const iniPath = join(base, 'job.ini');
    writeFileSync(
      iniPath,
      '[UPDJOB]\nMAIN=UPDDISTR\nENVIRONMENT=OLD\n[ONSTART]\nJobs=OTHERJOB\n',
    );

    const result = await service.ensureJobConfig(iniPath, 'ENV1');
    expect(result.changed).toBe(true);
    const again = await service.ensureJobConfig(iniPath, 'ENV1');
    expect(again.changed).toBe(false);

    const text = readFileSync(iniPath, 'utf-8');
    expect(text).toMatch(/ENVIRONMENT\s*=\s*ENV1/i);
    expect(text).toMatch(/Jobs\s*=\s*OTHERJOB,UPDJOB/i);
  });

  it('run conclui com sucesso ao encontrar o marcador no log do job', async () => {
    const jobIni = join(base, 'job.ini');
    writeFileSync(jobIni, '[General]\nApp_Environment=ENV1\n');
    const jobLog = join(appserverDir, 'job.log');
    writeFileSync(jobLog, '');
    const prep = await service.prepare(
      uploadDir,
      target({ jobIniPath: jobIni, jobService: 'job-svc', jobLogPath: jobLog }),
      { environmentId: 'ENV1' },
    );
    expect(prep.ok).toBe(true);

    // Usa o target/backup armazenados no prepare (sem repetir no run).
    const promise = service.run('ENV1', {
      jobService: 'job-svc',
      timeoutMs: 10_000,
      pollIntervalMs: 50,
      minFreeBytes: 1,
    });
    await sleep(150);
    appendFileSync(jobLog, 'linha qualquer\nUPDDISTR FINALIZADO COM SUCESSO\n');
    const result = await promise;

    expect(result.ok).toBe(true);
    expect(result.markers).toHaveLength(1);
    expect(sc.restart).toHaveBeenCalledWith('job-svc');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'Execução dicionário',
        result: 'success',
      }),
    );
    expect(notify.notify).toHaveBeenCalledWith(
      'ENV1',
      'Execução dicionário',
      true,
      expect.anything(),
    );
  });

  it('run falha com mensagem amigável ao encontrar marcador de erro', async () => {
    const jobLog = join(appserverDir, 'job.log');
    writeFileSync(jobLog, '');
    const backupDir = join(base, 'backup');
    mkdirSync(backupDir, { recursive: true });

    const promise = service.run('ENV2', {
      target: target({ jobLogPath: jobLog }),
      backupDir,
      jobService: 'job-svc',
      timeoutMs: 10_000,
      pollIntervalMs: 50,
      minFreeBytes: 1,
    });
    await sleep(150);
    appendFileSync(jobLog, 'UPDDISTR falhou com ERRO 123\n');
    const result = await promise;

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/falha no log do job/i);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'Execução dicionário',
        result: 'failure',
      }),
    );
  });

  it('run expira com timeout e mensagem amigável quando o log não conclui', async () => {
    const jobLog = join(appserverDir, 'job.log');
    writeFileSync(jobLog, 'inicio sem marcador\n');
    const backupDir = join(base, 'backup');
    mkdirSync(backupDir, { recursive: true });

    const result = await service.run('ENV3', {
      target: target({ jobLogPath: jobLog }),
      backupDir,
      jobService: 'job-svc',
      timeoutMs: 400,
      pollIntervalMs: 50,
      minFreeBytes: 1,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/tempo limite esgotado/i);
    expect(result.stamp).toBeTruthy();
    expect(sc.restart).toHaveBeenCalledWith('job-svc');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'Execução dicionário',
        result: 'failure',
      }),
    );
    expect(notify.notify).toHaveBeenCalledWith(
      'ENV3',
      'Execução dicionário',
      false,
      expect.anything(),
    );
  });

  it('run bloqueia sem backup da preparação', async () => {
    const result = await service.run('SEM-PREPARE', {
      target: target(),
      jobService: 'job-svc',
      timeoutMs: 500,
      pollIntervalMs: 50,
      minFreeBytes: 1,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/backup da preparação/i);
    expect(sc.restart).not.toHaveBeenCalled();
  });

  it('run bloqueia quando já existe operação em andamento', async () => {
    const jobLog = join(appserverDir, 'job.log');
    writeFileSync(jobLog, '');
    const backupDir = join(base, 'backup');
    mkdirSync(backupDir, { recursive: true });

    const first = service.run('ENVX', {
      target: target({ jobLogPath: jobLog }),
      backupDir,
      jobService: 'job-svc',
      timeoutMs: 600,
      pollIntervalMs: 50,
      minFreeBytes: 1,
    });
    const second = await service.run('ENVX', {
      target: target({ jobLogPath: jobLog }),
      backupDir,
      jobService: 'job-svc',
      timeoutMs: 600,
      pollIntervalMs: 50,
      minFreeBytes: 1,
    });
    expect(second.ok).toBe(false);
    expect(second.error).toMatch(/em andamento/i);
    await first;
  });

  it('freeBytesOn mede espaço sem quebrar em pasta inexistente', () => {
    const free = service.freeBytesOn(base);
    expect(free === null || free >= 0).toBe(true);
    expect(service.freeBytesOn('')).toBeNull();
    expect(basename(base)).toBeTruthy();
  });
});
