# vstorage

Cloudflare R2 as a Windows drive, organised into spaces.

```
V:\
├── Clients\
├── Projects\
└── Personal\    encrypted before upload
```

## Set up

Needs [rclone](https://rclone.org) and [WinFsp](https://winfsp.dev).

```powershell
winget install Rclone.Rclone
bun install
bun run install:cli
vstorage login
vstorage space add Clients
vstorage space add Personal --encrypt
vstorage recovery-key     # save this in a password manager
vstorage mount
```

`login` asks for the account ID and the value of an R2 API token with **Admin Read & Write**.
That token can reach every bucket in the account. vstorage only touches buckets whose names
start with `vstorage-`.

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
- The local cache holds recently used files unencrypted, including ones from encrypted spaces.
- The folder tree is loaded when the drive connects and then kept in memory, so browsing is
  instant. Changes made from another PC or the Cloudflare dashboard show up after
  `vstorage unmount` and `vstorage mount`.
- The drive shows upload dates, not original file dates.
- Run `vstorage mount` from a normal terminal. Explorer cannot see drives connected by an
  elevated one.

## Tests

`bun test` runs the real CLI and rclone against a local S3 server. Windows only.
