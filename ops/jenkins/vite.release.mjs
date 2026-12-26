// Loaded beside the original Vite config for this build only.
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import config from './vite.config.ts';

export default {
  ...config,
  plugins: [...config.plugins, {
    name: 'plm-release-evidence',
    enforce: 'post',
    writeBundle(_, bundle) {
      const files = {};
      for (const [name, output] of Object.entries(bundle)) {
        const bytes = Buffer.from(output.type === 'chunk' ? output.code : output.source);
        files[name] = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
        if (output.type === 'chunk') {
          const dependencies = [...output.imports, ...output.dynamicImports,
            ...output.viteMetadata.importedCss, ...output.viteMetadata.importedAssets];
          for (const dependency of dependencies) {
            if (!Object.hasOwn(bundle, dependency)) this.error('Incomplete web bundle');
          }
        }
      }
      writeFileSync('.plm-output.json', JSON.stringify(files), { flag: 'wx' });
    },
  }],
};
