- **The first run after upgrading from 1.24.5 or earlier switches `agents` to the Blood binary (PHNX-4818).** The
  older version that runs the upgrade points npm's `agents` and `ag` links back at `dist/index.js`, so `agents` kept
  running TypeScript until the next upgrade. A TypeScript run that came in through such a link while the package ships
  `dist/bin/agents` now runs the package's launcher step once, which points the links at the binary.
  Source: `cli/src/bootstrap.ts`, `cli/src/lib/self-update.ts`.
