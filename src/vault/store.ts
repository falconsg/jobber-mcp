/**
 * Everything the server remembers, in SQLite inside one Durable Object.
 *
 * Every method is synchronous SQL with no outside calls in between, so each one
 * is atomic: two approvals can never both claim the same proposal.
 */

/** The part of Durable Object SQL storage we use. Lets tests run it on Node's SQLite. */
export interface Sql {
  exec(query: string, ...values: (string | number | null)[]): { toArray(): Record<string, any>[] };
}

export type ConnectionStatus = 'disconnected' | 'connected' | 'needs_reconnect';

export interface Connection {
  /** Sealed tokens. Null when disconnected. */
  data: string | null;
  status: ConnectionStatus;
  revision: number;
  /** The Jobber account that was connected last. */
  accountId: string | null;
  accountName: string | null;
}

/**
 * pending    waiting for a person
 * applying   approved, being sent to Jobber right now
 * done       saved in Jobber and read back
 * rejected   turned down by a person
 * failed     Jobber refused it; nothing was changed
 * uncertain  it may or may not be in Jobber; a person has to look
 */
export type ProposalStatus = 'pending' | 'applying' | 'done' | 'rejected' | 'failed' | 'uncertain';

export interface ProposalRow {
  id: string;
  account: string;
  status: ProposalStatus;
  /** JSON: what the person sees and exactly what will be sent to Jobber. */
  plan: string;
  /** JSON: clashes and look-alikes found when it was proposed or last checked. */
  warnings: string;
  created: number;
  createdBy: string;
  decided: number | null;
  decidedBy: string | null;
  /** JSON: the record in Jobber. */
  record: string | null;
  note: string | null;
}

export interface AuditRow {
  at: number;
  who: string;
  action: string;
  detail: string | null;
}

const LEASE_MS = 30_000;
/** A change normally takes a few seconds. After this long, the request that made it is gone. */
const APPLYING_STUCK_MS = 120_000;
const MAX_PENDING = 100;
const OPEN = "('pending', 'applying', 'uncertain')";
const COLUMNS = `id, account, status, plan, warnings, created, created_by AS createdBy, decided,
  decided_by AS decidedBy, record, note`;

