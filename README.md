# vstorage

Cloudflare R2 as a Windows drive, organised into spaces.

```
V:\
├── Clients\
├── Projects\
└── Personal\    encrypted before upload
```

Browse your own cloud storage in Explorer, split into spaces, with a 30 day trash, optional
encryption and share links. You pay Cloudflare directly for what you store.

## Install

Windows 10 or 11, 64 bit. Install [rclone](https://rclone.org) 1.68 or newer and [WinFsp](https://winfsp.dev) first:

```powershell
winget install Rclone.Rclone
winget install WinFsp.WinFsp
```

Then download `vstorage.exe` from the [latest release](https://github.com/VexoaXYZ/vstorage/releases/latest)
and put it in a permanent folder that is on your PATH. The exe is not signed, so Windows may warn
you the first time. Each release lists its SHA-256, or you can build it yourself with
[Bun](https://bun.sh):

```powershell
bun install
bun run install:cli
```

## Set up

1. In the Cloudflare dashboard, turn on R2.
2. Under **R2 > Manage API tokens**, create a token with **Admin Read & Write**. Copy the token value.
3. Run:

```powershell
vstorage login
vstorage space add Clients
vstorage space add Personal --encrypt
vstorage recovery-key     # save this in a password manager
vstorage mount
```

The token can reach every bucket in your account. vstorage only touches buckets whose names start
with `vstorage-`.

Run `vstorage --help` for every command.

## How it works

- Each space is one private bucket. Files sit under `files/`, deleted ones under `trash/`,
  which R2 empties after 30 days.
- `vstorage.json` in each bucket describes the space, so `vstorage login` on a new PC finds
  every space again. Encrypted ones also need the recovery key.
- Secrets live in Windows Credential Manager. rclone gets its config through environment
  variables, so no key is written to a config file.

## Good to know

- Deleting in Explorer is permanent. Only `vstorage rm` uses the trash.
- Files copied to the drive land in the local cache first. Check `vstorage status` before
  deleting your own copy.
- `vstorage status` names every file that failed to upload and is being retried, and where the
  reason is logged.
- Do not replace a file of 5 GB or more on the drive: a bug in rclone
  ([#10654](https://github.com/rclone/rclone/issues/10654)) puts the new version in the wrong
  folder. Use `vstorage push` for those. New files are not affected.
- The local cache holds recently used files unencrypted, including ones from encrypted spaces.
- The folder tree is loaded when the drive connects and then kept in memory, so browsing is
  instant. Changes made from another PC or the Cloudflare dashboard show up after
  `vstorage unmount` and `vstorage mount`.
- The drive shows upload dates, not original file dates.
- Run `vstorage mount` from a normal terminal. Explorer cannot see drives connected by an
  elevated one.

## Tests

`bun test` runs the real CLI and rclone against a local S3 server. Windows only.

## Licence

[MIT](LICENSE). Not affiliated with Cloudflare, rclone or WinFsp.
