import { mkdirSync } from "node:fs";
import { join } from "node:path";

export interface Space {
  name: string;
  bucket: string;
  archive: boolean;
  encrypted: boolean;
  /** Own drive letter, on top of the folder on the main drive. */
  letter?: string;
}

export interface Config {
  accountId: string;
  accessKeyId: string;
  cacheDir: string;
  letter: string;
  /** The drive's name in Explorer. */
  label: string;
  spaces: Space[];
}

export type SecretName = "api-token" | "recovery-key" | "control-password";

export class UserError extends Error {}

export const BUCKET_PREFIX = "vstorage-";

export const home =
  process.env.VSTORAGE_HOME ?? join(process.env.LOCALAPPDATA ?? ".", "vstorage");
const configFile = join(home, "config.json");

export const DEFAULT_LABEL = "Cloud Storage";

export async function findConfig(): Promise<Config | undefined> {
  const file = Bun.file(configFile);
  if (!(await file.exists())) return undefined;
  const saved = (await file.json()) as Config;
  return { ...saved, label: saved.label ?? DEFAULT_LABEL };
}

export async function loadConfig(): Promise<Config> {
  const config = await findConfig();
  if (!config) throw new UserError("Not signed in. Run: vstorage login");
  return config;
}

export async function saveConfig(config: Config): Promise<void> {
  mkdirSync(home, { recursive: true });
  await Bun.write(configFile, `${JSON.stringify(config, null, 2)}\n`);
}

// Secrets live in Windows Credential Manager, tied to the Windows account.
const service = process.env.VSTORAGE_HOME ? `vstorage:${home}` : "vstorage";

export const getSecret = (name: SecretName) => Bun.secrets.get({ service, name });
export const setSecret = (name: SecretName, value: string) =>
  Bun.secrets.set({ service, name, value });

export async function requireSecret(name: SecretName): Promise<string> {
  const value = await getSecret(name);
  if (!value) throw new UserError(`The saved ${name} is missing. Run: vstorage login`);
  return value;
}

export const randomKey = () =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

/** Stored next to an encrypted space so a wrong recovery key is caught early. */
export const keyCheck = (key: string) =>
  new Bun.CryptoHasher("sha256").update(`vstorage-key-check:${key}`).digest("hex");

export function bucketFor(name: string): string {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9 -]{0,38}[A-Za-z0-9])?$/.test(name)) {
    throw new UserError(
      "Space names use letters, numbers, spaces and hyphens, up to 40 characters.",
    );
  }
  return BUCKET_PREFIX + name.toLowerCase().replace(/[ -]+/g, "-");
}

export function parseLabel(input: string): string {
  if (!/^[^\\/:*?"<>|]{1,32}$/.test(input)) {
    throw new UserError('Drive names have up to 32 characters, without \\ / : * ? " < > or |.');
  }
  return input;
}

export function parseLetter(input: string): string {
  const letter = /^([d-z]):?\\?$/i.exec(input)?.[1];
  if (!letter) throw new UserError(`${input} is not a usable drive letter.`);
  return letter.toUpperCase();
}

/** Splits "Clients/Acme/logo.png" into its space and the path inside it. */
export function resolvePath(config: Config, input: string): { space: Space; path: string } {
  const [first = "", ...rest] = input.split(/[\\/]+/).filter(Boolean);
  const space = config.spaces.find((s) => s.name.toLowerCase() === first.toLowerCase());
  if (!space) {
    const names = config.spaces.map((s) => s.name).join(", ") || "none yet";
    throw new UserError(`No space called "${first}". Spaces: ${names}`);
  }
  if (rest.some((part) => part === "." || part === "..")) {
    throw new UserError("Paths cannot contain . or .. parts.");
  }
  return { space, path: rest.join("/") };
}
