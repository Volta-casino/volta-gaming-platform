# VOLTA conventions

## Verification

Report a test, build or fix as passing only after running it in the same task; quote the command and its result, and write "Not verified:" otherwise.

Run the full suite with the local PostgreSQL test database and the production build after the final edit:

```bash
VOLTA_TEST_DB_URL='postgres://volta_app@127.0.0.1:55432/volta_test' npm test
npm run build
```

If a command cannot run (for example the local PostgreSQL server is stopped or a required service is unavailable), report that command and the reason instead of reporting a pass. Do not present code as verified based only on an earlier run.
