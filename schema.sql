-- StageList Pro – Cloudflare D1 (SQLite) schéma

CREATE TABLE IF NOT EXISTS bands (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  read_token TEXT NOT NULL,
  pin_kapelnik_hash TEXT NOT NULL,
  pin_frontman_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bands_active ON bands(active);
CREATE INDEX IF NOT EXISTS idx_bands_rt ON bands(read_token);

CREATE TABLE IF NOT EXISTS playlists (
  id TEXT NOT NULL,
  band_id TEXT NOT NULL,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (band_id, id)
);

CREATE INDEX IF NOT EXISTS idx_playlists_band_active ON playlists(band_id, active);

CREATE TABLE IF NOT EXISTS songs (
  id TEXT PRIMARY KEY,
  band_id TEXT NOT NULL,
  playlist_id TEXT NOT NULL,
  number TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  song_key TEXT NOT NULL DEFAULT '',
  bpm INTEGER,
  duration_sec INTEGER NOT NULL DEFAULT 210,
  note TEXT NOT NULL DEFAULT '',
  genre TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_songs_band_pl_active ON songs(band_id, playlist_id, active);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  band_id TEXT NOT NULL,
  name TEXT NOT NULL,
  location TEXT NOT NULL DEFAULT '',
  event_date TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  playlist_id TEXT NOT NULL DEFAULT 'default',
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_band_status ON sessions(band_id, status);

CREATE TABLE IF NOT EXISTS session_sets (
  id TEXT PRIMARY KEY,
  band_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  set_number INTEGER NOT NULL,
  status TEXT NOT NULL,
  start_time INTEGER,
  end_time INTEGER,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  break_before_sec INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sets_band_session_num ON session_sets(band_id, session_id, set_number);

CREATE TABLE IF NOT EXISTS history_items (
  id TEXT PRIMARY KEY,
  band_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  playlist_id TEXT NOT NULL DEFAULT '',
  set_id TEXT NOT NULL,
  set_number INTEGER NOT NULL,
  position INTEGER NOT NULL,
  song_id TEXT NOT NULL DEFAULT '',
  song_number TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  artist TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  is_custom INTEGER NOT NULL DEFAULT 0,
  item_status TEXT NOT NULL DEFAULT 'played',
  was_paused INTEGER NOT NULL DEFAULT 0,
  estimated_sec INTEGER NOT NULL DEFAULT 210,
  actual_duration_sec INTEGER,
  start_time_ms INTEGER,
  end_time_ms INTEGER,
  start_time_hhmmss TEXT NOT NULL DEFAULT '',
  end_time_hhmmss TEXT NOT NULL DEFAULT '',
  set_duration_sec INTEGER NOT NULL DEFAULT 0,
  break_before_sec INTEGER NOT NULL DEFAULT 0,
  recorded_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_history_dedup ON history_items(band_id, session_id, set_number, position);
CREATE INDEX IF NOT EXISTS idx_history_band_session ON history_items(band_id, session_id);

CREATE TABLE IF NOT EXISTS live_state (
  band_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0,
  last_action_id TEXT NOT NULL DEFAULT '',
  updated_by_role TEXT NOT NULL DEFAULT 'player',
  updated_at TEXT NOT NULL,
  state_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS live_actions (
  band_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  resulting_revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (band_id, action_id)
);

CREATE INDEX IF NOT EXISTS idx_live_actions_created ON live_actions(created_at);

CREATE TABLE IF NOT EXISTS auth_attempts (
  ip TEXT NOT NULL,
  band_id TEXT NOT NULL,
  role TEXT NOT NULL,
  fails INTEGER NOT NULL DEFAULT 0,
  lock_level INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (ip, band_id, role)
);

CREATE INDEX IF NOT EXISTS idx_auth_attempts_updated ON auth_attempts(updated_at);
