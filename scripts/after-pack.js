"use strict";
// electron-builder runs this once the app folder is assembled, before it is
// turned into an installer, AppImage or archive.
const brandWindowsExecutable = require("./brand-packaged-windows-executable");
const { installLinuxLauncher } = require("../backend/services/linux-launcher");

module.exports = async (packContext) => {
  await brandWindowsExecutable(packContext);
  if (packContext.electronPlatformName === "linux") {
    installLinuxLauncher(packContext.appOutDir, packContext.packager.executableName);
  }
};
