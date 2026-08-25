import re

with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'r', encoding='utf-8') as f:
    content = f.read()

# Fix validation in deployLocked - find and replace the exact block
old_block = '''if (!patchPath || !existsSync(patchPath)) {
      return {
        ok: false,
        error: `A pasta do patch "${patchPath}" não existe.`,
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
          error: `Arquivo não encontrado: "${p}"`,
        };
      }
    }'''

content = content.replace(old_block, new_block)

with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'w', encoding='utf-8') as f:
    f.write(content)

print("Done")