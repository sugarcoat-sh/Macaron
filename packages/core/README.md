# @sugarcoat.sh/macaron-core

The engine behind [Macaron](https://github.com/sugarcoat-sh/Macaron): a typed API for Android devices, emulators, apps, builds, signing and
Google Play. Everything here is also exported by `@sugarcoat.sh/macaron`, which adds the command line tool.

```ts
import { Macaron } from '@sugarcoat.sh/macaron-core';

const macaron = new Macaron();
const device = await macaron.emulators.start('pixel-9', { wait: true });
await device.apps.install('./app-debug.apk');
await device.apps.launch('com.example.app');
```

See the [API guide](https://github.com/sugarcoat-sh/Macaron/blob/main/docs/api.md).
