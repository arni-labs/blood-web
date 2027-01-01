# Third-Party Notices

This repository incorporates and adapts open-source software under the MIT License:

## `poteto/grok-5-aaa-experiments` (MIT License)
- Source: https://github.com/poteto/grok-5-aaa-experiments
- Copyright (c) 2026 Lauren Tan
- Adapted into Pure Blood + WGSL in:
  - `pkg/game3d/wgpu_bake.blood` & `pkg/game3d/wgpu_shaders.blood`: load-time GPU `@compute` physical Rayleigh/Mie/Ozone sky & cloud baking (adapted from `scenes/caldera-wyrm/light/sky.js`), load-time GPU `@compute` indirect bounce-light / sky-visibility baking (adapted from `scenes/vaderskar/engine/light/pt-bake.js`), and diagnostic view modes (adapted from `gallery/app/views/modes.js`).
  - `pkg/game3d/budget.blood`: adaptive frame-budget controller with hysteresis (adapted from `scenes/vaderskar/engine/budget/index.js`).

## `gsimone/bbox3d` / `Joseluk/bbox3d` (MIT License)
- Source: https://github.com/gsimone/bbox3d (reworked from Erin Catto's Box3D)
- Vendored in `pkg/bbox3d/` (see `pkg/bbox3d/LICENSE` and `pkg/bbox3d/THIRD-PARTY-NOTICES.md`).

## `sijanstu/vespera-engine` (MIT License)
- Source: https://github.com/sijanstu/vespera-engine
- Multi-biome sculpted terrain presets adapted into `pkg/game3d/terrain.blood`.