export class VaultStore {
  constructor(private readonly sql: Sql) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS connection(
        id INTEGER PRIMARY KEY CHECK(id = 1), data TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL,
        account_id TEXT, account_name TEXT, lease TEXT, lease_until INTEGER);
      INSERT OR IGNORE INTO connection(id, status, revision) VALUES(1, 'disconnected', 0);
      CREATE TABLE IF NOT EXISTS sessions(
        id TEXT PRIMARY KEY, email TEXT NOT NULL, csrf TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS proposals(
        id TEXT PRIMARY KEY, account TEXT NOT NULL, fingerprint TEXT NOT NULL,
        status TEXT NOT NULL, plan TEXT NOT NULL, warnings TEXT NOT NULL,
        created INTEGER NOT NULL, created_by TEXT NOT NULL,
        decided INTEGER, decided_by TEXT, record TEXT, note TEXT);
      CREATE INDEX IF NOT EXISTS proposals_by_fingerprint ON proposals(account, fingerprint);
      CREATE TABLE IF NOT EXISTS audit(
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, who TEXT NOT NULL,
        action TEXT NOT NULL, detail TEXT);`);
  }

  private rows<T>(query: string, ...values: (string | number | null)[]): T[] {
    return this.sql.exec(query, ...values).toArray() as T[];
  }

  // Jobber connection

  connection(): Connection {
    return this.rows<Connection>(
      'SELECT data, status, revision, account_id AS accountId, account_name AS accountName FROM connection WHERE id = 1',
    )[0];
  }

  /** Take the lease for connecting or refreshing. Null when someone else has it, or the state does not allow it. */
  beginConnectionChange(kind: 'connect' | 'refresh', lease: string, now: number): { data: string | null; revision: number } | null {
    const allowed = kind === 'connect' ? "status IN ('disconnected', 'needs_reconnect')" : "status = 'connected'";
    return (
      this.rows<{ data: string | null; revision: number }>(
        `UPDATE connection SET lease = ?, lease_until = ?, revision = revision + 1
         WHERE id = 1 AND (lease IS NULL OR lease_until <= ?) AND ${allowed} RETURNING data, revision`,
        lease,
        now + LEASE_MS,
        now,
      )[0] ?? null
    );
  }

  /** Store the outcome and give the lease back. False when the lease was lost, for example to a disconnect. */
  finishConnectionChange(
    lease: string,
    revision: number,
    result: { data: string | null; status: ConnectionStatus; account?: { id: string; name: string } },
  ): boolean {
    return (
      this.rows(
        `UPDATE connection SET data = ?, status = ?, account_id = coalesce(?, account_id), account_name = coalesce(?, account_name),
           lease = NULL, lease_until = NULL, revision = revision + 1
         WHERE id = 1 AND lease = ? AND revision = ? RETURNING id`,
        result.data,
        result.status,
        result.account?.id ?? null,
        result.account?.name ?? null,
        lease,
        revision,
      ).length === 1
    );
  }

  /** Forget the tokens and cancel any connect or refresh in progress. */
  disconnect(): void {
    this.sql.exec(
      `UPDATE connection SET data = NULL, status = 'disconnected', lease = NULL, lease_until = NULL,
       revision = revision + 1 WHERE id = 1`,
    );
  }

  // Browser sessions of approvers (ids are stored as hashes)

  createSession(idHash: string, email: string, csrf: string, expires: number, now: number): void {
    this.sql.exec('DELETE FROM sessions WHERE expires <= ?', now);
    this.sql.exec('INSERT INTO sessions(id, email, csrf, expires) VALUES(?, ?, ?, ?)', idHash, email, csrf, expires);
  }

  session(idHash: string, now: number): { email: string; csrf: string } | null {
    return (
      this.rows<{ email: string; csrf: string }>('SELECT email, csrf FROM sessions WHERE id = ? AND expires > ?', idHash, now)[0] ?? null
    );
  }

  endSession(idHash: string): void {
    this.sql.exec('DELETE FROM sessions WHERE id = ?', idHash);
  }

  // Proposals

  /**
   * Save a proposal. If one with the same fingerprint is already open, return that
   * instead, so nothing is ever put in front of the approver twice.
   */
  propose(p: {
    id: string;
    account: string;
    fingerprint: string;
    plan: string;
    warnings: string;
    createdBy: string;
    now: number;
  }): { proposal: ProposalRow; existing: boolean } | { full: true } {
    const open = this.rows<ProposalRow>(
      `SELECT ${COLUMNS} FROM proposals WHERE account = ? AND fingerprint = ? AND status IN ${OPEN} LIMIT 1`,
      p.account,
      p.fingerprint,
    )[0];
    if (open) return { proposal: open, existing: true };
    const pending = this.rows<{ n: number }>("SELECT count(*) AS n FROM proposals WHERE account = ? AND status = 'pending'", p.account)[0].n;
    if (pending >= MAX_PENDING) return { full: true };
    this.sql.exec(
      `INSERT INTO proposals(id, account, fingerprint, status, plan, warnings, created, created_by)
       VALUES(?, ?, ?, 'pending', ?, ?, ?, ?)`,
      p.id,
      p.account,
      p.fingerprint,
      p.plan,
      p.warnings,
      p.now,
      p.createdBy,
    );
    return { proposal: this.proposal(p.id)!, existing: false };
  }

  proposal(id: string): ProposalRow | null {
    return this.rows<ProposalRow>(`SELECT ${COLUMNS} FROM proposals WHERE id = ?`, id)[0] ?? null;
  }

  /**
   * Every open proposal and the newest decided ones. Ones that need checking come first,
   * because they hold up the rest, then ones that wait.
   */
  proposals(account: string, decided: number): ProposalRow[] {
    const select = (open: boolean, limit: number) =>
      this.rows<ProposalRow>(
        `SELECT ${COLUMNS} FROM proposals WHERE account = ? AND status ${open ? '' : 'NOT'} IN ${OPEN}
         ORDER BY status = 'pending', created DESC, rowid DESC LIMIT ?`,
        account,
        limit,
      );
    return [...select(true, -1), ...select(false, decided)];
  }

  /** The newest proposal with this fingerprint that was carried out. */
  doneTwin(account: string, fingerprint: string): { id: string; record: string | null } | null {
    return (
      this.rows<{ id: string; record: string | null }>(
        `SELECT id, record FROM proposals WHERE account = ? AND fingerprint = ? AND status = 'done' ORDER BY created DESC LIMIT 1`,
        account,
        fingerprint,
      )[0] ?? null
    );
  }

  setWarnings(id: string, warnings: string): void {
    this.sql.exec("UPDATE proposals SET warnings = ? WHERE id = ? AND status = 'pending'", warnings, id);
  }

  reject(id: string, who: string, now: number): boolean {
    return this.move(id, 'pending', { status: 'rejected', who, now, note: null });
  }

  /**
   * Claim a pending proposal for carrying out. Only one request can win, and nothing
   * can be claimed while an earlier one is unfinished or unexplained.
   */
  claim(id: string, who: string, now: number): boolean {
    return (
      this.rows(
        `UPDATE proposals SET status = 'applying', decided = ?, decided_by = ?, note = NULL
         WHERE id = ? AND status = 'pending' AND NOT EXISTS(
           SELECT 1 FROM proposals AS other
           WHERE other.account = proposals.account AND other.status IN ('applying', 'uncertain'))
         RETURNING id`,
        now,
        who,
        id,
      ).length === 1
    );
  }

  finish(id: string, status: 'done' | 'failed' | 'uncertain' | 'pending', record: string | null, note: string | null): void {
    this.sql.exec("UPDATE proposals SET status = ?, record = ?, note = ? WHERE id = ? AND status = 'applying'", status, record, note, id);
  }

  /** A person looked in Jobber and says whether the change is there. */
  resolve(id: string, isInJobber: boolean, who: string, now: number): boolean {
    // If the request that was making the change died, it never reported back; after a while it counts as uncertain too.
    this.sql.exec(
      "UPDATE proposals SET status = 'uncertain' WHERE id = ? AND status = 'applying' AND decided <= ?",
      id,
      now - APPLYING_STUCK_MS,
    );
    const settled = this.move(id, 'uncertain', {
      status: isInJobber ? 'done' : 'pending',
      who,
      now,
      note: isInJobber ? 'Checked in Jobber by hand' : 'Checked by hand: not in Jobber',
    });
    if (settled && !isInJobber) this.sql.exec('UPDATE proposals SET record = NULL WHERE id = ?', id);
    return settled;
  }

  private move(id: string, from: ProposalStatus, to: { status: ProposalStatus; who: string; now: number; note: string | null }): boolean {
    return (
      this.rows(
        'UPDATE proposals SET status = ?, decided = ?, decided_by = ?, note = ? WHERE id = ? AND status = ? RETURNING id',
        to.status,
        to.now,
        to.who,
        to.note,
        id,
        from,
      ).length === 1
    );
  }

  // Activity log

  addAudit(at: number, who: string, action: string, detail: string | null): void {
    this.sql.exec('INSERT INTO audit(at, who, action, detail) VALUES(?, ?, ?, ?)', at, who, action, detail);
    this.sql.exec('DELETE FROM audit WHERE id <= (SELECT max(id) FROM audit) - 5000');
  }

  audit(limit: number): AuditRow[] {
    return this.rows<AuditRow>('SELECT at, who, action, detail FROM audit ORDER BY id DESC LIMIT ?', limit);
  }
}

/** The same methods, called across the Durable Object boundary. */
export type Vault = {
  [K in keyof VaultStore]: (...args: Parameters<VaultStore[K]>) => Promise<ReturnType<VaultStore[K]>>;
};
