# Off-site backup configuration

Backups are always written to `deploy/backups/` on the host. To also copy them off the machine,
put an rclone configuration here as `rclone.conf` (git-ignored) and set `RCLONE_REMOTE` in
`deploy/env/infra.env`, for example `RCLONE_REMOTE=impulse-crypt:backups`.

The backups contain athlete health data in plain form, so the remote should be an rclone
**crypt** remote wrapping the storage provider, so files are encrypted before they leave:

```bash
docker run --rm -it -v "$PWD/deploy/backup-config:/config/rclone" rclone/rclone config
```

Create the storage remote first (any S3-compatible bucket, Backblaze B2, Google Drive, ...), then
a `crypt` remote pointing at it, and keep a copy of the crypt passwords somewhere safe outside this
machine: without them the off-site copies cannot be decrypted.
