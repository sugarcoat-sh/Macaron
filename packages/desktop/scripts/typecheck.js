// vue-tsc needs the JavaScript API of the compiler, which TypeScript 7 does not have. The rest of the repository uses 7.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('vue-tsc').run(require.resolve('typescript/lib/tsc'));
