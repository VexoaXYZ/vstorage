#!/usr/bin/env bun
import { existsSync, statfsSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Cloudflare, TRASH_DAYS } from "./cloudflare";
import {
  addShortcut, countUnsent, driveStatus, isRunning, refreshDrive, removeShortcut, requireUploaded, setAutostart,
  startDrive, stopDrive,
} from "./drive";
import { ask, askHidden } from "./prompt";
import { Rclone, rclonePath, remote } from "./rclone";
import {
  bucketFor, type Config, DEFAULT_LABEL, findConfig, getSecret, home, keyCheck, loadConfig, parseLabel,
  parseLetter, randomKey,
  requireSecret, resolvePath, saveConfig, setSecret, type Space, UserError,
} from "./state";

const HELP = `vstorage: Cloudflare R2 as a drive

  vstorage login                       Connect your Cloudflare account
  vstorage space add <name>            New space (--archive, --encrypt)
  vstorage space list                  Spaces with size and monthly cost
  vstorage space remove <name>         Delete an empty space
  vstorage mount                       Connect the drive, now and at sign-in
  vstorage unmount                     Disconnect it (--no-autostart to keep it off)
  vstorage link <space> <X:>           Give a space its own letter
  vstorage unlink <space>              Take that letter away
  vstorage status                      Whether everything is uploaded

  vstorage push <path> <space/folder>  Upload a file or folder
  vstorage pull <space/path> <folder>  Download a file or folder
  vstorage ls <space/folder>           List a folder
  vstorage rm <space/path>             Move to trash for ${TRASH_DAYS} days
  vstorage trash [space]               Show the trash
  vstorage restore <space/path>        Bring back the latest deleted copy
  vstorage share <space/file>          Download link (--days 1 to 7)

  vstorage recovery-key                Show the key for encrypted spaces`;

// R2 rates in dollars per GB a month, from 2027.
const RATE = { standard: 0.0185, archive: 0.01 };
const WARN_ABOVE = 20;
const MANIFEST = "vstorage.json";

interface Manifest {
  name: string;
  archive: boolean;
  encrypted: boolean;
  keyCheck?: string;
}

