import re

with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'r', encoding='utf-8') as f:
    content = f.read()

# Fix logger.warn line - use raw string to avoid escape issues
content = content.replace(
    'this.logger.warn(`Deploy de "${patchPath}" rejeitado: ${message}`);',
    'this.logger.warn(`Deploy de "${patchPaths.join(\', \')}" rejeitado: ${message}`);'
)

with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'w', encoding='utf-8') as f:
    f.write(content)

print("Done")