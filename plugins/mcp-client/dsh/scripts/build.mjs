// Bundles the DSH adapter, the host-independent core and the MCP SDK 2.5.0 into dist/index.js.
// The SDK is bundled because the DSH profile does not provide it (DSH ships its own 2.2.0 inside
// dsh-mcp-client). DSH's own packages stay external and resolve from the host.
import { build } from 'esbuild';

await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['@deepseek-ai/*', 'cordis'],
  // Bundled CommonJS dependencies (cross-spawn) call require(); give the ESM bundle one.
  banner: { js: "import { createRequire as __mcpCreateRequire } from 'node:module'; const require = __mcpCreateRequire(import.meta.url);" },
  logLevel: 'info',
});
