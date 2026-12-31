- **Every command the Blood binary runs now waits for the startup stamp (PHNX-4818).** `config`, `repos`, `ps`, `feed`,
  `plugins`, `mcp`, `inspect`, `projects edit` and `remove`, and `devices config` join `projects list`, `devices` and
  `view`: the binary runs one itself only after TypeScript's update check and migrations left a fresh stamp, and
  records the same usage events and timing lines. The npm package does not include the binary yet.
  Source: `blood/main.blood`, `blood/record.test.mjs`.
