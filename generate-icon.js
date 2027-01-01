// generate-icon.js - Write every logo file from the drawing in assets/logo.svg.
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const at = (...parts) => path.resolve(__dirname, ...parts);
const logo = fs.readFileSync(at('assets', 'logo.svg'));
const icoSizes = [16, 24, 32, 48, 64, 128, 256];

const render = (size) =>
  sharp(logo, { density: 600 })
    .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9 })
    .toBuffer();

function createIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = 6 + images.length * 16;
  const entries = images.map(({ size, buffer }) => {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(buffer.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += buffer.length;
    return entry;
  });
  return Buffer.concat([header, ...entries, ...images.map(({ buffer }) => buffer)]);
}

(async () => {
  const ico = createIco(await Promise.all(icoSizes.map(async (size) => ({ size, buffer: await render(size) }))));
  for (const file of ['public/Logo1.ico', 'assets/Logo1.ico', 'favicon.ico']) fs.writeFileSync(at(file), ico);
  fs.writeFileSync(at('assets', 'Logo 1.png'), await render(500));
  fs.writeFileSync(at('assets', 'icon.png'), await render(512));
  for (const size of [16, 32, 48, 128]) fs.writeFileSync(at('browser-extension', 'icons', `${size}.png`), await render(size));
  console.log(`Logo files written. ICO sizes: ${icoSizes.join(', ')}`);
})().catch((error) => {
  console.error('Could not write the logo files:', error);
  process.exit(1);
});
