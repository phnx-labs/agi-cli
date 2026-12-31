- **Commands record that their startup work is done (PHNX-4818).** After a command's update check, migrations and
  notices have run with nothing left to say, it writes `~/.agents/.cache/startup-stamp.json` (version, time, and the
  actor and time zone its event lines use). It is groundwork for the Blood binary, which the npm package does not include yet: for
  `projects list`, `devices list` and `view` that binary will run a command itself only while the stamp is under an
  hour old and names its own version, and will write the same usage event and timing lines TypeScript writes.
  Source: `cli/src/lib/startup/stamp.ts`, `blood/record.blood`.
