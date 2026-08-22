const fs = require('fs');

const filePath = 'dist/web/static/index.html';
let data = fs.readFileSync(filePath);

console.log('=== Fixing encoding in dist/index.html ===');

// All double-encoded patterns to fix
const fixes = [
    // ç + Ãµ -> ç + õ (the main bug: c3a7 c383 c2b5 -> c3a7 c3b5)
    [Buffer.from([0xC3, 0xA7, 0xC3, 0x83, 0xC2, 0xB5]), Buffer.from([0xC3, 0xA7, 0xC3, 0xB5])],
    // Standalone Ãµ -> õ
    [Buffer.from([0xC3, 0x83, 0xC2, 0xB5]), Buffer.from([0xC3, 0xB5])],
    // Other double-encoded chars
    [Buffer.from([0xC3, 0x83, 0xC2, 0xA7]), Buffer.from([0xC3, 0xA7])], // Ã§ -> ç
    [Buffer.from([0xC3, 0x83, 0xC2, 0xA3]), Buffer.from([0xC3, 0xA3])], // Ã£ -> ã
    [Buffer.from([0xC3, 0x83, 0xC2, 0xA1]), Buffer.from([0xC3, 0xA1])], // Ã¡ -> á
    [Buffer.from([0xC3, 0x83, 0xC2, 0xA9]), Buffer.from([0xC3, 0xA9])], // Ã© -> é
    [Buffer.from([0xC3, 0x83, 0xC2, 0xAD]), Buffer.from([0xC3, 0xAD])], // Ã­ -> í
    [Buffer.from([0xC3, 0x83, 0xC2, 0xB3]), Buffer.from([0xC3, 0xB3])], // Ã³ -> ó
    [Buffer.from([0xC3, 0x83, 0xC2, 0xBA]), Buffer.from([0xC3, 0xBA])], // Ãº -> ú
    // Em dash double-encoded variants
    [Buffer.from([0xC3, 0xA2, 0xE2, 0x82, 0xAC, 0xC2, 0x80]), Buffer.from([0xE2, 0x80, 0x94])], // â€" -> —
    [Buffer.from([0xC3, 0xA2, 0xE2, 0x82, 0xAC, 0xE2, 0x80, 0x9D]), Buffer.from([0xE2, 0x80, 0x94])], // â€" -> — (with right quote)
];

let totalFixed = 0;
for (const [oldSeq, newSeq] of fixes) {
    let idx = data.indexOf(oldSeq);
    let count = 0;
    while (idx !== -1) {
        const part1 = data.slice(0, idx);
        const part2 = data.slice(idx + oldSeq.length);
        data = Buffer.concat([part1, newSeq, part2]);
        count++;
        idx = data.indexOf(oldSeq, idx + newSeq.length);
    }
    if (count > 0) {
        console.log(`  Fixed ${count}x: ${oldSeq.toString('hex')} -> ${newSeq.toString('hex')}`);
        totalFixed += count;
    }
}

fs.writeFileSync(filePath, data);
console.log(`Total fixes applied: ${totalFixed}`);

// Verify
const checkData = fs.readFileSync(filePath);
const checkPatterns = [
    [Buffer.from([0xC3, 0x83, 0xC2, 0xB5]), 'Ãµ'],
    [Buffer.from([0xC3, 0x83, 0xC2, 0xA7]), 'Ã§'],
    [Buffer.from([0xC3, 0x83, 0xC2, 0xA3]), 'Ã£'],
    [Buffer.from([0xC3, 0x83, 0xC2, 0xA1]), 'Ã¡'],
    [Buffer.from([0xC3, 0x83, 0xC2, 0xA9]), 'Ã©'],
    [Buffer.from([0xC3, 0x83, 0xC2, 0xAD]), 'Ã­'],
    [Buffer.from([0xC3, 0x83, 0xC2, 0xB3]), 'Ã³'],
    [Buffer.from([0xC3, 0x83, 0xC2, 0xBA]), 'Ãº'],
];

console.log('\n=== Verification ===');
let remaining = 0;
for (const [pattern, desc] of checkPatterns) {
    const count = checkData.filter((_, i) => {
        if (i + pattern.length > checkData.length) return false;
        for (let j = 0; j < pattern.length; j++) {
            if (checkData[i + j] !== pattern[j]) return false;
        }
        return true;
    }).length;
    if (count > 0) {
        console.log(`  WARNING: ${desc} still present: ${count}x`);
        remaining += count;
    } else {
        console.log(`  OK: ${desc} not found`);
    }
}

// Also check em-dash
const emDashFixed = checkData.indexOf(Buffer.from([0xE2, 0x80, 0x94])) !== -1;
console.log(`  Em-dash (—) present: ${emDashFixed ? 'SIM' : 'NÃO'}`);

if (remaining === 0) {
    console.log('\n✓ ALL double-encoded patterns FIXED in dist!');
} else {
    console.log(`\n✗ ${remaining} patterns still remain`);
}