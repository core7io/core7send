-- core7send 0004: narrow application tokens.
--
-- A token's grants are fixed when it is issued; only revocation changes a token afterwards. The
-- defaults keep every existing token exactly as it was: all three scopes, every domain of its
-- project, no daily cap, no expiry. Timestamps are Unix epoch milliseconds.

-- Space-separated: messages:send, messages:read, domains:read.
ALTER TABLE tokens ADD COLUMN scopes TEXT NOT NULL DEFAULT 'messages:send messages:read domains:read';

-- A JSON array of the project's domain names the token may send from; NULL means every one.
ALTER TABLE tokens ADD COLUMN allowed_domains TEXT;

-- At most this many messages accepted with the token in any 24 hours; NULL means no token cap.
-- The project's own daily limit applies as well.
ALTER TABLE tokens ADD COLUMN daily_limit INTEGER CHECK (daily_limit IS NULL OR daily_limit > 0);

-- The token is refused from this moment; NULL means it doesn't expire.
ALTER TABLE tokens ADD COLUMN expires_at INTEGER;

-- The token cap counts a token's recent messages inside the acceptance INSERT.
CREATE INDEX messages_token_created ON messages (token_id, created_at);
