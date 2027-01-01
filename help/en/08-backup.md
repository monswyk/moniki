# Backup and restore

## Downloading a backup

Open Settings and open Backup. The page lists every area you may back up — you need admin rights on at least one of them. Choose an area and download its archive. The archive contains the structure, pages, versions and attachments of that area — and, where the area holds vaults, their folders, files, versions, attachments and roles. A vault is also listed on its own: with admin rights on a single vault you can download just that vault, even while the vault feature is switched off for your tenant.

## Vaults in the archive

Markdown files are stored readable inside the archive: every file lies as a `.md` file at its real folder path, with a `.json` file beside it holding version and protection details. An archive made before vaults existed still restores — and it never deletes vaults that are already there.

## Restoring a backup

Upload an archive, check the preview of what will be replaced, and confirm with the shown word. Before anything is replaced, the current state is saved as a restore-backup automatically.

## Caring for archives

A backup archive contains account data including password hashes. Treat the file like a password: store it safely and delete copies that are no longer needed.