function readArguments() {
  try {
    return parseArgs({
      args: Bun.argv.slice(2),
      allowPositionals: true,
      options: {
        archive: { type: "boolean" },
        encrypt: { type: "boolean" },
        days: { type: "string" },
        "at-login": { type: "boolean" },
        "no-autostart": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    console.error(`${(error as Error).message}\nSee: vstorage --help`);
    process.exit(1);
  }
}

const { values: flags, positionals } = readArguments();

function arg(index: number, name: string): string {
  const value = positionals[index];
  if (!value) throw new UserError(`Missing ${name}. See: vstorage --help`);
  return value;
}

const size = (bytes: number) =>
  bytes < 1e6 ? `${(bytes / 1e3).toFixed(1)} KB`
  : bytes < 1e9 ? `${(bytes / 1e6).toFixed(1)} MB`
  : `${(bytes / 1e9).toFixed(2)} GB`;

const client = async (config: Config) =>
  new Cloudflare(config.accountId, await requireSecret("api-token"));

function roomiestDrive(): string {
  let best = { letter: "C", free: 0 };
  for (const letter of "CDEFGHIJKLMNOPQRSTUVWXYZ") {
    try {
      const { bavail, bsize } = statfsSync(`${letter}:\\`);
      if (bavail * bsize > best.free) best = { letter, free: bavail * bsize };
    } catch {
      // No such drive, or an empty card reader.
    }
  }
  return `${best.letter}:\\vstorage-cache`;
}

async function login() {
  const previous = await findConfig();
  const account = await ask("Cloudflare account ID", previous?.accountId);
  const accountId = /[0-9a-f]{32}/i.exec(account)?.[0].toLowerCase();
  if (!accountId) throw new UserError("That is not an account ID. It is 32 letters and numbers.");
  if (previous && previous.accountId !== accountId && previous.spaces.length) {
    throw new UserError("This PC is already connected to another Cloudflare account.");
  }
  const cacheDir = previous?.cacheDir ?? resolve(await ask("Cache folder", roomiestDrive()));
  const label = parseLabel(await ask("Drive name", previous?.label ?? DEFAULT_LABEL));
  const token = await askHidden("API token value (hidden)");
  const cloudflare = new Cloudflare(accountId, token);
  const accessKeyId = await cloudflare.verifyToken();
  const buckets = await cloudflare.listBuckets();

  const config: Config = {
    accountId, accessKeyId, cacheDir, letter: previous?.letter ?? "V", label, spaces: [],
  };
  // Spaces describe themselves, so a new PC finds them again.
  const rclone = new Rclone(config, token);
  const checks = new Set<string>();
  for (const bucket of buckets) {
    const file = `r2:${bucket}/${MANIFEST}`;
    if (!(await rclone.kind(file))) {
      console.log(`Skipped ${bucket}: it has no ${MANIFEST}.`);
      continue;
    }
    const manifest = JSON.parse(await rclone.run(["cat", file])) as Manifest;
    if (bucketFor(manifest.name) !== bucket) throw new UserError(`${bucket} has a ${MANIFEST} for another space.`);
    const letter = previous?.spaces.find((s) => s.bucket === bucket)?.letter;
    if (manifest.keyCheck) checks.add(manifest.keyCheck);
    config.spaces.push({
      name: manifest.name, bucket, archive: manifest.archive, encrypted: manifest.encrypted,
      ...(letter && { letter }),
    });
  }
  if (checks.size) {
    const opensAll = (key: string) => [...checks].every((check) => check === keyCheck(key));
    let key = await getSecret("recovery-key");
    if (!key || !opensAll(key)) key = await askHidden("Recovery key (hidden)");
    if (!opensAll(key)) {
      throw new UserError("That recovery key does not match your encrypted spaces.");
    }
    await setSecret("recovery-key", key);
  }
  await setSecret("api-token", token);
  await saveConfig(config);
  console.log(`Signed in. Spaces found: ${config.spaces.map((s) => s.name).join(", ") || "none yet"}`);
  await reconnect(config);
}

/** Restarts a running drive so it picks up changed spaces or a new token. */
async function reconnect(config: Config) {
  if (!(await isRunning(config))) return;
  if (!(await stopDrive(config))) {
    console.log(`Files are still uploading, so ${config.letter}: was left alone. Later run: vstorage unmount, then vstorage mount`);
    console.log("If they never finish, restart the PC. Uploads for the spaces in vstorage space list then carry on.");
    return;
  }
  await startDrive(config);
}

async function spaceAdd() {
  const config = await loadConfig();
  const name = arg(2, "space name");
  const bucket = bucketFor(name);
  if (config.spaces.some((s) => s.bucket === bucket)) throw new UserError(`${name} already exists.`);
  const space: Space = { name, bucket, archive: !!flags.archive, encrypted: !!flags.encrypt };

  let key = space.encrypted ? await getSecret("recovery-key") : undefined;
  const newKey = space.encrypted && !key;
  const firstEncrypted = space.encrypted && !config.spaces.some((s) => s.encrypted);
  if (newKey && !firstEncrypted) {
    throw new UserError("The key for your encrypted spaces is missing. Run: vstorage login");
  }
  if (newKey) {
    key = randomKey();
    await setSecret("recovery-key", key);
  }
  const manifest: Manifest = {
    name, archive: space.archive, encrypted: space.encrypted, ...(key && { keyCheck: keyCheck(key) }),
  };

  rclonePath(); // Fails here if rclone is missing, before anything is created.
  const cloudflare = await client(config);
  await cloudflare.createBucket(bucket, space.archive);
  const next = { ...config, spaces: [...config.spaces, space] };
  const rclone = new Rclone(next);
  try {
    await cloudflare.setLifecycle(bucket);
    await rclone.run(["mkdir", `r2:${bucket}/files`]);
    await rclone.run(["rcat", `r2:${bucket}/${MANIFEST}`], JSON.stringify(manifest));
  } catch (error) {
    await rclone.try(["rmdirs", `r2:${bucket}/files`]);
    await rclone.try(["deletefile", `r2:${bucket}/${MANIFEST}`]);
    await cloudflare.deleteBucket(bucket).catch(() => undefined);
    throw error;
  }
  await saveConfig(next);
  console.log(`Added ${name}.`);
  if (firstEncrypted) {
    console.log("This space is encrypted. Run vstorage recovery-key and save it in your password manager.");
  }
  await reconnect(next);
}

async function spaceList() {
  const config = await loadConfig();
  if (!config.spaces.length) return console.log("No spaces yet. Run: vstorage space add <name>");
  const rclone = new Rclone(config);
  let total = 0;
  const rows = await Promise.all(
    config.spaces.map(async (space) => {
      const { bytes } = JSON.parse(
        await rclone.run(["size", "--json", "--fast-list", `r2:${space.bucket}`]),
      ) as { bytes: number };
      const cost = (bytes / 1e9) * (space.archive ? RATE.archive : RATE.standard);
      total += cost;
      return {
        Space: space.name,
        Size: size(bytes),
        Monthly: `$${cost.toFixed(2)}`,
        Tier: space.archive ? "Archive" : "Normal",
        Encrypted: space.encrypted ? "Yes" : "No",
        Drive: space.letter ? `${space.letter}:` : `${config.letter}:\\${space.name}`,
      };
    }),
  );
  console.table(Object.fromEntries(rows.map(({ Space, ...row }) => [Space, row])));
  console.log(`About $${total.toFixed(2)} a month for storage, trash included, before Cloudflare's free 10 GB.`);
  if (total > WARN_ABOVE) console.log(`Warning: that is above your $${WARN_ABOVE} mark.`);
}

async function spaceRemove() {
  const config = await loadConfig();
  const { space } = resolvePath(config, arg(2, "space name"));
  const running = await isRunning(config);
  // The drive goes first, so nothing can still be on its way into the space.
  if (!(await stopDrive(config))) throw new UserError(`${config.letter}: is still uploading.`);
  let next = config;
  try {
    await requireUploaded(config, space);
    await deleteSpace(config, space);
    if (space.letter) await removeShortcut(config, space, space.letter);
    next = { ...config, spaces: config.spaces.filter((s) => s !== space) };
    await saveConfig(next);
    console.log(`Removed ${space.name}.`);
  } finally {
    if (running && next.spaces.length) await startDrive(next);
  }
}

async function deleteSpace(config: Config, space: Space) {
  const rclone = new Rclone(config);
  for (const kind of ["files", "trash"] as const) {
    const at = `r2:${space.bucket}/${kind}`;
    if ((await rclone.kind(at)) && (await rclone.run(["lsf", "-R", "--files-only", at])).trim()) {
      throw new UserError(`${space.name} still has files${kind === "trash" ? " in its trash" : ""}, so it was kept.`);
    }
  }
  const file = `r2:${space.bucket}/${MANIFEST}`;
  const manifest = await rclone.run(["cat", file]);
  for (const kind of ["files", "trash"]) await rclone.try(["rmdirs", `r2:${space.bucket}/${kind}`]);
  await rclone.run(["deletefile", file]);
  try {
    await (await client(config)).deleteBucket(space.bucket);
  } catch (error) {
    await rclone.run(["rcat", file], manifest);
    throw error;
  }
}

async function mount() {
  const config = await loadConfig();
  if (!config.spaces.length) throw new UserError("Add a space first: vstorage space add <name>");
  // At sign-in the network can take a while to come up.
  const attempts = flags["at-login"] ? 10 : 1;
  for (let attempt = 1; ; attempt++) {
    try {
      await startDrive(config);
      break;
    } catch (error) {
      if (attempt >= attempts) throw error;
      await Bun.sleep(10_000);
    }
  }
  console.log(`${config.letter}: is connected (${config.label}).`);
  for (const space of config.spaces) {
    if (space.letter && !existsSync(`${space.letter}:\\`)) await addShortcut(config, space, space.letter);
  }
  if (!flags["at-login"]) await setAutostart(true);
}

async function unmount() {
  const config = await loadConfig();
  if (flags["no-autostart"]) await setAutostart(false);
  if (!(await stopDrive(config))) {
    throw new UserError(`${config.letter}: is still uploading. Check: vstorage status`);
  }
  for (const space of config.spaces) if (space.letter) await removeShortcut(config, space, space.letter);
  console.log(`${config.letter}: is disconnected.`);
}

async function link() {
  const config = await loadConfig();
  const { space } = resolvePath(config, arg(1, "space"));
  const letter = parseLetter(arg(2, "drive letter"));
  if (space.letter) throw new UserError(`${space.name} already has ${space.letter}:`);
  if (!(await isRunning(config))) throw new UserError("Connect the drive first: vstorage mount");
  await addShortcut(config, space, letter);
  space.letter = letter;
  await saveConfig(config);
  console.log(`${space.name} is on ${letter}:`);
}

async function unlink() {
  const config = await loadConfig();
  const { space } = resolvePath(config, arg(1, "space"));
  if (!space.letter) throw new UserError(`${space.name} has no letter of its own.`);
  await removeShortcut(config, space, space.letter);
  delete space.letter;
  await saveConfig(config);
  console.log(`${space.name} is only on ${config.letter}: now.`);
}

async function status() {
  const config = await loadConfig();
  const state = await driveStatus(config);
  if (!state) {
    const unsent = await countUnsent(config);
    const waiting = unsent ? ` ${unsent} files are waiting to upload.` : "";
    return console.log(`${config.letter}: is not connected.${waiting} Run: vstorage mount`);
  }
  const uploads = state.pending
    ? `${state.pending} still uploading, keep your local copies`
    : "everything uploaded";
  console.log(`${config.letter}: ${config.label}: ${uploads}, cache ${size(state.cacheBytes)}`);
  if (!state.retrying.length) return;
  console.log(`\nFailed at least once and being retried:\n${state.retrying.map((name) => `  ${name}`).join("\n")}`);
  console.log(`The reason is in ${join(home, `drive-${config.letter}.log`)}`);
  process.exitCode = 1;
}

async function push() {
  const config = await loadConfig();
  const source = resolve(arg(1, "path to upload"));
  if (!existsSync(source)) throw new UserError(`${source} does not exist.`);
  const { space, path } = resolvePath(config, arg(2, "space"));
  // Like Explorer: a folder keeps its own name inside the target.
  const folder = statSync(source).isDirectory();
  const target = folder
    ? [path, basename(source)].filter(Boolean).join("/")
    : path;
  await requireUploaded(config, space, target);
  await new Rclone(config).show(["copy", source, remote("files", space, target), "--create-empty-src-dirs"]);
  await refreshDrive(config, space, folder ? target : `${target}/${basename(source)}`, folder);
  console.log(`Uploaded to ${[space.name, target].filter(Boolean).join("/")}`);
}

async function pull() {
  const config = await loadConfig();
  const { space, path } = resolvePath(config, arg(1, "space path"));
  const folder = resolve(arg(2, "local folder"));
  const rclone = new Rclone(config);
  const from = remote("files", space, path);
  const kind = await rclone.kind(from);
  if (!kind) throw new UserError(`${space.name}/${path} does not exist.`);
  const target = kind === "folder" ? resolve(folder, basename(path) || space.name) : folder;
  await rclone.show(["copy", from, target, "--create-empty-src-dirs"]);
  console.log(`Downloaded to ${target}`);
}

async function ls() {
  const config = await loadConfig();
  const { space, path } = resolvePath(config, arg(1, "space"));
  const entries = JSON.parse(
    await new Rclone(config).run(["lsjson", "--no-modtime", remote("files", space, path)]),
  ) as { Name: string; Size: number; IsDir: boolean }[];
  for (const entry of entries) {
    console.log(`${(entry.IsDir ? "folder" : size(entry.Size)).padStart(10)}  ${entry.Name}`);
  }
}

async function rm() {
  const config = await loadConfig();
  const { space, path } = resolvePath(config, arg(1, "space path"));
  if (!path) throw new UserError("Name a file or folder inside the space.");
  await requireUploaded(config, space, path);
  const rclone = new Rclone(config);
  const from = remote("files", space, path);
  const kind = await rclone.kind(from);
  if (!kind) throw new UserError(`${space.name}/${path} does not exist.`);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  await rclone.move(kind, from, remote("trash", space, `${stamp}/${path}`));
  await refreshDrive(config, space, path, false);
  console.log(`Moved to trash for ${TRASH_DAYS} days. Undo: vstorage restore "${space.name}/${path}"`);
}

/** Deletion times that have something in the trash, newest first. */
async function trashStamps(rclone: Rclone, space: Space): Promise<string[]> {
  const root = remote("trash", space);
  if (!(await rclone.kind(root))) return [];
  const names = (await rclone.run(["lsf", "--dirs-only", root])).split(/\r?\n/).filter(Boolean);
  return names.map((name) => name.replace(/\/$/, "")).sort().reverse();
}

async function trash() {
  const config = await loadConfig();
  const spaces = positionals[1] ? [resolvePath(config, positionals[1]).space] : config.spaces;
  const rclone = new Rclone(config);
  let shown = 0;
  for (const space of spaces) {
    for (const stamp of await trashStamps(rclone, space)) {
      const files = (await rclone.run(["lsf", "-R", "--files-only", remote("trash", space, stamp)]))
        .split(/\r?\n/).filter(Boolean);
      for (const file of files) console.log(`${stamp.slice(0, 10)}  ${space.name}/${file}`);
      shown += files.length;
    }
  }
  if (!shown) console.log("The trash is empty.");
}

async function restore() {
  const config = await loadConfig();
  const { space, path } = resolvePath(config, arg(1, "space path"));
  if (!path) throw new UserError("Name a file or folder inside the space.");
  await requireUploaded(config, space, path);
  const rclone = new Rclone(config);
  const to = remote("files", space, path);
  for (const stamp of await trashStamps(rclone, space)) {
    const from = remote("trash", space, `${stamp}/${path}`);
    const kind = await rclone.kind(from);
    if (!kind) continue;
    if (await rclone.kind(to)) {
      throw new UserError(`${space.name}/${path} exists again. Rename that one first, so nothing is overwritten.`);
    }
    await rclone.move(kind, from, to);
    await refreshDrive(config, space, path, kind === "folder");
    return console.log(`Restored ${space.name}/${path}`);
  }
  throw new UserError(`${space.name}/${path} is not in the trash.`);
}

async function share() {
  const config = await loadConfig();
  const { space, path } = resolvePath(config, arg(1, "space file"));
  if (space.encrypted) throw new UserError(`${space.name} is encrypted, so its files cannot be shared by link.`);
  const days = Number(flags.days ?? 7);
  if (!Number.isInteger(days) || days < 1 || days > 7) throw new UserError("--days must be 1 to 7.");
  const rclone = new Rclone(config);
  const file = remote("files", space, path);
  if (!path || (await rclone.kind(file)) !== "file") {
    throw new UserError("Links work for single files. Zip a folder first.");
  }
  console.log((await rclone.run(["link", "--expire", `${days}d`, file])).trim());
  console.log(`Anyone with this link can download the file for ${days} day${days === 1 ? "" : "s"}.`);
}

async function recoveryKey() {
  if (!process.stdout.isTTY) throw new UserError("Run this in your own terminal, so the key is not logged.");
  const key = await getSecret("recovery-key");
  if (!key) throw new UserError("No encrypted spaces yet.");
  console.log(`${key}\n\nSave this in your password manager. Without it, encrypted spaces cannot be opened on another PC.`);
}

const commands: Record<string, () => Promise<unknown>> = {
  login, mount, unmount, link, unlink, status, push, pull, ls, rm, trash, restore, share,
  "recovery-key": recoveryKey,
  "space add": spaceAdd,
  "space list": spaceList,
  "space remove": spaceRemove,
};

const name = positionals[0] === "space" ? `space ${positionals[1] ?? "list"}` : positionals[0];
try {
  if (!name || flags.help) console.log(HELP);
  else if (!Object.hasOwn(commands, name)) throw new UserError(`Unknown command: ${name}. See: vstorage --help`);
  else await commands[name]!();
} catch (error) {
  console.error(error instanceof UserError ? error.message : error);
  process.exitCode = 1;
}
