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

It publishes the installers, updater manifests, and blockmaps to a GitHub Release, then uploads them to the update CDN (`cdn.985hub.cn/updates`) and refreshes the CDN cache. Once the CDN manifests are updated, installed clients pick up the new version automatically through the `latest-v2` update channel.

### Triggering a release

- **Push a tag (recommended, fully automatic)**: `git tag v2026.10.25 && git push origin v2026.10.25`. The tag (without the leading `v`) becomes the version; the workflow builds, creates the GitHub Release, and publishes to the CDN.
- **Actions → Desktop Release → Run workflow**: leave `version` blank to use `packages/desktop-electron/package.json` (currently `2026.10.24`), or enter a version such as `2026.10.25`. `publish_cdn` defaults to true; untick it to stop after the GitHub Release without touching the live update feed.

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
