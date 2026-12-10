# Third-Party Notices

## Ghostty / libghostty

The iOS terminal renderer vendors `GhosttyKit.xcframework`, a libghostty build produced from
VVTerm's custom-I/O and live-padding Ghostty branch.

- Upstream project: https://github.com/ghostty-org/ghostty
- Vendored source branch: https://github.com/Yash-Singh1/ghostty/tree/eccode/custom-io-ordered-feed
- Vendored revision: `cf8edc23f3a6a87a96e41a90013e89e987d34980`
- Based on: https://github.com/wiedymi/ghostty/tree/vvterm/custom-io-padding
- Reference integration: https://github.com/vivy-company/vvterm
- License: MIT

Ghostty's MIT license applies to the vendored framework. Keep this notice in sync when updating
`Vendor/libghostty`.

## Ghostty / libghostty-vt

The web terminal vendors a WebAssembly build of upstream `libghostty-vt` and uses its C ABI.

- Upstream project: https://github.com/ghostty-org/ghostty
- Vendored revision: `3ff6d08fad56f2d6b81420a27bdc56ee707b453e`
- License: MIT

Ghostty's MIT license applies to the vendored web library. Keep this notice and the web artifact in
sync when updating the repository-root `native/libghostty-vt`.
