import { defineConfig } from 'vite';
import { gui } from '@opencode/plugin/gui/vite';

const ENTRY = 'ui/gui-experimental.tsx';
const BUNDLE = 'ui/gui-experimental.cjs';

export function guiConfig(outFile: string = BUNDLE) {
  return defineConfig({
    plugins: [gui({ entry: ENTRY, outFile })],
    build: {
      minify: false,
      sourcemap: false,
      commonjsOptions: { include: [/node_modules/, /[/\\]session-panel\.js$/] },
    },
  });
}

export default guiConfig();
