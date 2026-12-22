import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { driveConfig, rcloneEnv, rclonePath } from "./rclone";
import {
  type Config, getSecret, home, randomKey, requireSecret, setSecret, type Space, UserError,
} from "./state";

export const DRIVE_LABEL = "Vexoa Storage";

const port = (config: Config) => 45_600 + config.letter.charCodeAt(0);
const inUse = (letter: string) => existsSync(`${letter}:\\`);

/** Talks to the running drive. Returns undefined when it is not running. */
async function control<T>(config: Config, command: string, body = {}, seconds = 5): Promise<T | undefined> {
  const password = await getSecret("control-password");
  if (!password) return undefined;
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${port(config)}/${command}`, {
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
      throw new UserError(`${config.letter}: is not responding.`);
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

export async function driveStatus(config: Config): Promise<DriveStatus | undefined> {
  const stats = await control<{
    diskCache: {
      uploadsInProgress: number;
      uploadsQueued: number;
      erroredFiles: number;
      bytesUsed: number;
    };
  }>(config, "vfs/stats");
  return (
    stats && {
      pending: stats.diskCache.uploadsInProgress + stats.diskCache.uploadsQueued,
      failed: stats.diskCache.erroredFiles,
      cacheBytes: stats.diskCache.bytesUsed,
    }
  );
}

/** Stops a change made outside the drive from racing an upload of the same files. */
export async function requireUploaded(config: Config, space: Space, path: string): Promise<void> {
  const result = await control<{ queue: { name: string }[] }>(config, "vfs/queue");
  const target = [space.name, path].filter(Boolean).join("/").toLowerCase();
  if (result?.queue.some(({ name }) => `${name.toLowerCase()}/`.startsWith(`${target}/`))) {
    throw new UserError("Files there are still uploading. Try again when vstorage status is clear.");
  }
}

/** Reloads one path after a change made outside the drive, which never looks by itself. */
export async function refreshDrive(config: Config, space: Space, path: string): Promise<void> {
  const parts = path.split("/").filter(Boolean);
  // Parents first: the drive can only reload folders it already knows about.
  for (let depth = 0; depth <= parts.length; depth++) {
    const dir = [space.name, ...parts.slice(0, depth)].join("/");
    const last = depth === parts.length;
    const reply = await control<{ result: Record<string, string> }>(
      config, "vfs/refresh", { dir, recursive: String(last) }, 120,
    );
    // The last part may be a file, or gone. Its parent already covers that.
    if (reply && !last && reply.result[dir] !== "OK") {
      console.log("The drive may show an old view. Fix it with: vstorage unmount, then vstorage mount");
      return;
    }
  }
}

async function until(done: () => boolean, seconds: number): Promise<boolean> {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (done()) return true;
    await Bun.sleep(250);
  }
  return false;
}

export async function startDrive(config: Config): Promise<void> {
  if (await driveStatus(config)) return waitUntilReady(config);
  if (inUse(config.letter)) throw new UserError(`${config.letter}: is already used by something else.`);
  if (!(await getSecret("control-password"))) await setSecret("control-password", randomKey());

  const cacheDir = join(config.cacheDir, config.letter);
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  const logFile = join(home, `drive-${config.letter}.log`);
  closeSync(openSync(logFile, "w"));
  const configFile = join(home, "rclone.conf");
  await Bun.write(configFile, driveConfig(config));

  const child = Bun.spawn(
    [
      rclonePath(), "mount", "all:", `${config.letter}:`,
      "--volname", DRIVE_LABEL,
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
      "--rc", "--rc-addr", `127.0.0.1:${port(config)}`,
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

  await waitUntilReady(config, () => child.exitCode !== null);
}

/** Checking a big upload cache can take minutes, so a live process is never cut short. */
async function waitUntilReady(config: Config, stopped = () => false): Promise<void> {
  const settled = await until(() => stopped() || inUse(config.letter), 300);
  if (!settled) throw new UserError(`${config.letter}: is still starting. Check: vstorage status`);
  if (stopped()) {
    const log = await Bun.file(join(home, `drive-${config.letter}.log`)).text();
    throw new UserError(`${config.letter}: did not start.\n${log.trim().split(/\r?\n/).slice(-3).join("\n")}`);
  }
}

/** Returns false when files are still uploading, and leaves the drive alone. */
export async function stopDrive(config: Config): Promise<boolean> {
  const status = await driveStatus(config);
  if (!status) return true;
  if (status.pending) return false;
  // rclone may close the connection before it answers.
  await control(config, "core/quit").catch(() => undefined);
  if (!(await until(() => !inUse(config.letter), 20))) {
    throw new UserError(`${config.letter}: did not disconnect. Close any files open on it.`);
  }
  return true;
}

/** Points a letter at a space's folder, so both show the same drive. */
export async function addShortcut(config: Config, space: Space, letter: string): Promise<void> {
  if (inUse(letter)) throw new UserError(`${letter}: is already used by something else.`);
  if (!(await subst(`${letter}:`, `${config.letter}:\\${space.name}`))) {
    throw new UserError(`Could not set up ${letter}:`);
  }
}

export const removeShortcut = (letter: string) => subst(`${letter}:`, "/D");

const subst = async (...args: string[]) =>
  (await Bun.spawn(["subst.exe", ...args], { stdio: ["ignore", "ignore", "ignore"] }).exited) === 0;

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
