# kiokuflow - Drive Sync for Obsidian

[日本語](README_ja.md)

Sync vault files with your kiokuflow workspace on Google Drive. Preview changes before pushing or pulling, and choose which version to keep when a file changes in both places.

Sync requires a Google account connected to kiokuflow. The external sync token is free on every kiokuflow plan. The plugin transfers files and sync metadata directly between your vault and Google Drive. It contacts your kiokuflow server to renew Google access. [kiokuflow](https://kiokuflow.net)

## What is kiokuflow?

[kiokuflow](https://kiokuflow.net) is a web application that turns Google Gemini into a personal AI assistant integrated with your Google Drive.

![kiokuflow Interface](docs/images/gemihub_connection/push_pull.png)

### kiokuflow-exclusive features

These features are only available through kiokuflow's web interface:

- **Semantic search** - Configure a search index in the kiokuflow web app for the files you want to search
- **OAuth2-enabled MCP** - Use MCP servers that require OAuth2 authentication (e.g., Google Calendar, Gmail, Google Docs)
- **Markdown to PDF/HTML conversion** - Convert Markdown notes to formatted PDF or HTML documents
- **Public publishing** - Publish documents with a shareable public URL

### Features added to Obsidian through this plugin

- **Bidirectional sync with diff preview** - Push and pull files with a detailed file list and unified diff view before committing changes
- **Conflict resolution with diff** - Color-coded unified diff to help decide which version to keep
- **Drive edit history** - Track changes from both Obsidian and kiokuflow, with per-file history entries showing origin (local/remote)
- **Conflict backup management** - Browse, preview, and restore conflict backups stored in the local vault

## Sync Overview

- **Bidirectional sync** - Push local changes to Drive, pull remote changes to Obsidian
- **kiokuflow compatible** - Uses the same `_sync-meta.json` format and encrypted auth from kiokuflow
- **Conflict resolution** - Detects and resolves conflicts when both sides edit the same file
- **Selective sync** - Exclude files/folders with pattern matching
- **Binary support** - Syncs images, PDFs, and other binary files

## Prerequisites

You need a [kiokuflow](https://kiokuflow.net) account with Google Drive sync configured. The plugin uses kiokuflow's encrypted authentication token to connect to your Google Drive.

1. Sign in to kiokuflow, switch to **My Drive**, and enable encryption so the plugin can retrieve your encrypted credentials.
2. Open **Settings → Sync → External Sync**.
3. Select **Generate Sync Token** and copy the token.

![Migration Tool Token](docs/images/gemihub_connection/migration_tool.png)

## Setup

1. Open Obsidian **Settings** → **kiokuflow - Drive Sync** → scroll to **Google Drive sync**
2. Toggle **Enable drive sync** on

![Enable Drive Sync](docs/images/gemihub_connection/setting_drive_sync.png)

3. Paste the **Migration Tool token** from kiokuflow
4. Click **Setup** to fetch the encrypted auth from Google Drive

![Migration Tool Token Setup](docs/images/gemihub_connection/setting_migration_tool_token.png)

5. Enter your **password** to unlock sync for the current session

![Drive Sync Unlock](docs/images/gemihub_connection/start_with_sync.png)

> Requires Obsidian 1.11.4 or later. To unlock automatically after restarting, select or create a secret containing your kiokuflow password under **Password in Secret Storage** in the plugin settings. Only the secret name is saved in plugin settings. Configure the secret on each device; clear the selection to return to manual entry. If the secret is missing or unlock fails, the password prompt appears. Resetting auth clears the selection but leaves the secret in Obsidian's Secret Storage.

## How Sync Works

### File Storage on Drive

All vault files are stored **flat** in the root folder on Drive. The file name on Drive includes the full vault path:

| Vault path | Drive file name |
|---|---|
| `notes.md` | `notes.md` |
| `daily/2024-01-15.md` | `daily/2024-01-15.md` |
| `attachments/image.png` | `attachments/image.png` |

This means there are no subfolders on Drive (except for system folders like `trash/`, `sync_conflicts/`, `__TEMP__/`). kiokuflow uses the same flat structure.

### Sync Metadata

Two metadata files track sync state:

- **`_sync-meta.json`** (on Drive) - Shared with kiokuflow. Contains file IDs, checksums, and timestamps for all synced files.
- **`KiokuFlow/drive-sync-meta.json`** (local) - Maps vault paths to Drive file IDs and stores last-synced checksums.

### Push

Uploads local changes to Google Drive.

1. Computes MD5 checksums for all vault files
2. Compares with local sync metadata to find changed files
3. If remote has pending changes, push is rejected (pull first)
4. Uploads new/modified files to Drive
5. Moves locally deleted files to `trash/` on Drive (soft delete)
6. Updates `_sync-meta.json` on Drive

![Push to Drive](docs/images/gemihub_connection/push.png)

### Pull

Downloads remote changes to the vault.

1. Fetches remote `_sync-meta.json`
2. Computes local checksums to detect local changes
3. If conflicts exist, shows the conflict resolution modal
4. Deletes locally-only files (moved to Obsidian trash)
5. Downloads new/modified remote files to vault
6. Updates local sync metadata

![Pull to Local](docs/images/gemihub_connection/pull_to_local.png)

### Full Pull

Replaces all local files with remote versions. Use this to reset your vault to match Drive.

Files with the same path and MD5 checksum are kept without downloading or rewriting them. Sync tracking is rebuilt with the current Drive file IDs even when the contents are unchanged, so this also handles IDs changed by migration. Files without a remote checksum are downloaded normally. The completion notice shows downloaded and unchanged counts.

> **Warning:** This deletes local files not present on Drive (moved to Obsidian trash).

### Conflict Resolution

When the same file is modified both locally and remotely:

- A modal shows all conflicting files
- For each file, choose **Keep local** or **Keep remote**
- **Keep local** saves the Drive copy in the vault before uploading. For text at the same path, the plugin saves Push history in the background. It removes the unchanged backup only after a successful, reversible history write. Binary backups remain, as do backups when history is disabled or fails.
- **Keep remote** keeps the discarded local copy in the vault without uploading it.
- **Edit-delete conflicts** (locally edited, remotely deleted) offer **Restore (push to drive)** or **Accept delete**
- Bulk actions: **Keep all local** / **Keep all remote**

![Conflict Resolution](docs/images/gemihub_connection/conflict.png)

Click **Diff** to see a color-coded unified diff between local and remote versions:

![Conflict Diff View](docs/images/gemihub_connection/conflict_diff.png)

## Data Management

### Trash

Files deleted during sync are moved to the `trash/` folder on Drive instead of being permanently deleted. From the settings, you can:

- **Restore** - Move files back from trash to the root folder
- **Delete permanently** - Permanently remove files from Drive

### Conflict Backups

Backups are stored in `KiokuFlow/conflict-backups/` in the vault and excluded from sync.

- **Restore** - Restore a backup to the local vault as a timestamped file, keeping the current file untouched
- **Delete** - Permanently remove backups

![Conflict Backups](docs/images/gemihub_connection/conflict_backup.png)

### Temporary Files

Files temporarily saved by kiokuflow are stored in `__TEMP__/` on Drive. You can:

- **Apply** - Apply temporary file content to the corresponding Drive file
- **Delete** - Remove temporary files

All three management modals support file preview and batch operations.

The temporary-file list loads names and dates only. Preview loads one selected payload and releases it when another preview is opened or the dialog closes. Applying selected files reads and applies one payload at a time; deleting files does not download their contents. Binary previews show a file notice instead of rendering encoded attachment data.

Files larger than 20 MiB sync in 4 MiB chunks. Pull stages downloads in the KiokuFlow folder until Drive checksums match, so leave enough free space for a temporary copy. Automatic Drive sync skips indexing these files for RAG.

On mobile, Pull and its preview skip reading a binary file larger than 20 MiB when its local path, size and modification time still match the sync record and Drive reports the same path and checksum. Push, Full Pull and remote changes still trigger content checks. If the WebView cannot open a local stream, the plugin retries with a range request and can read files up to 32 MiB through Obsidian's binary API. Larger files require streaming for content checks.

Background change counts can also reuse session-only hashes for files watched by Obsidian. File changes invalidate those hashes. The cache never holds file contents. Explicit sync checks text files even when their size and modification time are unchanged.

## Settings

| Setting | Description | Default |
|---|---|---|
| **Enable drive sync** | Toggle the sync feature | Off |
| **Migration Tool token** | Paste from kiokuflow under Settings → Sync → External Sync | - |
| **Auto sync check** | Periodically check for remote changes and update counts | Off |
| **Sync check interval** | How often to check (minutes) | 5 |
| **Exclude patterns** | Paths to exclude (one per line, supports `*` wildcards) | `node_modules/` |

## Commands

Four commands are available from the command palette:

| Command | Description |
|---|---|
| **Drive sync: push to drive** | Push local changes to Drive |
| **Drive sync: pull to local** | Pull remote changes to vault |
| **Drive sync: full push to drive** | Push all local files to Drive |
| **Drive sync: full pull to local** | Replace all local files with remote versions |

## Excluded Files

The following are always excluded from sync:

- `_sync-meta.json`, `settings.json`
- `history/`, `trash/`, `sync_conflicts/`, `__TEMP__/`, `plugins/`, `.trash/`, `node_modules/`
- Obsidian config directory (`.obsidian/` or custom)
- Plugin workspace folders (`KiokuFlow/` and legacy `GemiHub/`)
- User-defined exclude patterns from settings

### Exclude Pattern Syntax

- `folder/` - Exclude a folder and its contents
- `*.tmp` - Glob pattern (matches any `.tmp` file)
- `*.log` - Glob pattern (matches any `.log` file)
- `drafts/` - Exclude the `drafts` folder

## AI merge for Markdown and Timeline (optional)

When you edit the same note locally and on Google Drive, you can preview a version that keeps both changes.

1. Select **Suggest merge** for the note in the conflict dialog.
2. Compare the draft with each original and edit it directly if needed.
3. Select **Apply merge** to update both the vault and Drive.

![Merge preview showing the meeting time added locally and the request to prepare slides added on Drive](docs/images/merge-en.png)

*This Obsidian plugin example uses sample data and a simulated AI response. The draft keeps both “10 AM” from the local note and “Please prepare the slides” from Drive.*

**An LLM plugin is optional.** Sync and manual conflict resolution work without one. When a Drive revision matches the last synced checksum, the plugin can combine changes to separate lines or Timeline posts locally. For overlapping edits, enable a Dashboard Hub v1 text rewrite provider such as [LLM Hub](https://github.com/takeshy/obsidian-llm-hub) or [Gemini Helper](https://github.com/takeshy/obsidian-gemini-helper). Dashboard Hub itself is optional. If several providers are active, choose one in Drive sync settings. Only overlapping passages go to the provider’s default text model. AI usage charges may apply.

**AI merge for Markdown** defaults to **Review first**. **Automatic** starts when the dialog opens and applies an AI draft only if combining independent insertions reproduces it exactly. **Off** hides the suggestion button. Choose a version manually for encrypted files, missing base revisions, or overlapping edits when AI is unavailable.

**To undo a merge**, press Ctrl+Z (Cmd+Z on Mac) in the editor tab opened by the plugin before closing it. This undoes the merge as a single edit. Push to update Drive. The plugin creates no separate merge backup files.

## Troubleshooting

### "Remote has pending changes. Please pull first."

The remote Drive has changes that haven't been pulled yet. Run **Pull to local** before pushing.

### "Drive sync: no remote data found. Push first."

No `_sync-meta.json` exists on Drive. Run **Push to drive** to initialize sync.

### Password unlock fails

- Verify you are using the same password as in kiokuflow
- If you have changed your password in kiokuflow, use **Reset auth** in settings and re-setup with a new Migration Tool token

### Conflict modal keeps appearing

Both sides have changes. Resolve all conflicts by choosing local or remote for each file. After resolving all conflicts, pull continues automatically.

## Related Repositories

- [kiokuflow](https://kiokuflow.net) — the web app this plugin syncs with
- [kiokuflow-sync-core](https://github.com/takeshy/kiokuflow-sync-core) — shared sync library used by this plugin, kiokuflow and the kiokuflow Desktop plugin: `_sync-meta.json` protocol and storage, Google Drive REST client, sync exclusion and file type rules, conflict backup names, and encryption / external sync credentials. The sync behavior described above comes from this library, so all clients handle the same Drive folder identically.

## License

MIT
