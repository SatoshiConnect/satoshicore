# Custody vault backup and restore

This procedure protects the encrypted custody records and verifies that the
operator can restore them. Wallet records remain encrypted with
`NSAT_CUSTODY_MASTER_KEY`; each archive is encrypted again with the separate
`NSAT_CUSTODY_BACKUP_KEY`. Losing either key makes recovery impossible. Do not
store the two keys together with the archive.

## Before enabling custody

1. Provision two independent random 32-byte keys in the approved secret
   manager. Never put them in source control, a website build, a shell history,
   or a command-line argument. The backup CLI reads them from the environment.
2. Restrict the custody data directory to the service account (`0700` for the
   directory and `0600` for records). Keep it on durable storage.
3. Run the Gateway unit suite, including `tests/custody-backup.test.js`. Its
   isolated drill creates synthetic wallets, encrypts an archive, restores to
   a different directory, and verifies the recovered wallet address and key.
4. Confirm the backup key can be retrieved independently of the production
   host and master key. Without both independent recovery keys, do not accept
   real user wallets.
5. Configure a dedicated `satoshicore-drive` rclone remote for the operator's
   personal Google account. This is the operator's off-site backup account,
   separate from each user's Google sign-in. Use rclone's `drive.file` OAuth
   scope so this remote can access only files it creates. Create the destination
   with `rclone mkdir satoshicore-drive:wallet-custody`.
6. Use a dedicated Google OAuth client for rclone. The current rclone Drive
   guide says its shared client ID is scheduled to stop working during 2026.
   Encrypt the rclone config with `rclone config password`; keep its password
   in a separate Keychain item and pass it to the process as
   `RCLONE_CONFIG_PASS`. The encrypted config and OAuth token must not be
   committed or placed in a web root.

The uploader requires a configured rclone binary, encrypted config, and
authorized personal Drive remote. It does not configure or sign in to Google
on its own. On macOS, install rclone with the approved package manager and
complete `rclone config` interactively as the personal Drive owner. Use a
custom OAuth client ID and the `drive.file` scope.

## Create an encrypted backup

Load both keys from the approved secret manager into the current process
environment, then run this from `services/api-gateway`:

```sh
umask 077
node custody-backup-cli.js backup /secure-off-host-staging/wallet-custody-$(date +%Y%m%dT%H%M%SZ).backup
```

The archive path must be outside `NSAT_CUSTODY_DATA_DIR` and must not already
exist. The tool validates the source directory and records, writes an
AES-256-GCM encrypted archive with mode `0600`, and refuses to overwrite an
existing archive. Copy the completed archive to access-restricted off-host
storage. Keep the archive and keys out of web roots, application logs, and
routine analytics. Verify the copied file's size and checksum without printing
or decrypting its contents.

For the configured Google Drive destination, set `NSAT_CUSTODY_DRIVE_PATH` to
`satoshicore-drive:wallet-custody` and run:

```sh
node custody-drive-backup.js
```

The uploader creates a fresh uniquely named encrypted archive in a mode-`0700`
temporary directory, sends only that archive to Drive, downloads it to a
separate temporary file, and compares SHA-256 hashes before reporting success.
The Google Drive child process receives only the rclone config path/password
and the minimum host environment; it never receives either custody key or the
gateway's other secrets. Temporary files are removed on success and failure.
Run this command from the gateway's restricted launchd environment, with the
custody keys and rclone config password loaded from separate Keychain items.
Configure a daily launchd schedule only after the interactive Drive setup and
restore drill both pass. The repository does not install that schedule or
configure the personal Drive OAuth remote automatically.

## Restore drill

Never restore over the live custody directory.

1. Retrieve the archive and both keys using the approved recovery procedure.
2. Create a new empty staging parent with restricted permissions.
3. Load the master and backup keys from their separate secret-manager entries
   into the current process environment.
   If the archive is in Drive, first download it to a new mode-`0600` local
   path, for example:

   ```sh
   rclone copyto satoshicore-drive:wallet-custody/<backup-file>.backup /secure-staging/wallet-custody.backup --immutable
   ```

4. Restore to a new, nonexistent directory:

   ```sh
   node custody-backup-cli.js restore /secure-staging/wallet-custody.backup /secure-staging/restore-drill/vault
   ```

5. Confirm the reported record count matches the backup, the restored
   directory is `0700`, and restored records are `0600`. Run the Gateway
   against the restored directory in an isolated process and confirm a known
   synthetic account returns the same address. Never use a real user's token
   or initiate a Mainnet transaction during the drill.
6. Record the restore duration, key retrieval steps, checks performed, and any
   failure. Keep the live vault unchanged. Securely remove the temporary
   restored copy after the drill.

The CLI verifies archive authentication and a master-keyed manifest before
writing. Restore creates a new directory and never merges or overwrites an
existing directory. This process does not provide online key rotation or
remote account deletion; those remain separate operational controls.

Drive setup reference: [rclone Google Drive configuration and OAuth scopes](https://rclone.org/drive/).
