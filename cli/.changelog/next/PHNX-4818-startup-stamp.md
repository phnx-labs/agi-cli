- **Commands record that their startup work is done (PHNX-4818).** After a command's update check, migrations and
  notices have run with nothing left to say, it writes `~/.agents/.cache/startup-stamp.json` (version, time, and the
  actor and time zone its event lines use). The Blood binary runs a command itself only while that stamp is under an
  hour old and names its own version, and then writes the same usage event and timing lines TypeScript writes.
  Source: `cli/src/lib/startup/stamp.ts`, `blood/record.blood`.
