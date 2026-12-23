// Runs the real CLI and the real rclone against a local S3 server, with a
// small stand-in for the Cloudflare API.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { typeCharacter } from "../src/prompt";
import { rclonePath } from "../src/rclone";
import { bucketFor, parseLabel, parseLetter } from "../src/state";

const ACCOUNT = "a".repeat(32);
const TOKEN = "test-token";
const root = mkdtempSync(join(tmpdir(), "vstorage-test-"));
const home = join(root, "home");
const data = join(root, "s3");
const local = join(root, "local");
const service = `vstorage:${home}`;
const requests: { method: string; path: string; body: any }[] = [];
let s3: Bun.Subprocess;
let api: Bun.Server<undefined>;
let env: Record<string, string>;

async function cli(...args: string[]) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args], {
    env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, out, err };
}

async function ok(...args: string[]) {
  const result = await cli(...args);
  if (result.code !== 0) throw new Error(`${args.join(" ")}\n${result.err}\n${result.out}`);
  return result.out;
}

beforeAll(async () => {
  for (const folder of [home, data, local]) mkdirSync(folder, { recursive: true });
  const secret = new Bun.CryptoHasher("sha256").update(TOKEN).digest("hex");
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port;
  await probe.stop(true);
  s3 = Bun.spawn(
    [rclonePath(), "serve", "s3", "--dir-cache-time", "0s", "--addr", `127.0.0.1:${port}`, "--auth-key", `key-id,${secret}`, data],
    { stdio: ["ignore", "ignore", "ignore"], env: { ...process.env, RCLONE_CONFIG: "NUL" } },
  );
  api = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = await request.json().catch(() => undefined);
      requests.push({ method: request.method, path, body });
      if (request.method === "POST" && path.endsWith("/r2/buckets")) mkdirSync(join(data, body.name));
      if (request.method === "DELETE") rmSync(join(data, path.split("/").pop()!), { recursive: true });
      return Response.json({ success: true, result: {} });
    },
  });
  env = {
    ...(process.env as Record<string, string>),
    VSTORAGE_HOME: home,
    VSTORAGE_API: `http://127.0.0.1:${api.port}`,
    VSTORAGE_S3: `http://127.0.0.1:${port}`,
  };
  await Bun.secrets.set({ service, name: "api-token", value: TOKEN });
  writeFileSync(join(home, "config.json"), JSON.stringify({
    accountId: ACCOUNT, accessKeyId: "key-id", cacheDir: join(root, "cache"), letter: "V", spaces: [],
  }));
  mkdirSync(join(local, "Acme", "Empty"), { recursive: true });
  writeFileSync(join(local, "Acme", "Brief v1.txt"), "hello acme");
  writeFileSync(join(local, "secret.txt"), "my private note");
  await ok("space", "add", "Clients");
  await ok("space", "add", "Personal", "--encrypt");
}, 60_000);

afterAll(async () => {
  s3?.kill();
  await s3?.exited;
  api?.stop(true);
  for (const name of ["api-token", "recovery-key", "control-password"]) {
    await Bun.secrets.delete({ service, name });
  }
  rmSync(root, { recursive: true, force: true });
});

test("a new space gets a private bucket and a 30 day trash", () => {
  const created = requests.find((r) => r.method === "POST");
  expect(created?.body).toEqual({ name: "vstorage-clients", storageClass: "Standard" });
  const rules = requests.find((r) => r.path.endsWith("vstorage-clients/lifecycle"))?.body.rules;
  expect(rules[0].conditions.prefix).toBe("trash/");
  expect(rules[0].deleteObjectsTransition.condition.maxAge).toBe(30 * 86_400);
});

test("push, trash, restore and pull keep the content", async () => {
  await ok("push", join(local, "Acme"), "Clients");
  expect(await ok("ls", "clients/Acme")).toContain("Brief v1.txt");

  await ok("rm", "Clients/Acme");
  expect((await cli("ls", "Clients/Acme")).out).not.toContain("Brief");
  expect(await ok("trash")).toContain("Clients/Acme/Brief v1.txt");

  await ok("restore", "Clients/Acme");
  expect(await ok("trash")).toContain("empty");
  await ok("pull", "Clients/Acme", join(root, "out"));
  expect(readFileSync(join(root, "out", "Acme", "Brief v1.txt"), "utf8")).toBe("hello acme");
}, 60_000);

