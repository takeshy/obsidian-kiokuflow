# kiokuflow-sync-core

This TypeScript source and MIT license come from [kiokuflow-sync-core at commit a3c4236](https://github.com/takeshy/kiokuflow-sync-core/tree/a3c4236e4b6a148d0b5884ece0252cc4af3a9572).

The plugin imports the checked-in source so that static analysis can resolve the shared library types without running a Git dependency's build script. The local changes validate parsed JSON and abort reasons, tighten existing types, and use the browser's timer methods in Obsidian. The plugin provides its own transport through Obsidian's `requestUrl`, so this snapshot omits upstream's Fetch adapter. When updating the library, compare the new upstream revision with this snapshot and carry forward any fixes still needed.
