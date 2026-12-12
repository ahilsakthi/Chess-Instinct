import { fileURLToPath } from 'node:url';
import { defineConfig, mergeConfig, type UserConfig } from 'vite';
import appConfig from '../../vite.config';

const qaConfig: UserConfig = {
  plugins: [{
    name: 'chess-boy-qa-native-auth',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === './nativeGoogleAuth' && importer?.replace(/\\/g, '/').endsWith('/app/src/integration/nativeBootstrap.ts')) {
        return fileURLToPath(new URL('./native-auth.ts', import.meta.url));
      }
    },
  }],
};

export default defineConfig(mergeConfig(appConfig, qaConfig));
