PACA — PostgreSQL clients embarcados (psql/pg_dump/pg_restore, majors 15/16/17)
==============================================================================

Pastas:
  15/ → PostgreSQL 15.19 (Windows x64)
  16/ → PostgreSQL 16.15 (Windows x64)
  17/ → PostgreSQL 17.11 (Windows x64)

Origem oficial (EDB — só os binários, sem instalador):
  Página: https://www.enterprisedb.com/download-postgresql-binaries
  15.19 ("Binaries from installer Version 15.19" → "Windows x86-64"):
    Arquivo: https://sbp.enterprisedb.com/getfile.jsp?fileid=1260497
    (postgresql-15.19-3-windows-x64-binaries.zip)
  16.15 ("Binaries from installer Version 16.15" → "Windows x86-64"):
    Arquivo: https://sbp.enterprisedb.com/getfile.jsp?fileid=1260494
    (postgresql-16.15-3-windows-x64-binaries.zip)
  17.11 ("Binaries from installer Version 17.11" → "Windows x86-64"):
    Arquivo: https://sbp.enterprisedb.com/getfile.jsp?fileid=1260491
    (postgresql-17.11-3-windows-x64-binaries.zip; o link direto
    get.enterprisedb.com retornava "AccessDenied" em 2026-09-12;
    o download foi feito pelo link oficial da página da EDB acima)

Licença: PostgreSQL Licence (permissiva, estilo MIT/BSD) — a
redistribuição dos binários é permitida. Ver
https://www.postgresql.org/about/licence/ e os arquivos
*_3rd_party_licenses.txt do pacote original.

Conteúdo de cada pasta (mínimo para psql/pg_dump/pg_restore):
  psql.exe, pg_dump.exe, pg_restore.exe
  libpq.dll, libssl-3-x64.dll, libcrypto-3-x64.dll,
  libintl-9.dll, libiconv-2.dll, libwinpthread-1.dll,
  libxml2.dll, libxslt.dll, liblz4.dll, libzstd.dll, zlib1.dll
  (~13 MB por pasta)

Como foi montado: extraído cada zip oficial completo e copiados
apenas os 3 executáveis + as DLLs acima; validado com
  pgsql/15/pg_dump --version → pg_dump (PostgreSQL) 15.19
  pgsql/16/pg_dump --version → pg_dump (PostgreSQL) 16.15
  pgsql/17/pg_dump --version → pg_dump (PostgreSQL) 17.11
  (idem para pg_restore/psql de cada pasta).
O resto de cada pacote (postgres.exe, pg_ctl, pgAdmin, include/,
share/, doc/ etc.) foi descartado para não inchar o instalador.

Uso no PACA: `PgCloneService` detecta o major do servidor via
`SHOW server_version_num` e prefere o embarcado desse major por
caminho absoluto (app/bin/pgsql/<major>/<tool>.exe, mesmo padrão
do advpls embarcado em app/bin/advpls) com determinismo total;
só cai para `C:\Program Files\PostgreSQL\<major>\bin` ou o PATH
do sistema se o embarcado do major não existir. Major fora de
{15, 16, 17} retorna erro amigável de versão não homologada.
