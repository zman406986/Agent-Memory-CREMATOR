// Builds the desktop GUI bundle (ISSUE-1192). The host loads one prebuilt
// CommonJS file, `ui/gui-experimental.cjs`, and inlines local modules; the
// preset keeps the app's own modules external. Run through `npm run build:gui`
// in this package, which is part of the package's `build`.
import { defineConfig } from 'vite';
import { gui } from '@opencode/plugin/gui/vite';

export default defineConfig({
  plugins: [gui({ entry: 'ui/gui-experimental.tsx', outFile: 'ui/gui-experimental.cjs' })],
  build: {
    // Readable output: the loaded bundle is reviewed beside its source, and a
    // minified copy would hide which refusal texts it carries (ISSUE-972).
    minify: false,
    sourcemap: false,
  },
});