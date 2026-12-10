# iOS companion assets

The iOS app icon and splash entries are defined in [Expo config](../app.config.ts).
The PNGs in `context-chip-icons/` and `link-icons/` are in-app artwork. Regenerate them
from the repository root with:

```sh
node apps/mobile/scripts/sync-context-chip-icons.mjs
node apps/mobile/scripts/sync-link-icons.ts
```

Both scripts load `sharp` from the repository's scripts workspace.
