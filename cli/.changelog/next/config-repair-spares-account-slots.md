- **Upgrading no longer moves an adopted login off its account slot (PHNX-4750).**
  The upgrade migration's config-link repair pointed every adopted `~/.<config>`
  link (Antigravity, Droid) back at the pinned version home, including links that
  point at an account's credential slot. On a box whose Antigravity login lives in
  a slot, the 1.23.88 upgrade did exactly that, and the next run refused the
  account. The repair now leaves a link into an existing account slot alone, and still
  repairs one whose slot was deleted. `agents accounts default` and an explicit
  `agents use` still move it.
  Source: `cli/src/lib/installations/migrate.ts`.
