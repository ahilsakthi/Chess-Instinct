import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import generated from './app/src/generated/content.json';
import practice from './content/learn/practice.json';
import { summarizeSeed, type SeedBundle } from './app/src/data/seedContent';
export default defineConfig({
  root: 'app',
  define: {
    __SEED_SUMMARY__: JSON.stringify(summarizeSeed(generated as unknown as SeedBundle)),
    __COMPACT_IDS__: JSON.stringify(practice.puzzles.map(p => p.id.replace(/^lichess-/, ''))),
  },
  plugins: [react(), {
    name: 'preload-first-screen',
    apply: 'build',
    outputOptions(options) {
      // A separate WebView request for every small shared module delays database
      // callbacks. Group only code already reachable through static boot imports.
      const ids = [...this.getModuleIds()];
      const graph = (roots: string[]) => {
        const reached = new Set<string>();
        const visit = (id: string) => {
          if (reached.has(id)) return;
          reached.add(id);
          this.getModuleInfo(id)?.importedIds.forEach(visit);
        };
        roots.forEach(visit);
        return reached;
      };
      const roots = ['/app/src/main.tsx', '/app/src/integration/nativeStartup.ts', '/app/src/App.tsx',
        '/app/src/integration/nativeBootstrap.ts', '/node_modules/react-dom/client.js'];
      const reach = (suffix: string) => graph(ids.filter(id => id.endsWith(suffix)));
      const [entry, database, screen, native, renderer] = roots.map(reach);
      const lazy = graph(ids.filter(id => this.getModuleInfo(id)?.dynamicImporters.length &&
        !roots.some(suffix => id.endsWith(suffix))));
      return {
        ...options,
        onlyExplicitManualChunks: true,
        manualChunks(id: string) {
          // Keep the entry, SQLite and renderer independent. In particular a
          // browser demo or lazy screen must never pull in nativeBootstrap.
          if (!native?.has(id) || entry?.has(id) || database?.has(id) || renderer?.has(id)) return;
          if (screen?.has(id)) return 'shared';
          if (lazy.has(id)) return 'logic';
        },
      };
    },
    transformIndexHtml(_html, { bundle }) {
      // Ask the WebView for the screen and database modules during HTML parsing
      // instead of waiting for React to execute and discover the next requests.
      // modulepreload does not run native code in a browser preview.
      const files = new Set<string>();
      const chunks = Object.values(bundle ?? {});
      const startup = chunks.find(chunk => chunk.type === 'chunk' && chunk.name === 'nativeStartup');
      if (startup) files.add(startup.fileName);
      for (const chunk of chunks) {
        if (chunk.type !== 'chunk' || !chunk.isDynamicEntry ||
            !['App', 'nativeBootstrap', 'nativeStartup', 'client'].includes(chunk.name)) continue;
        files.add(chunk.fileName);
        for (const dep of chunk.imports) if (dep.endsWith('.js')) files.add(dep);
      }
      return [...files].map(file => ({
        // Keep the charset declaration within the first 1024 bytes of HTML.
        injectTo: 'head' as const,
        tag: 'link', attrs: { rel: 'modulepreload', crossorigin: '', href: '/' + file },
      }));
    },
  }],
  build: { outDir: '../dist', emptyOutDir: true, target: 'es2019' },
});
