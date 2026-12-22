// Installs the exe into Bun's global bin folder, which is already on PATH.
// Pass a prebuilt exe to skip building it here.
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { $ } from "bun";

const target = join((await $`bun pm bin -g`.text()).trim(), "vstorage.exe");
const prebuilt = Bun.argv[2];
if (prebuilt) copyFileSync(prebuilt, target);
// Without these flags, a .env in the current folder could redirect the API token.
else await $`bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig src/cli.ts --outfile ${target}`;
console.log(`Installed ${target}`);
