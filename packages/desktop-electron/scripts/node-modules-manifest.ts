import { createHash } from "node:crypto"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

export type NodeModulesInventory = {
  revision: string
  files: string[]
}

function installerPath(relativePath: string): string {
  return relativePath.split(path.sep).join("\\")
}

function compareOrdinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function listFiles(root: string, dir = root, files: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      listFiles(root, fullPath, files)
    } else {
      files.push(installerPath(path.relative(root, fullPath)))
    }
  }
  return files
}

/**
 * Inventory the post-copy production node_modules tree before it is split into
 * the inner 7z plus loose signable binaries. The revision therefore covers both
 * halves; the installer may reuse an extracted tree only when all of it matches.
 */
export function createNodeModulesInventory(nodeModulesDir: string): NodeModulesInventory {
  const files = listFiles(nodeModulesDir).sort(compareOrdinal)
  const revisionHash = createHash("sha256")
  for (const relativePath of files) {
    const fullPath = path.join(nodeModulesDir, ...relativePath.split("\\"))
    const content = readFileSync(fullPath)
    revisionHash.update(relativePath, "utf8")
    revisionHash.update("\0")
    revisionHash.update(createHash("sha256").update(content).digest("hex"))
    revisionHash.update("\0")
    revisionHash.update(String(content.byteLength))
    revisionHash.update("\n")
  }
  return { revision: revisionHash.digest("hex"), files }
}

export function writeNodeModulesInventory(appDir: string, inventory: NodeModulesInventory): void {
  writeFileSync(path.join(appDir, "shengxue-deps-revision"), inventory.revision, "utf8")
  writeFileSync(path.join(appDir, "shengxue-deps-manifest"), inventory.files.join("\r\n"), "utf8")
}
