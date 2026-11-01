import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { purgeOldUploads } from './uploads-cleanup';

describe('purgeOldUploads', () => {
  let root: string;
  const DAY = 24 * 60 * 60 * 1000;

  function folder(name: string, ageDays: number): string {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, 'a.ptm'), 'x');
    const when = new Date(Date.now() - ageDays * DAY);
    utimesSync(dir, when, when);
    return dir;
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'paca-uploads-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('apaga só as pastas mais velhas que o prazo', () => {
    const velha = folder('aaaa-velha', 10);
    const nova = folder('bbbb-nova', 1);
    expect(purgeOldUploads(root, 3 * DAY)).toEqual(['aaaa-velha']);
    expect(existsSync(velha)).toBe(false);
    expect(existsSync(nova)).toBe(true);
  });

  it('mantém a pasta citada por um agendamento pendente', () => {
    const agendada = folder('cccc-agendada', 10);
    const protectedText = JSON.stringify({
      patchPaths: [join(agendada, 'a.ptm')],
    });
    expect(purgeOldUploads(root, 3 * DAY, protectedText)).toEqual([]);
    expect(existsSync(agendada)).toBe(true);
  });

  it('pasta de uploads inexistente não dá erro', () => {
    expect(purgeOldUploads(join(root, 'nao-existe'), DAY)).toEqual([]);
  });
});
