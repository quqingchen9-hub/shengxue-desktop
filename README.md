# Desktop build

Public build repository for the Electron desktop client. Application pages are checked in as prebuilt artifacts under `packages/desktop-electron/resources/dsh/shengxue-pages/lib/`; their source is not part of this repository.

## Local build

Requires Node.js 24 and pnpm 11.

```bash
pnpm install --frozen-lockfile
pnpm --filter @shengxue/desktop package:mac      # macOS, host architecture
pnpm --filter @shengxue/desktop package:win      # Windows x64
```

macOS release builds use Apple Developer ID signing and notarization. Windows release builds can be Authenticode-signed when a certificate is supplied. Never commit signing keys, passwords, or the generated `resources/tools/` binaries.

## GitHub Actions

`.github/workflows/desktop-release.yml` builds:

- macOS `arm64` and `x64` on `macos-15`
- Windows `x64` on `windows-latest`

It publishes the installers, updater manifests, and blockmaps to a GitHub Release. Manual dispatch also accepts an optional version and can publish the same files to the CDN.

### Triggering a release

- **Actions → Desktop Release → Run workflow**: leave `version` blank to use `packages/desktop-electron/package.json` (currently `2026.10.24`), or enter a version such as `2026.10.25`. Tick `publish_cdn` to upload the artifacts and `latest-v2*.yml` manifests to `cdn.985hub.cn/updates` and refresh the CDN cache after the release is created.
- **Push a tag**: `git tag v2026.10.25 && git push origin v2026.10.25`. The tag (without the leading `v`) becomes the version; this path only creates the GitHub Release and does not publish to the CDN.

The macOS job builds `arm64` and `x64` separately and merges both installers into one `latest-v2-mac.yml` `files` list, matching the existing update feed layout.

Configure these repository secrets:

| Secret | Purpose |
|---|---|
| `MAC_CERT_P12_BASE64` | Base64 of the Apple Developer ID Application `.p12` |
| `MAC_CERT_PASSWORD` | `.p12` password |
| `APPLE_ID` | Apple account for notarization |
| `APPLE_APP_SPECIFIC_PASSWORD` | App-specific password for notarization |
| `APPLE_TEAM_ID` | Apple Developer Team ID |
| `WIN_CERT_P12_BASE64` | Optional Windows Authenticode `.p12`, base64 |
| `WIN_CERT_PASSWORD` | Optional Windows `.p12` password |
| `BITIFUL_AK` / `BITIFUL_SK` | Optional CDN access key |
| `BITIFUL_BUCKET` | Optional CDN bucket |
| `BITIFUL_TOKEN` | Optional CDN cache-refresh token |

Without the signing secrets the workflow still builds unsigned artifacts, which are only suitable for local testing. For a release build, set the macOS signing and notarization secrets.

## License

Apache-2.0. See `LICENSE`, `NOTICE`, and `THIRD_PARTY_NOTICES.md`.
