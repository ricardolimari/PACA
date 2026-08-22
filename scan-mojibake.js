#!/usr/bin/env node
/**
 * Scan project for mojibake (double-encoded UTF-8) patterns
 * Run with: node scan-mojibake.js
 * Exit code: 0 = clean, 1 = issues found
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname);

// Patterns to scan (byte sequences)
const MOJIBAKE_PATTERNS = [
    // Standard Latin-1 double-encoded chars (UTF-8 misread as Latin-1/Win-1252)
    { bytes: Buffer.from([0xC3, 0x83, 0xC2, 0xA7]), char: 'ç', desc: 'c-cedilla double-encoded' },
    { bytes: Buffer.from([0xC3, 0x83, 0xC2, 0xA3]), char: 'ã', desc: 'a-tilde double-encoded' },
    { bytes: Buffer.from([0xC3, 0x83, 0xC2, 0xA1]), char: 'á', desc: 'a-acute double-encoded' },
    { bytes: Buffer.from([0xC3, 0x83, 0xC2, 0xA9]), char: 'é', desc: 'e-acute double-encoded' },
    { bytes: Buffer.from([0xC3, 0x83, 0xC2, 0xAD]), char: 'í', desc: 'i-acute double-encoded' },
    { bytes: Buffer.from([0xC3, 0x83, 0xC2, 0xB3]), char: 'ó', desc: 'o-acute double-encoded' },
    { bytes: Buffer.from([0xC3, 0x83, 0xC2, 0xBA]), char: 'ú', desc: 'u-acute double-encoded' },
    { bytes: Buffer.from([0xC3, 0x83, 0xC2, 0xB5]), char: 'õ', desc: 'o-tilde double-encoded' },
    { bytes: Buffer.from([0xC3, 0x83, 0xC2, 0xAA]), char: 'ê', desc: 'e-circumflex double-encoded' },
    { bytes: Buffer.from([0xC3, 0x83, 0xC2, 0xA0]), char: 'à', desc: 'a-grave double-encoded' },
    { bytes: Buffer.from([0xC3, 0x83, 0xC2, 0xB4]), char: 'ô', desc: 'o-circumflex double-encoded' },
    { bytes: Buffer.from([0xC3, 0x83, 0xC2, 0xBC]), char: 'ü', desc: 'u-umlaut double-encoded' },
    
    // Em dash / special chars double-encoded via Windows-1252
    { bytes: Buffer.from([0xC3, 0xA2, 0xE2, 0x82, 0xAC]), char: '— (em-dash)', desc: 'em-dash double-encoded via Win-1252' },
    { bytes: Buffer.from([0xC3, 0xA2, 0xE2, 0x82, 0xAC, 0xC2, 0xA6]), char: '… (ellipsis)', desc: 'ellipsis double-encoded via Win-1252' },
    { bytes: Buffer.from([0xC3, 0xA2, 0xE2, 0x82, 0xAC, 0xE2, 0x80, 0x9C]), char: '—" (em-dash+quote)', desc: 'em-dash+left-quote double-encoded via Win-1252' },
];

const INCLUDE_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.json', '.html', '.md', '.css', '.scss'];
const EXCLUDE_DIRS = ['node_modules', 'dist', 'build', '.git', 'dist-install', 'graphify-out', '__pycache__', '.claude'];
const EXCLUDE_FILES = ['AGENTS.md', 'fix-encoding.js', 'scan-mojibake.js'];

function shouldScan(file) {
    const ext = path.extname(file).toLowerCase();
    if (!INCLUDE_EXTS.includes(ext)) return false;
    const rel = path.relative(ROOT, file);
    for (const dir of EXCLUDE_DIRS) {
        if (rel.includes(dir + path.sep) || rel.startsWith(dir + path.sep)) return false;
    }
    const filename = path.basename(file);
    if (EXCLUDE_FILES.includes(filename)) return false;
    return true;
}

function scanFile(filepath) {
    const data = fs.readFileSync(filepath);
    const results = [];
    
    for (const pattern of MOJIBAKE_PATTERNS) {
        let idx = data.indexOf(pattern.bytes);
        while (idx !== -1) {
            results.push({
                pattern: pattern.desc,
                char: pattern.char,
                offset: idx,
                hex: pattern.bytes.toString('hex')
            });
            idx = data.indexOf(pattern.bytes, idx + 1);
        }
    }
    return results;
}

function main() {
    console.log('=== MoJibake Scanner ===');
    console.log('Scanning:', ROOT);
    console.log('');
    
    let totalIssues = 0;
    let filesScanned = 0;
    let filesWithIssues = 0;
    
    function walk(dir) {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!EXCLUDE_DIRS.includes(entry.name)) {
                    walk(fullPath);
                }
            } else if (entry.isFile()) {
                if (shouldScan(fullPath)) {
                    filesScanned++;
                    const issues = scanFile(fullPath);
                    if (issues.length > 0) {
                        filesWithIssues++;
                        const rel = path.relative(ROOT, fullPath);
                        console.log(`\n❌ ${rel}:`);
                        for (const issue of issues) {
                            console.log(`   ${issue.pattern} (${issue.char}) at offset ${issue.offset} [hex: ${issue.hex}]`);
                            totalIssues++;
                        }
                    }
                }
            }
        }
    }
    
    walk(ROOT);
    
    console.log('\n=== SUMMARY ===');
    console.log(`Files scanned: ${filesScanned}`);
    console.log(`Files with issues: ${filesWithIssues}`);
    console.log(`Total mojibake occurrences: ${totalIssues}`);
    
    if (totalIssues === 0) {
        console.log('\n✅ CLEAN - No mojibake found!');
        process.exit(0);
    } else {
        console.log('\n❌ MOJIBAKE DETECTED - Fix required!');
        process.exit(1);
    }
}

main();