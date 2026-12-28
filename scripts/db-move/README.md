# Moving the database

Copies the app's data from one Postgres (a Supabase project) into an empty
database of a plain Postgres 17, and checks the copy.

| File | What it does |
| --- | --- |
| `move.sh <source-url> <target-url>` | Dump and restore of schema `public`. Refuses a target that is not empty. |
| `../../docker/db-verify.mjs` | Read-only comparison of the two databases, row contents included. |
| `inventory.sql` | Read-only query for the source: what the rehearsal cannot know. |
| `rehearse.sh` | Proves the above on this machine, in throwaway clusters. |
| `standin.sql`, `awkward-rows.sql` | The rehearsal's Supabase-shaped database and its difficult values. |

## Rehearsal

```
npm ci
bash scripts/db-move/rehearse.sh
```

Needs the Postgres 17 programs (`PG_BIN=<directory>` when `pg_config` finds
another version). It creates two clusters under `~/lc10-scratch` on free ports
of 127.0.0.1, and stops and deletes them at the end, also after a failure or
Ctrl-C (not after `kill -9`). It touches no other database.

## The move

Nothing may write to the source from the start of the dump until the app runs
on the target; otherwise the later writes are lost and the comparison differs.

```
bash scripts/db-move/move.sh "$SOURCE" "$TARGET"
DATABASE_URL="$TARGET" DIRECT_URL= node scripts/check-db-lockdown.mjs
SOURCE="$SOURCE" TARGET="$TARGET" node docker/db-verify.mjs --source env:SOURCE --target env:TARGET
```

- Source role: the owner of the tables (`postgres` on Supabase). Target role:
  the app's own role, which must own the target database; everything restored
  belongs to it.
- Source URL: a direct connection or the session pooler (port 5432), not the
  transaction pooler (6543), and without Prisma's parameters (`pgbouncer=true`):
  the Postgres programs refuse parameters they do not know.
- TLS: `?sslmode=verify-full&sslrootcert=<file>` with the provider's CA file
  works for the Postgres programs and for `db-verify.mjs`.
  `sslmode=require` does not mean the same to both.
- `move.sh` keeps its dump in a private temporary directory (`TMPDIR`) and
  deletes it at the end. The disk needs room for it.
- The client programs must not be older than the source server, and the target
  must not be older than the source.

### Flags

```
pg_dump    --schema=public --no-owner --no-acl -Fc
pg_restore --schema=public --no-owner --no-acl --single-transaction --exit-on-error
```

`--schema=public` is needed on both sides: the dump holds `CREATE SCHEMA public`,
which fails in a new database because the schema is there already. On restore
the option takes the contents of the schema and leaves out the schema itself.

Row-level security on the tables is carried over. Grants and default privileges
are not (`--no-acl`): the tables belong to the app's role, and nobody else gets
a privilege on them. A later migration that creates a function in `public`
should revoke `EXECUTE` from `PUBLIC` itself; there is none today.

## What the rehearsal proves

- The migrations run on a Supabase-shaped database, and its `public` schema
  restores as a plain role into a cluster that has no Supabase role, schema or
  extension.
- Every table, column, enum, index, constraint and row arrives, with values that
  are easy to damage: JSON numbers beyond double precision, NaN and infinity,
  dates BC, NULL next to `'NULL'` and `''`, arrays, line breaks, combining
  characters, text keys under two different locales.
- The app's role owns all tables, with row-level security on and not forced.
- `db-verify.mjs` notices one changed row, one missing row and one wrong owner,
  and refuses (exit 2) one database given under two URLs.
- Prisma finds nothing left to migrate on the copy.

## What it cannot prove

- The version of the real source. The stand-in is Postgres 17.
- Objects or extensions someone added by hand to the real `public` schema.
- Size and duration: the synthetic data is about 200 rows.
- How the provider's pooler behaves with `pg_dump`, and its timeouts.
- The network path and TLS from the machine that will run the move.

`db-verify.mjs` compares indexes and constraints by name and kind, not by their
definition, and does not compare views, functions or triggers: the app has none.

Before a real move, run `inventory.sql` on the source (Supabase: paste it into
the SQL editor, or `psql -f`). It only reads. Expected: Postgres 17 or older;
all tables under one owner, none without RLS; no row starting with `EXTRA`; no
`grants to` row for `anon`, `authenticated` or `PUBLIC`. Its size row and
largest tables give the first idea of the duration; a trial move into a scratch
database gives the real one.
