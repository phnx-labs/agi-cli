- **One Antigravity account per login in `agents accounts list` and `agents view` (PHNX-4750).**
  Antigravity's identity was a hash of its OAuth refresh token, which Google rotates,
  so a registered account stopped matching its own login and a second, token-less
  "default" row appeared beside it. Identity is now the login's email
  (`id_token_email`). The upgrade migration moves each existing Antigravity account
  that has a credential slot onto that key once, keeping its name.
  Source: `cli/src/lib/agent-spec/agents.ts`, `cli/src/lib/accounts/migrate.ts`.
