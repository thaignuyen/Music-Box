/**
 * Copy frontend/ and assets/ into public/ for Cloudflare Workers Static Assets
 * while keeping the original Python/Desktop directory layout completely unchanged.
 */
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const outDir = resolve(root, "public");
const frontendDir = resolve(root, "frontend");
const assetsDir = resolve(root, "assets");

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

if (existsSync(frontendDir)) {
  cpSync(frontendDir, outDir, { recursive: true });
}

if (existsSync(assetsDir)) {
  const outAssetsDir = resolve(outDir, "assets");
  mkdirSync(outAssetsDir, { recursive: true });
  cpSync(assetsDir, outAssetsDir, { recursive: true });

  const icoPath = resolve(assetsDir, "app_icon.ico");
  if (existsSync(icoPath)) {
    cpSync(icoPath, resolve(outDir, "favicon.ico"));
  }
}

console.log("[prepare-assets] Built static assets in ./public");
