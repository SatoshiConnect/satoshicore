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

## Restore drill

Never restore over the live custody directory.

1. Retrieve the archive and both keys using the approved recovery procedure.
2. Create a new empty staging parent with restricted permissions.
3. Load the master and backup keys from their separate secret-manager entries
   into the current process environment.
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
