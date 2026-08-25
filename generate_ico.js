const { createCanvas, Image } = require('canvas');
const fs = require('fs');

const inputPath = 'C:\\IA\\PACA\\src\\web\\static\\logo.png';
const outputPath = 'C:\\IA\\PACA\\build-installer\\paca.ico';

const img = new Image();
img.src = fs.readFileSync(inputPath);

console.log(`Original image size: ${img.width}x${img.height}`);

const size = Math.max(img.width, img.height);
const canvas = createCanvas(size, size);
const ctx = canvas.getContext('2d');
ctx.fillStyle = 'transparent';
ctx.fillRect(0, 0, size, size);

const x = (size - img.width) / 2;
const y = (size - img.height) / 2;
ctx.drawImage(img, x, y);

const sizes = [16, 24, 32, 48, 64, 128, 256];
const buffers = [];

for (const size of sizes) {
  const canvasSmall = createCanvas(size, size);
  const ctxSmall = canvasSmall.getContext('2d');
  ctxSmall.fillStyle = 'transparent';
  ctxSmall.fillRect(0, 0, size, size);
  ctxSmall.drawImage(canvas, 0, 0, size, size);
  const pngBuffer = canvasSmall.toBuffer('image/png');
  buffers.push({ size, data: pngBuffer });
}

const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);

let offset = 6 + 16 * sizes.length;
const entries = [];

for (const { size, data } of buffers) {
  const entry = Buffer.alloc(16);
  entry.writeUInt8(size === 256 ? 0 : size, 0);
  entry.writeUInt8(size === 256 ? 0 : size, 1);
  entry.writeUInt8(0, 2);
  entry.writeUInt8(0, 3);
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(size * size * 4, 8);
  entry.writeUInt32LE(0, 10);
  entries.push({ entry, data });
}

let currentOffset = 6 + 16 * sizes.length;
for (const item of entries) {
  item.entry.writeUInt32LE(currentOffset, 10);
  currentOffset += item.data.length;
}

const totalSize = 6 + 16 * sizes.length + entries.reduce((sum, item) => sum + item.data.length, 0);
const icoBuffer = Buffer.alloc(totalSize);
let pos = 0;

header.copy(icoBuffer, pos);
pos += 6;

for (const item of entries) {
  item.entry.copy(icoBuffer, pos);
  pos += 16;
}

for (const item of entries) {
  item.data.copy(icoBuffer, pos);
  pos += item.data.length;
}

fs.writeFileSync('C:\\IA\\PACA\\build-installer\\paca.ico', icoBuffer);
console.log('ICO file generated successfully!');