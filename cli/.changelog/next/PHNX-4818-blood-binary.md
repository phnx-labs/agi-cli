- **`agents` runs as a native binary on Apple silicon Macs and 64-bit Linux (PHNX-4818).** The
  package now carries the Blood binary for macOS arm64, Linux x86_64 and Linux arm64. On those
  machines the install checks that it starts and reports this version, then points `agents` and
  `ag` at it. It runs `--version`, `projects list`, `devices list` and `view --json` itself and
  hands every other command to the TypeScript CLI. Windows, Intel Macs, older Linux (glibc before
  2.34) and any machine where the binary does not start keep the TypeScript CLI. To use only
  TypeScript, create `~/.agents/.cache/typescript-only` and reinstall. If the binary stops
  loading after install, `npm rebuild -g @phnx-labs/agents-cli` puts the TypeScript launcher back.
  Source:
  `cli/scripts/postinstall.js`, `cli/scripts/release-blood.sh`, `.github/workflows/blood-main.yml`.
