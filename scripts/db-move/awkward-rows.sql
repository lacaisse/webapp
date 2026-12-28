-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Values that a careless copy or comparison would change, added to the
-- synthetic seed by scripts/db-move/rehearse.sh. (Timestamps WITH time zone
-- are in `_prisma_migrations`; the app's own columns have none.)

\set ON_ERROR_STOP on
SET TimeZone = 'Asia/Kathmandu';

INSERT INTO "Merchant" (id, "fundId", name, description, notes, latitude, longitude, "applicationData", "joinedAt", "updatedAt")
SELECT 'rehearsal-' || n, 'seed-synthetic-fund-alpha', name, description, notes, lat, lon, data::jsonb, at::timestamp, now()
FROM (VALUES
  (1, 'Épicerie "Chez Zoë" 🥖', E'line one\nline two\r\n\ttab \\ backslash', '', 0.1::float8 + 0.2, '-0'::float8,
      '{"a": null, "b": [], "c": {}, "é": "\"quoted\" \\ \u0001", "n": 12345678901234567890.000000000001}', '2026-03-29 02:30:00.123'),
  (2, 'e' || U&'\0301' || 'picerie (combining accent)', NULL, '\N', 'NaN', 'Infinity', 'null', '0044-03-15 00:00:00 BC'),
  (3, '漢字 עברית العربية', '\.', ' leading and trailing ', 5e-324, 1.7976931348623157e308, '[1, 1.0, 1.10, 1e2, true, "NULL"]', 'infinity'),
  (4, 'NULL', 'NULL', NULL, NULL, NULL, NULL, '1999-12-31 23:59:59.999')
) AS v(n, name, description, notes, lat, lon, data, at);

INSERT INTO "BankTransaction" (id, "fundId", "externalId", direction, amount, "occurredAt", "rawData", "updatedAt")
SELECT 'rehearsal-' || n, 'seed-synthetic-fund-alpha', 'rehearsal-' || n,
       (enum_range(NULL::"TransactionDirection"))[1], amount, '2026-10-25 02:30:00', '{"amount": "0.10"}', now()
FROM (VALUES (1, 9999999999.99), (2, -0.01), (3, 0.00), (4, 100.10)) AS v(n, amount);

-- Arrays: empty, with a NULL, with separators and quotes.
INSERT INTO "OauthClient" ("clientId", scopes, contacts, "redirectUris", "postLogoutRedirectUris", "grantTypes", "responseTypes", metadata)
VALUES ('rehearsal', '{}', ARRAY['a,b', 'c"d', '{e}', '', 'NULL', NULL], ARRAY['https://example.org/?a=1&b=2'],
        '{}', '{}', '{}', '{"nested": {"deep": [null, {"x": "🧾"}]}}');

-- A two-column text key that sorts differently from one locale to another.
INSERT INTO "AddressProfileCache" ("fundId", address, name)
SELECT 'seed-synthetic-fund-alpha', a, NULLIF(a, 'b')
FROM unnest(ARRAY['a', 'B', 'b', 'A', 'é', 'e', 'Z', '_', '-a', '0x' || repeat('Ab', 20), ' ']) AS a;
