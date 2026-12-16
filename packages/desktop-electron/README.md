# Desktop Electron package

Build with Node.js 24 and pnpm 11 from the repository root:

```bash
pnpm install --frozen-lockfile
pnpm --filter @shengxue/desktop package:mac
pnpm --filter @shengxue/desktop package:win
```

The public repository ships `resources/dsh/shengxue-pages/lib/client.js` as a prebuilt artifact. The client-page source is intentionally not included.
