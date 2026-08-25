import re

with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'r', encoding='utf-8') as f:
    content = f.read()

# Fix logger.warn line
content = re.sub(
    r'this\.logger\.warn\(`Deploy de "\\$\{patchPath\\}" rejeitado: \$\{message\}`\);',
    "this.logger.warn(`Deploy de \"${patchPaths.join(', ')}\" rejeitado: ${message}`);",
    content
)

# Fix deployLocked signature
content = re.sub(
    r'private async deployLocked\(\s*environmentId: string,\s*patchPath: string,',
    'private async deployLocked(\n    environmentId: string,\n    patchPaths: string[],',
    content
)

with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'w', encoding='utf-8') as f:
    f.write(content)

print("Done")