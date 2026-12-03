"use strict";
// The Linux build starts through a small shell launcher that sits where the
// program used to be; the program itself moves to "<name>-bin" next to it.
//
// Chromium's sandbox needs one of two things: user namespaces that an ordinary
// program may create, or a chrome-sandbox helper owned by root with the setuid
// bit. Ubuntu 23.10 and later block the first for programs that have no
// AppArmor profile of their own, and an AppImage or an unpacked folder cannot
// carry the second. With neither, the app stops before it opens a window. The
// launcher checks for that case and only then starts the app without the
// sandbox; everywhere else the sandbox stays on.
const fs = require("fs");
const path = require("path");

const PROGRAM_SUFFIX = "-bin";

function launcherScript(executableName) {
  return [
    "#!/bin/sh",
    "# Starts GetVideosLocally. See backend/services/linux-launcher.js in the source.",
    'here=$(dirname "$(readlink -f "$0")")',
    `program="$here/${executableName}${PROGRAM_SUFFIX}"`,
    "",
    "sandbox_usable() {",
    "  # Chromium refuses to run sandboxed as root.",
    '  [ "$(id -u)" = "0" ] && return 1',
    "  # A setuid helper owned by root works whatever the namespace settings are.",
    '  helper="$here/chrome-sandbox"',
    '  if [ -u "$helper" ] && [ "$(stat -c %u "$helper" 2>/dev/null)" = "0" ]; then',
    "    return 0",
    "  fi",
    "  # Otherwise the sandbox needs user namespaces an ordinary program may create.",
    '  [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = "1" ] && return 1',
    '  [ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null)" = "0" ] && return 1',
    '  [ "$(cat /proc/sys/user/max_user_namespaces 2>/dev/null)" = "0" ] && return 1',
    "  return 0",
    "}",
    "",
    "if sandbox_usable; then",
    '  exec "$program" "$@"',
    "fi",
    'echo "GetVideosLocally: this system does not allow the Chromium sandbox here, starting without it." >&2',
    'exec "$program" --no-sandbox "$@"',
    "",
  ].join("\n");
}

// Moves the packaged program aside and puts the launcher in its place.
function installLinuxLauncher(appOutDir, executableName) {
  const launcherPath = path.join(appOutDir, executableName);
  const programPath = `${launcherPath}${PROGRAM_SUFFIX}`;
  if (!fs.existsSync(programPath)) {
    if (!fs.existsSync(launcherPath)) {
      throw new Error(`Linux launcher: ${launcherPath} is missing`);
    }
    fs.renameSync(launcherPath, programPath);
  }
  fs.writeFileSync(launcherPath, launcherScript(executableName), { mode: 0o755 });
  fs.chmodSync(launcherPath, 0o755);
  return { launcherPath, programPath };
}

// The path a startup entry should run: the launcher, not the program behind it.
function launcherFor(programPath, exists = fs.existsSync) {
  if (!programPath.endsWith(PROGRAM_SUFFIX)) return programPath;
  const launcherPath = programPath.slice(0, -PROGRAM_SUFFIX.length);
  return exists(launcherPath) ? launcherPath : programPath;
}

module.exports = { PROGRAM_SUFFIX, installLinuxLauncher, launcherFor, launcherScript };