test("restore never overwrites a newer file", async () => {
  await ok("push", join(local, "Acme", "Brief v1.txt"), "Clients/Notes");
  await ok("rm", "Clients/Notes/Brief v1.txt");
  await ok("push", join(local, "Acme", "Brief v1.txt"), "Clients/Notes");
  const result = await cli("restore", "Clients/Notes/Brief v1.txt");
  expect(result.code).toBe(1);
  expect(result.err).toContain("exists again");
}, 60_000);

test("encrypted spaces hide names and content, and survive the trash", async () => {
  await ok("push", join(local, "secret.txt"), "Personal/Notes");
  await ok("rm", "Personal/Notes/secret.txt");
  await ok("restore", "Personal/Notes/secret.txt");
  const stored = readdirSync(join(data, "vstorage-personal"), { recursive: true, withFileTypes: true });
  const files = stored.filter((f) => f.isFile() && f.name !== "vstorage.json");
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    expect(file.name).not.toContain("secret");
    expect(readFileSync(join(file.parentPath, file.name)).includes("private")).toBe(false);
  }
  await ok("pull", "Personal/Notes/secret.txt", join(root, "out"));
  expect(readFileSync(join(root, "out", "secret.txt"), "utf8")).toBe("my private note");
  expect((await cli("share", "Personal/Notes/secret.txt")).err).toContain("encrypted");
}, 60_000);

test("share links open without any credentials", async () => {
  await ok("push", join(local, "Acme", "Brief v1.txt"), "Clients/Share");
  const link = (await ok("share", "Clients/Share/Brief v1.txt", "--days", "2")).split(/\r?\n/)[0]!;
  expect(link).toContain("X-Amz-Expires=172800");
  expect(await (await fetch(link)).text()).toBe("hello acme");
}, 60_000);

test("a space with files in it cannot be removed", async () => {
  await ok("push", join(local, "Acme", "Brief v1.txt"), "Clients/Keep");
  expect((await cli("space", "remove", "Clients")).err).toContain("still has files");
  await ok("space", "add", "Game Archive", "--archive");
  expect(requests.findLast((r) => r.method === "POST")?.body.storageClass).toBe("InfrequentAccess");
  await ok("space", "remove", "game archive");
  expect(await ok("space", "list")).not.toContain("Game Archive");
}, 60_000);

test("names and letters are checked", () => {
  expect(bucketFor("Game Archive")).toBe("vstorage-game-archive");
  expect(() => bucketFor("../dokploy")).toThrow();
  expect(parseLetter("x:")).toBe("X");
  expect(() => parseLetter("C:")).toThrow();
  expect(parseLabel("My Storage")).toBe("My Storage");
  expect(() => parseLabel("a\\b")).toThrow();
});

test("mistyped options and pasted secrets are handled", async () => {
  const result = await cli("share", "Clients/a.pdf", "--day", "3");
  expect(result.code).toBe(1);
  expect(result.err).toContain("vstorage --help");
  expect(result.err).not.toContain("    at ");
  const typed = (keys: string) => [...keys].reduce(typeCharacter, "");
  expect(typed("\x1b[200~token\x1b[201~")).toBe("token");
  expect(typed("\x1b[200~token\x1b[201~\x7fs")).toBe("tokes");
});

test("the key reminder still shows after a failed first try", async () => {
  await Bun.secrets.set({ service, name: "recovery-key", value: "left-from-a-failed-try" });
  const config = join(home, "config.json");
  const before = readFileSync(config, "utf8");
  writeFileSync(config, JSON.stringify({ ...JSON.parse(before), spaces: [] }));
  expect(await ok("space", "add", "Private", "--encrypt")).toContain("vstorage recovery-key");
  expect(await ok("space", "add", "Private Two", "--encrypt")).not.toContain("vstorage recovery-key");
  writeFileSync(config, before);
}, 60_000);
