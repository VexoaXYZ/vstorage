import { existsSync } from "node:fs";
import { type Config, requireSecret, type Space, UserError } from "./state";

export function rclonePath(): string {
  const found = Bun.which("rclone");
  if (found) return found;
  // winget only updates PATH for new shells.
  const root = `${process.env.LOCALAPPDATA}/Microsoft/WinGet/Packages`;
  const packages = new Bun.Glob("Rclone.Rclone_*/*/rclone.exe");
  for (const path of existsSync(root) ? packages.scanSync({ cwd: root, absolute: true }) : []) return path;
  throw new UserError("rclone is missing. Run: winget install Rclone.Rclone");
}

/** The drive reads its upload queue through a command that rclone 1.68 added. */
export async function requireRclone(path = rclonePath()): Promise<void> {
  const child = Bun.spawn([path, "version"], { stdout: "pipe", stderr: "ignore", windowsHide: true });
  const version = /^rclone v(\d+\.\d+)/.exec(await new Response(child.stdout).text())?.[1];
  if (version && Bun.semver.order(`${version}.0`, "1.68.0") < 0) {
    throw new UserError(`rclone ${version} is too old. Run: winget upgrade Rclone.Rclone`);
  }
}

const remoteName = (kind: "files" | "trash", space: Space) =>
  `${kind}_${space.bucket.replaceAll("-", "_")}`;

/** Where a space's files or trash live, as an rclone path. */
export function remote(kind: "files" | "trash", space: Space, path = ""): string {
  return space.encrypted
    ? `${remoteName(kind, space)}:${path}`
    : `r2:${space.bucket}/${kind}${path && `/${path}`}`;
}

/**
 * Builds rclone's whole config as environment variables, so keys never reach
 * a config file or a command line.
 */
export async function rcloneEnv(config: Config, newToken?: string): Promise<Record<string, string>> {
  const token = newToken ?? (await requireSecret("api-token"));
  const env: Record<string, string> = {
    // Settings from the user's own rclone must not change where we read and write.
    ...Object.fromEntries(
      Object.entries(process.env as Record<string, string>).filter(([key]) => !/^RCLONE_/i.test(key)),
    ),
    RCLONE_CONFIG: "NUL",
    RCLONE_CONFIG_R2_TYPE: "s3",
    RCLONE_CONFIG_R2_PROVIDER: "Cloudflare",
    RCLONE_CONFIG_R2_REGION: "auto",
    RCLONE_CONFIG_R2_ENDPOINT:
      process.env.VSTORAGE_S3 ?? `https://${config.accountId}.r2.cloudflarestorage.com`,
    RCLONE_CONFIG_R2_ACCESS_KEY_ID: config.accessKeyId,
    // Cloudflare defines the S3 secret as the SHA-256 of the API token.
    RCLONE_CONFIG_R2_SECRET_ACCESS_KEY: new Bun.CryptoHasher("sha256").update(token).digest("hex"),
    RCLONE_CONFIG_R2_NO_CHECK_BUCKET: "true",
    // Keeps empty folders, which object storage otherwise forgets.
    RCLONE_CONFIG_R2_DIRECTORY_MARKERS: "true",
    RCLONE_CONFIG_R2_CHUNK_SIZE: "32Mi",
  };
  if (config.spaces.some((s) => s.encrypted)) {
    const password = await obscure(await requireSecret("recovery-key"));
    for (const space of config.spaces.filter((s) => s.encrypted)) {
      for (const kind of ["files", "trash"] as const) {
        const key = `RCLONE_CONFIG_${remoteName(kind, space).toUpperCase()}`;
        env[`${key}_TYPE`] = "crypt";
        env[`${key}_REMOTE`] = `r2:${space.bucket}/${kind}`;
        env[`${key}_PASSWORD`] = password;
        env[`${key}_FILENAME_ENCODING`] = "base64";
      }
    }
  }
  return env;
}

/**
 * The drive's own remote, which joins every space. It holds no keys, and must
 * come from a file: rclone names the upload cache after a hash of any settings
 * passed another way, so adding a space would strand unfinished uploads.
 */
export const driveConfig = (config: Config) => {
  const upstreams = config.spaces.map((s) => `"${s.name}=${remote("files", s)}"`).join(" ");
  return `[all]\ntype = combine\nupstreams = ${upstreams}\n`;
};

async function obscure(value: string): Promise<string> {
  const child = Bun.spawn([rclonePath(), "obscure", "-"], {
    stdin: new Blob([value]),
    stdout: "pipe",
    windowsHide: true,
  });
  const text = (await new Response(child.stdout).text()).trim();
  if ((await child.exited) !== 0 || !text) throw new Error("rclone could not prepare the key");
  return text;
}

export interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

export class Rclone {
  /** Pass a token to use one that is not saved yet. */
  constructor(
    private config: Config,
    private token?: string,
  ) {}

  async try(args: string[], stdin?: string): Promise<Result> {
    const child = Bun.spawn([rclonePath(), ...args], {
      env: await rcloneEnv(this.config, this.token),
      stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stdout, stderr };
  }

  async run(args: string[], stdin?: string): Promise<string> {
    const { code, stdout, stderr } = await this.try(args, stdin);
    if (code !== 0) throw failed(args, stderr);
    return stdout;
  }

  /** Runs with rclone's own progress display in the terminal. */
  async show(args: string[]): Promise<void> {
    const child = Bun.spawn([rclonePath(), ...args, "--progress"], {
      env: await rcloneEnv(this.config),
      stdio: ["ignore", "inherit", "inherit"],
    });
    if ((await child.exited) !== 0) {
      throw new UserError("The transfer did not finish. Run it again to continue.");
    }
  }

  /** What is at a path: a file, a folder or nothing. */
  async kind(path: string): Promise<"file" | "folder" | undefined> {
    const args = ["lsjson", "--stat", path];
    const { code, stdout, stderr } = await this.try(args);
    // 3 is directory not found, 4 is file not found.
    if (code === 3 || code === 4) return undefined;
    if (code !== 0) throw failed(args, stderr);
    const entry = JSON.parse(stdout) as { IsDir: boolean } | null;
    return entry ? (entry.IsDir ? "folder" : "file") : undefined;
  }

  /** Moves a file or folder inside storage without downloading it. */
  async move(kind: "file" | "folder", from: string, to: string): Promise<void> {
    if (kind === "file") {
      await this.run(["moveto", from, to, "--server-side-across-configs"]);
      return;
    }
    await this.run([
      "move", from, to,
      "--server-side-across-configs", "--create-empty-src-dirs", "--delete-empty-src-dirs",
    ]);
    await this.try(["rmdirs", from]);
  }
}

function failed(args: string[], stderr: string): UserError {
  const lines = stderr.trim().split(/\r?\n/).slice(-3).join("\n");
  return new UserError(`rclone ${args[0]} failed:\n${lines}`);
}
