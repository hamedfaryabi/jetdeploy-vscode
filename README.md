# JetDeploy — Local Deployment for VS Code

A lightweight, auditable, local-only VS Code extension replicating **JetBrains `Tools → Deployment`** workflows without relying on untrusted third-party Marketplace extensions.

## Features

- **Workspace Configuration (`.vscode/deploy.json`)** with built-in JSON Schema autocomplete and strict validation (plaintext passwords and passphrases are forbidden).
- **Secure Credential Storage** exclusively via VS Code's `SecretStorage` API (`Deploy: Set/Clear Credentials`).
- **Multiple Server Profiles** (`staging`, `production`, etc.) with Status Bar switching and production safety confirmations (`confirmOnProduction`).
- **Atomic Uploads** (`atomicUpload: true`) using temp file + atomic rename to prevent partial writes.
- **Upload on Save** with `minimatch` glob exclusions (`.vscode/deploy.json` is always excluded) and per-path transfer queuing with rapid-save coalescing.
- **Compare with Deployed Version** (`vscode.diff`) using an in-memory read-only `jetdeploy-remote://` document provider (never pollutes the local workspace).
- **Sync Local to Remote** with a Dry Run diff preview before uploading or deleting files.
- **Remote Explorer Sidebar** for lazy browsing, read-only preview, downloading, comparing, and deleting remote files.
- **Timestamped Logging** in the `Deployment` Output Channel and cancellable progress notifications.

## Quick Start

1. Build and package locally:
   ```bash
   npm install
   npm run package
   code --install-extension jetdeploy-0.1.0.vsix
   ```
2. Run **Deploy: Open .vscode/deploy.json** from the Command Palette to generate a starter configuration.
3. If using `password` or an encrypted `privateKey`, run **Deploy: Set/Clear Credentials** to store secrets safely in VS Code `SecretStorage`.

## Configuration Example (`.vscode/deploy.json`)

```json
{
  "defaultServer": "staging",
  "servers": [
    {
      "name": "staging",
      "protocol": "sftp",
      "host": "staging.example.com",
      "port": 22,
      "username": "deploy",
      "authType": "agent",
      "environment": "staging",
      "mappings": [
        {
          "localPath": ".",
          "remotePath": "/var/www/app"
        }
      ],
      "exclude": [
        ".git/**",
        "node_modules/**",
        ".vscode/deploy.json",
        "**/.env*"
      ],
      "uploadOnSave": false,
      "confirmOnProduction": true,
      "atomicUpload": true
    }
  ]
}
```

## Security Guarantees

- Passwords and SSH key passphrases are **never** read from or written to `.vscode/deploy.json`.
- `.vscode/deploy.json` is **always** excluded from uploads and syncs, even if removed from `exclude`.
- Minimal, audited runtime dependencies: `ssh2-sftp-client` and `minimatch`.
