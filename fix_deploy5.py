with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'r', encoding='utf-8') as f:
    content = f.read()

# Fix validation in deployLocked - use exact bytes from file
old_block = '''if (!patchPath || !existsSync(patchPath)) {
      return {
        ok: false,
        error: `A pasta do patch "${patchPath}" n\u00e3o existe.`,
      };
    }'''

new_block = '''if (!patchPaths || patchPaths.length === 0) {
      return {
        ok: false,
        error: `Nenhum arquivo informado.`,
      };
    }
    for (const p of patchPaths) {
      if (!existsSync(p)) {
        return {
          ok: false,
          error: `Arquivo n\u00e3o encontrado: "\${p}"`,
        };
      }
    }'''

content = content.replace(old_block, new_block)

with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'w', encoding='utf-8') as f:
    f.write(content)

print("Done")