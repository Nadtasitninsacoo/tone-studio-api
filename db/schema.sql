-- This service owns these six tables: users, api_tokens, recordings, mixer_sessions, scenes, presets.
-- (Copied from the web app's db/schema.sql, which also holds the AuraMix consent/event tables that
-- the web app still serves itself. Until the web app switches over, keep the two files in step.)
--
-- Tone Studio — ownership schema.
--
-- ---------------------------------------------------------------------------
-- This exists because the API this app was pointed at had no idea who was asking.
-- `GET /recordings` returned every take on the server and `DELETE /recordings/:id`
-- needed only an id — anybody's id. Reported as "ลบของกันได้ ก็แปลว่าระบบมันไม่แยกผู้ใช้",
-- which was exactly right: there was no owner column anywhere, so there was nothing for
-- any client to respect.
--
-- The rule this schema exists to make true: **every row a user can read or destroy
-- carries `owner_id`, and no query may omit it.** A filter a handler forgets is a leak
-- that looks like working software, so the column is NOT NULL and indexed on every table
-- rather than left to be joined in.
-- ---------------------------------------------------------------------------

CREATE DATABASE IF NOT EXISTS tone_studio_db
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE tone_studio_db;

-- ---------------------------------------------------------------------------
-- users
-- ---------------------------------------------------------------------------
--
-- `password_hash` holds a self-describing scrypt string (`scrypt$N$r$p$salt$hash`), never
-- a bare digest: the cost parameters have to travel with the hash or raising them later
-- locks out every existing account. VARCHAR(255) leaves room for that to grow.
--
-- Timestamps are epoch milliseconds as BIGINT, matching `createdAt: number` in the app's
-- own types rather than introducing a second time format at the boundary.
CREATE TABLE IF NOT EXISTS users (
  id            CHAR(36)      NOT NULL,
  email         VARCHAR(255)  NOT NULL,
  display_name  VARCHAR(200)  NOT NULL DEFAULT '',
  password_hash VARCHAR(255)  NOT NULL,
  created_at    BIGINT        NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------------
-- api_tokens
-- ---------------------------------------------------------------------------
--
-- **The token itself is never stored, only its SHA-256.** Same reasoning as the password
-- column one table up: a dump of this table must not hand somebody a set of live sessions.
-- The plaintext exists once, in the login response, and after that only the browser has it.
--
-- Opaque random tokens rather than JWTs, deliberately: a JWT cannot be revoked without
-- keeping a list of the revoked ones, which is this table with extra steps and a signing
-- key to protect. Deleting a row here ends a session immediately.
--
-- `ON DELETE CASCADE` so removing a user really does end their sessions.
CREATE TABLE IF NOT EXISTS api_tokens (
  token_hash   CHAR(64)  NOT NULL,
  user_id      CHAR(36)  NOT NULL,
  created_at   BIGINT    NOT NULL,
  expires_at   BIGINT    NOT NULL,
  last_used_at BIGINT    NOT NULL,
  PRIMARY KEY (token_hash),
  KEY idx_tokens_user (user_id),
  KEY idx_tokens_expiry (expires_at),
  CONSTRAINT fk_tokens_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------------
-- recordings
-- ---------------------------------------------------------------------------
--
-- **The audio is on disk and only its path is here.** A take is lossless PCM — 48 kHz
-- stereo is about 345 MB an hour — and a BLOB that size has to be fully buffered in the
-- server's memory to be read or written, on both sides of `max_allowed_packet`. The
-- filesystem streams; MySQL does not. What belongs in the row is what has to be queried.
--
-- `peaks` is the waveform envelope, JSON because it is drawn as a whole and never
-- queried by element.
--
-- `peak_db` is DOUBLE and not DECIMAL: it is a measurement, it can legitimately be a
-- large negative number for near-silence, and nothing sums it.
CREATE TABLE IF NOT EXISTS recordings (
  id           CHAR(36)      NOT NULL,
  owner_id     CHAR(36)      NOT NULL,
  name         VARCHAR(255)  NOT NULL,
  created_at   BIGINT        NOT NULL,
  duration_sec DOUBLE        NOT NULL,
  size_bytes   BIGINT        NOT NULL,
  sample_rate  INT           NOT NULL,
  channels     INT           NOT NULL,
  peak_db      DOUBLE        NOT NULL,
  device_label VARCHAR(255)  NOT NULL DEFAULT '',
  peaks        JSON          NOT NULL,
  file_path    VARCHAR(500)  NOT NULL,
  PRIMARY KEY (id),
  KEY idx_recordings_owner (owner_id, created_at),
  CONSTRAINT fk_recordings_owner FOREIGN KEY (owner_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------------
-- mixer_sessions
-- ---------------------------------------------------------------------------
--
-- The desk's saved scenes. `channels` and `master` are JSON for the same reason `peaks`
-- is: they are read and written whole, and giving each strip its own table would make a
-- scene load a join that buys nothing.
CREATE TABLE IF NOT EXISTS mixer_sessions (
  id         CHAR(36)      NOT NULL,
  owner_id   CHAR(36)      NOT NULL,
  name       VARCHAR(255)  NOT NULL,
  created_at BIGINT        NOT NULL,
  updated_at BIGINT        NOT NULL,
  channels   JSON          NOT NULL,
  master     JSON          NOT NULL,
  PRIMARY KEY (id),
  KEY idx_sessions_owner (owner_id, updated_at),
  CONSTRAINT fk_sessions_owner FOREIGN KEY (owner_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------------
-- scenes
-- ---------------------------------------------------------------------------
--
-- Whole-system snapshots (`lib/scene.ts`): the desk without its sources, the six racks, the
-- master FX, the GEQ, the monitor mixes, the DCAs, the patch and the speaker processors — one
-- JSON document, read and written whole. Separate from `mixer_sessions`, whose two columns hold
-- the older, desk-only shape the `/mixer/scenes` page still reads.
CREATE TABLE IF NOT EXISTS scenes (
  id         CHAR(36)      NOT NULL,
  owner_id   CHAR(36)      NOT NULL,
  name       VARCHAR(100)  NOT NULL,
  created_at BIGINT        NOT NULL,
  updated_at BIGINT        NOT NULL,
  data       JSON          NOT NULL,
  PRIMARY KEY (id),
  KEY idx_scenes_owner (owner_id, updated_at),
  CONSTRAINT fk_scenes_owner FOREIGN KEY (owner_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------------
-- presets
-- ---------------------------------------------------------------------------
--
-- A user's saved amp presets ("My presets"). The CLIENT mints the id (`amp-<ms>-<random>`) because the
-- preset exists in the browser before any account does, and merging on sign-in matches by id.
--
-- **The key is (owner_id, id), never `id` alone.** Client-minted ids are not globally unique, and with
-- `id` as the key a second account sending somebody else's id would hit the same row. With the pair, the
-- same id under another owner is simply a different row, and nothing one account sends can touch another's.
CREATE TABLE IF NOT EXISTS presets (
  owner_id   CHAR(36)      NOT NULL,
  id         VARCHAR(64)   NOT NULL,
  name       VARCHAR(100)  NOT NULL,
  created_at BIGINT        NOT NULL,
  updated_at BIGINT        NOT NULL,
  data       JSON          NOT NULL,
  PRIMARY KEY (owner_id, id),
  KEY idx_presets_owner (owner_id, created_at),
  CONSTRAINT fk_presets_owner FOREIGN KEY (owner_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
