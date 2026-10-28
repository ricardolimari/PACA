// PACA Landing — Requirements Data

export interface Requirement {
  id: string;
  title: string;
  icon: string;
  description: string;
  items: string[];
}

export const requirements: Requirement[] = [
  {
    id: 'os',
    title: 'Windows Server 2016+',
    icon: 'windows',
    description:
      'O PACA roda nativamente no Windows. Testado em 2016, 2019, 2022. Cliente Protheus também costuma rodar no mesmo servidor.',
    items: [
      'Windows Server 2016, 2019, 2022',
      'Também roda em Windows 10/11 Pro (dev)',
    ],
  },
  {
    id: 'node',
    title: 'Node.js 20+ (embutido no instalador)',
    icon: 'nodejs',
    description:
      'Não precisa instalar Node manualmente. O instalador NSIS empacota o Node.js 20 LTS + todas as dependências (node_modules) — instalação offline, sem internet no servidor.',
    items: [
      'Node 20 LTS incluído no .exe',
      'node_modules completo (better-sqlite3 nativo compilado)',
      'Zero download pós-instalação',
    ],
  },
  {
    id: 'ports',
    title: 'Porta 1010 (configurável)',
    icon: 'wifi',
    description:
      'Painel web em 0.0.0.0:1010 — acessível de qualquer máquina na LAN (celular, outro PC). Variável de ambiente PACA_PORT altera a porta. Firewall: regra de entrada TCP 1010 criada pelo instalador.',
    items: [
      'Default: 1010 (PACA_PORT)',
      'Bind: 0.0.0.0 (LAN access)',
      'Firewall rule no instalador',
    ],
  },
  {
    id: 'data-dir',
    title: 'Data Dir: %PROGRAMDATA%\\PACA',
    icon: 'folder',
    description:
      'Banco SQLite (paca.db), uploads, backups, logs ficam em %PROGRAMDATA%\\PACA. Variável PACA_DATA_DIR altera. O serviço roda como LocalSystem — tem acesso total a essa pasta. Não use perfis de usuário (C:\\Users\\...) pois LocalSystem não tem permissão.',
    items: [
      'paca.db (SQLite WAL)',
      'uploads/ (patches, dicionários)',
      'backups/ (binários, .ini)',
      'logs/ (operações longas)',
    ],
  },
] as const;
