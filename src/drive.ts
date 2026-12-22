import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { drivesConfig, rcloneEnv, rclonePath } from "./rclone";
import {
  type Config, getSecret, home, randomKey, requireSecret, setSecret, type Space, UserError,
} from "./state";

export interface Drive {
  letter: string;
  label: string;
  remote: string;
}

export const mainDrive = (config: Config): Drive => ({
  letter: config.letter,
  label: "Vexoa Storage",
  remote: "all:",
});

export const spaceDrive = (space: Space, letter: string): Drive => ({
  letter,
  label: space.name,
  remote: `all:${space.name}`,
});

export const allDrives = (config: Config): Drive[] => [
  ...(config.spaces.length ? [mainDrive(config)] : []),
  ...config.spaces.flatMap((s) => (s.letter ? [spaceDrive(s, s.letter)] : [])),
];

const port = (drive: Drive) => 45_600 + drive.letter.charCodeAt(0);
const inUse = (drive: Drive) => existsSync(`${drive.letter}:\\`);

/** Talks to the running drive. Returns undefined when it is not running. */
async function control<T>(drive: Drive, command: string, body = {}, seconds = 5): Promise<T | undefined> {
  const password = await getSecret("control-password");
  if (!password) return undefined;
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${port(drive)}/${command}`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa(`vstorage:${password}`)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(seconds * 1000),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new UserError(`${drive.letter}: is not responding.`);
    }
    return undefined;
  }
  if (!response.ok) throw new Error(`Drive control ${command} failed: ${await response.text()}`);
  return (await response.json()) as T;
}

export interface DriveStatus {
  pending: number;
  failed: number;
  cacheBytes: number;
}

export async function driveStatus(drive: Drive): Promise<DriveStatus | undefined> {
  const stats = await control<{
    diskCache: {
      uploadsInProgress: number;
      uploadsQueued: number;
      erroredFiles: number;
      bytesUsed: number;
    };
  }>(drive, "vfs/stats");
  return (
    stats && {
      pending: stats.diskCache.uploadsInProgress + stats.diskCache.uploadsQueued,
      failed: stats.diskCache.erroredFiles,
      cacheBytes: stats.diskCache.bytesUsed,
    }
  );
}

/** Reloads one path after a change made outside the drive, which never looks by itself. */
export async function refreshDrives(config: Config, space: Space, path: string): Promise<void> {
  const refresh = async (drive: Drive, root: string[]) => {
    const parts = path.split("/").filter(Boolean);
    // Parents first: a drive can only reload folders it already knows about.
    for (let depth = 0; depth <= parts.length; depth++) {
      const dir = [...root, ...parts.slice(0, depth)].join("/");
      const recursive = depth === parts.length ? "true" : "false";
      await control(drive, "vfs/refresh", { recursive, ...(dir && { dir }) }, 120);
    }
  };
  await Promise.all([
    refresh(mainDrive(config), [space.name]),
    space.letter && refresh(spaceDrive(space, space.letter), []),
  ]);
}

async function until(done: () => boolean, seconds: number): Promise<boolean> {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (done()) return true;
    await Bun.sleep(250);
  }
  return false;
}

export async function startDrive(config: Config, drive: Drive): Promise<void> {
  if (await driveStatus(drive)) return;
  if (inUse(drive)) throw new UserError(`${drive.letter}: is already used by something else.`);
  if (!(await getSecret("control-password"))) await setSecret("control-password", randomKey());

  const cacheDir = join(config.cacheDir, drive.letter);
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  const logFile = join(home, `drive-${drive.letter}.log`);
  closeSync(openSync(logFile, "w"));
  const configFile = join(home, "rclone.conf");
  await Bun.write(configFile, drivesConfig(config));

  const child = Bun.spawn(
    [
      rclonePath(), "mount", drive.remote, `${drive.letter}:`,
      "--volname", drive.label,
      "--vfs-cache-mode", "full",
      "--cache-dir", cacheDir,
      "--vfs-cache-max-size", "100Gi",
      "--vfs-cache-min-free-space", "20Gi",
      "--vfs-cache-max-age", "8760h",
      "--vfs-fast-fingerprint",
      "--use-server-modtime",
      // Load the whole folder tree up front and keep it, so browsing never waits on R2.
      "--vfs-refresh",
      "--dir-cache-time", "8760h",
      "--transfers", "16",
      "--rc", "--rc-addr", `127.0.0.1:${port(drive)}`,
      "--log-file", logFile, "--log-level", "NOTICE",
    ],
    {
      env: {
        ...(await rcloneEnv(config)),
        RCLONE_CONFIG: configFile,
        RCLONE_RC_USER: "vstorage",
        RCLONE_RC_PASS: await requireSecret("control-password"),
      },
      stdio: ["ignore", "ignore", "ignore"],
      detached: true,
      windowsHide: true,
    },
  );
  child.unref();

  const ready = await until(() => child.exitCode !== null || inUse(drive), 30);
  if (!ready || child.exitCode !== null) {
    child.kill();
    const log = (await Bun.file(logFile).text()).trim().split(/\r?\n/).slice(-3).join("\n");
    throw new UserError(`${drive.letter}: did not start.\n${log}`);
  }
}

/** Returns false when files are still uploading, and leaves the drive alone. */
export async function stopDrive(drive: Drive): Promise<boolean> {
  const status = await driveStatus(drive);
  if (!status) return true;
  if (status.pending) return false;
  // rclone may close the connection before it answers.
  await control(drive, "core/quit").catch(() => undefined);
  if (!(await until(() => !inUse(drive), 20))) {
    throw new UserError(`${drive.letter}: did not disconnect. Close any files open on it.`);
  }
  return true;
}

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

export async function setAutostart(on: boolean): Promise<void> {
  // conhost keeps the sign-in start from flashing a console window.
  const command = `conhost.exe --headless "${process.execPath}" mount --at-login`;
  const args = on
    ? ["add", RUN_KEY, "/v", "vstorage", "/t", "REG_SZ", "/d", command, "/f"]
    : ["delete", RUN_KEY, "/v", "vstorage", "/f"];
  const code = await Bun.spawn(["reg.exe", ...args], { stdio: ["ignore", "ignore", "ignore"] }).exited;
  if (on && code !== 0) throw new Error("Could not register the sign-in start");
}
