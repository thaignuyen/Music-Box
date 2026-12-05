/**
 * Build a minimal, tree-shaken ESM vendor bundle of `ogl` into
 * frontend/js/vendor/ogl.js so vanilla ES Modules work identically in
 * Python FastAPI, Desktop WebView2 (offline), and Cloudflare Workers.
 */
import { build } from "vite";

const ENTRY_ID = "virtual:ogl-subset";
const VIRTUAL_ID = "\0ogl-subset";

await build({
  configFile: false,
  publicDir: false,
  logLevel: "info",
  plugins: [
    {
      name: "ogl-subset",
      resolveId(id) {
        if (id === ENTRY_ID || id.endsWith("ogl-subset")) return VIRTUAL_ID;
        return null;
      },
      load(id) {
        if (id === VIRTUAL_ID) {
          return 'export { Renderer, Program, Mesh, Triangle, Geometry, RenderTarget, Texture } from "ogl";';
        }
        return null;
      },
    },
  ],
  build: {
    lib: {
      entry: ENTRY_ID,
      formats: ["es"],
      fileName: () => "ogl.js",
    },
    outDir: "frontend/js/vendor",
    emptyOutDir: true,
    minify: "oxc",
  },
});
