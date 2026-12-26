# Reclaim stale plugin storage records only after a wide margin

Status: accepted

Nothing deletes a plugin storage record when its owner dies uncleanly — a
SIGKILL, a crash, a reboot, or a session deleted while no instance was
listening. Readers already ignore expired records, but the stale keys
accumulate and every roster read scans more of them.

Decision: the roster heartbeat sweeps stale records. A record is deleted only
after it has been expired for ten of its own lifetimes (`RECLAIM_MARGIN = 10`):
a roster record ten roster TTLs past its last heartbeat, and an ask — with its
reply slot — ten ask lifetimes past `createdAt`, measured from `expiresAt`.
The margin scales with the record's own lifetime, so changing a configured TTL
or timeout never makes an old record look young. The sweep is housekeeping: a
failed per-record removal is a warning and is retried on a later sweep; it
never fails a caller.

Consequences: a recently expired record stays in storage longer than a reader
needs it. That is intentional, because the two mistakes are not symmetrical.
Keeping a record too long costs a slightly larger scan; deleting one that is
merely late would make a live peer vanish from every reader's roster. The
rules are implemented in `src/domain/reclaim.ts` and `src/peers/reclaim.ts`,
with tests in `test/reclaim.test.ts`.
