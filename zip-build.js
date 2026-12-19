const AdmZip = require("adm-zip");
const path = require("path");
const fs = require("fs");

const zip = new AdmZip();
const productName = "GetVideosLocally";
const { version } = require("./package.json");
const buildFolder = path.join(__dirname, "dist", `${productName}-win32-x64`);
const zipFileName = `${productName}-Portable-${version}.zip`;

if (!fs.existsSync(buildFolder)) {
  console.error(`❌ Build folder not found: ${buildFolder}`);
  process.exit(1);
}

console.log(`📦 Zipping build folder: ${buildFolder}...`);

try {
  zip.addLocalFolder(buildFolder);
  zip.writeZip(zipFileName);

  // A zip without the download tools opens but cannot download anything.
  const written = new Set(
    new AdmZip(zipFileName).getEntries().map((entry) => entry.entryName),
  );
  const missing = ["yt-dlp.exe", "ffmpeg.exe", "ffprobe.exe", "node.exe"].filter(
    (tool) => !written.has(`resources/bin/${tool}`),
  );
  if (missing.length) {
    fs.rmSync(zipFileName, { force: true });
    throw new Error(`the zip is missing ${missing.join(", ")}`);
  }
  console.log(`✅ Successfully created ${zipFileName}`);
} catch (error) {
  console.error(`❌ Failed to create zip: ${error.message}`);
  process.exit(1);
}
