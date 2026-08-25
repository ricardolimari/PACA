const fs = require('fs');

let content = fs.readFileSync('C:\\IA\\PACA\\src\\protheus\\rpo-deploy.service.ts', 'utf8');

// Find the validation block using a more careful approach
// Look for the pattern: if (!patchPath || !existsSync(patchPath))
const searchStr = 'if (!patchPath || !existsSync(patchPath))';
const idx = content.indexOf(searchStr);

if (idx === -1) {
    console.log('Pattern not found!');
    process.exit(1);
}

console.log('Found at index:', idx);

// Find the end of the block - look for the closing brace at the right indentation
let braceCount = 0;
let inBlock = false;
let endIdx = -1;

for (let i = idx; i < content.length; i++) {
    if (content[i] === '{') {
        braceCount++;
        inBlock = true;
    } else if (content[i] === '}') {
        braceCount--;
        if (inBlock && braceCount === 0) {
            endIdx = i + 1;
            break;
        }
    }
}

if (endIdx === -1) {
    console.log('Could not find end of block');
    process.exit(1);
}

console.log('Block from', idx, 'to', endIdx);
console.log('Block content:', content.substring(idx, endIdx));

// Replace the block
const newBlock = `if (!patchPaths || patchPaths.length === 0) {
      return {
        ok: false,
        error: \`Nenhum arquivo informado.\`,
      };
    }
    for (const p of patchPaths) {
      if (!existsSync(p)) {
        return {
          ok: false,
          error: \`Arquivo não encontrado: "\${p}"\`,
        };
      }
    }`;

content = content.substring(0, idx) + newBlock + content.substring(endIdx);

fs.writeFileSync('C:\\IA\\PACA\\src\\protheus\\rpo-deploy.service.ts', content, 'utf8');
console.log('Done');