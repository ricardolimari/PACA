PACA — PostgreSQL client embarcado (psql/pg_dump/pg_restore)
============================================================

Versão: PostgreSQL 17.11 (Windows x64)
Origem oficial (EDB — só os binários, sem instalador):
  Página: https://www.enterprisedb.com/download-postgresql-binaries
  ("Binaries from installer Version 17.11" → "Windows x86-64")
  Arquivo: https://sbp.enterprisedb.com/getfile.jsp?fileid=1260491
  (equivale ao padrão get.enterprisedb.com:
   postgresql-17.11-windows-x64-binaries.zip — o link direto
   get.enterprisedb.com retornava "AccessDenied" em 2026-09-12;
   o download foi feito pelo link oficial da página da EDB acima)

Licença: PostgreSQL Licence (permissiva, estilo MIT/BSD) — a
redistribuição dos binários é permitida. Ver
https://www.postgresql.org/about/licence/ e os arquivos
*_3rd_party_licenses.txt do pacote original.

Conteúdo desta pasta (mínimo para psql/pg_dump/pg_restore):
  psql.exe, pg_dump.exe, pg_restore.exe
  libpq.dll, libssl-3-x64.dll, libcrypto-3-x64.dll,
  libintl-9.dll, libiconv-2.dll, libwinpthread-1.dll,
  libxml2.dll, libxslt.dll, liblz4.dll, libzstd.dll, zlib1.dll
  (~13 MB no total)

Como foi montado: extraído o zip oficial completo e copiados
apenas os 3 executáveis + as DLLs acima; validado com
  pgsql/pg_dump --version  →  pg_dump (PostgreSQL) 17.11
  pgsql/pg_restore --version / pgsql/psql --version (idem).
O resto do pacote (postgres.exe, pg_ctl, pgAdmin, include/,
share/, doc/ etc.) foi descartado para não inchar o instalador.

Uso no PACA: `PgCloneService` prefere estes binários por caminho
absoluto (app/bin/pgsql/<tool>.exe, mesmo padrão do advpls
embarcado em app/bin/advpls) e só cai para o PATH do sistema se
o embarcado não existir. Erro amigável só se ambos faltarem.
