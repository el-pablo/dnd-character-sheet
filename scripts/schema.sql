-- D&D character sheet — Neon schema (one row per store).
-- Design: realtime-database-move-design §4 / PLAN.md §2.1.
-- The doc column holds the exact current JSON document, as today
-- (characters, tombstones, ruleset, combat entries, tokens, rolls,
-- everything); server_rev and write_ids mirror the protocol's own
-- numbers (SYNC_PROTOCOL.md §2, §5). No normalisation: the op
-- protocol already defines the merge, and the store is one layer
-- underneath it. Map images stay in Vercel Blob.
-- Run once per environment (staging, then production) against the
-- direct (unpooled) connection string. Idempotent: safe to re-run.
CREATE TABLE IF NOT EXISTS stores (
  store      text PRIMARY KEY,          -- 'party' | 'combat' | 'map' | 'rolls' | 'visits'
  doc        jsonb NOT NULL,            -- the exact current document, as today
  server_rev integer NOT NULL DEFAULT 0,
  write_ids  jsonb NOT NULL DEFAULT '[]'::jsonb,  -- last 10 write ids, newest first
  updated_at timestamptz NOT NULL DEFAULT now()
);
