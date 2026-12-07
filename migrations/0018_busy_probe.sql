-- Round 16: a busy web session (busy_until, 0017) is waited out briefly instead of failing at once. One waiter at a
-- time sends a single cheap request that queues behind the request we gave up on: when Moodle answers it, the session
-- is free again and the mark is cleared early; when it runs out of time too, the mark is extended.
-- busy_probe_at: epoch ms; a waiter claimed that check (claimed only while busy_until is still the mark it saw and no
-- other waiter claimed one in the last 22 s, longer than any check runs). NULL = no check since the mark was cleared.
ALTER TABLE credentials ADD COLUMN busy_probe_at INTEGER;
