// Builds the desktop GUI bundle (ISSUE-1192). The host loads one prebuilt
// CommonJS file, `ui/gui-experimental.cjs`, and inlines local modules; the
// preset keeps the app's own modules external. Run through `npm run build:gui`
// in this package, which is part of the package's `build`.
//
// `guiConfig` owns the entry and the build settings.
import { defineConfig } from 'vite';
import { gui } from '@opencode/plugin/gui/vite';

const ENTRY = 'ui/gui-experimental.tsx';
const BUNDLE = 'ui/gui-experimental.cjs';

/** The build's entry, plugin and settings; a caller may move only the output path. */
export function guiConfig(outFile: string = BUNDLE) {
  return defineConfig({
    plugins: [gui({ entry: ENTRY, outFile })],
    build: {
      // Readable output: the loaded bundle is reviewed beside its source, and a
      // minified copy would hide which refusal texts it carries (ISSUE-972).
      minify: false,
      sourcemap: false,
      // Vite transforms CommonJS under node_modules only; the shared panel module is a workspace file.
      commonjsOptions: { include: [/node_modules/, /[/\\]session-panel\.js$/] },
    },
  });
}

export default guiConfig();
