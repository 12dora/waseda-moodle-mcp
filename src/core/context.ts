/**
 * Cross-module interfaces. Services depend ONLY on these; the Worker (D1) and the local stdio entry
 * (memory) provide implementations.
 */

import type { DueCacheMethods } from './due-cache-store';
import type { ForumListMethods } from './forum-list-store';
import type { MailAccessMethods } from './mail/access';
import type { WebSession } from './moodle/web/types';
import type {
  ActionKind,
  ActionStatus,
  Approval,
  ConnectVia,
  DueMark,
  InferredSchedule,
  Scope,
  UploadedDraftFile,
  UserSettings,
} from './types';
import type { FailureClass } from './usage';

// ------------------------------------------------------------------ Moodle client

export interface DraftUploadResult {
  itemid: number;
  filename: string;
  filesize: number;
}

/** 'ws': mobile web service (token REST). 'web': the Moodle web session (ajax + pages, emulating the WS answers). */
export type MoodleChannel = 'ws' | 'web';

/**
 * Out-of-band facts a caller already knows; the web service ignores them. Web channel: `cmid` reads one activity
 * instead of a whole course; `messages` asks a discussion list for the first posts' bodies too.
 */
export interface CallHint {
  cmid?: number;
  messages?: boolean;
}

export interface MoodleApi {
  readonly baseUrl: string; // https://wsdmoodle.waseda.jp
  readonly moodleUserId: number;
  /** Calls made so far in this request (budget accounting). */
  readonly callsMade: number;
  /**
   * Requests so far that may have changed Moodle (write calls; on 'web' every form POST, upload and ajax batch with a
   * write), not counting ones Moodle refused for the credential. Grows monotonically; undefined = 0.
   */
  readonly writesSent?: number;
  /** The channel of this client; read it after a call (the first call settles it). */
  readonly channel: MoodleChannel;
  /** The web channel's session (pages, forms, ajax; charged to this client's budget); undefined on 'ws'. */
  readonly web?: WebSession;
  /**
   * One Moodle web-service function, by name and parameters (web channel: emulated, same answer shape for the fields
   * this codebase reads). Read functions are memoised per request by (fn, params). Throws MoodleError /
   * NeedsReconnect / MoodleUnavailable / BudgetExceeded.
   */
  call<T = unknown>(fn: string, params?: Record<string, unknown>, hint?: CallHint): Promise<T>;
  /** GET a Moodle file URL (pluginfile or webservice/pluginfile) with the channel's credential. Streams. */
  fetchFile(fileUrl: string, init?: { method?: 'GET' | 'HEAD'; range?: string }): Promise<Response>;
  /**
   * Stream one file into the user's draft area (ws: webservice/upload.php; web: the upload repository, which needs the
   * activity the draft is for: pass `hint.cmid`). itemId 0 = new draft.
   */
  uploadToDraft(
    file: { name: string; body: ReadableStream<Uint8Array> | Uint8Array; size: number; mime?: string | null },
    itemId: number,
    hint?: CallHint,
  ): Promise<DraftUploadResult>;
}

// ------------------------------------------------------------------ Waseda mailbox client (Gmail REST)

/** Query values of a Gmail REST call; arrays repeat the parameter (metadataHeaders=From&metadataHeaders=To). */
export type MailQuery = Record<string, string | number | boolean | readonly string[] | undefined>;

/**
 * The user's Waseda mailbox (Google Workspace Gmail) through the Gmail REST API, `/gmail/v1/users/me/<path>`.
 * Access tokens come from the stored refresh token (cached per isolate until shortly before they expire).
 * Throws MailNeedsReconnect (connection revoked / expired), MailUnavailable (network, timeout, 5xx), RateLimited (429),
 * NotFound (404), Forbidden (403, e.g. a scope that was not granted), InvalidInput (other 4xx), BudgetExceeded.
 */
export interface MailApi {
  /** The connected address, e.g. taro@akane.waseda.jp. */
  readonly address: string;
  /** gmail.send was granted. */
  readonly canSend: boolean;
  /** Gmail calls made so far in this request (budget accounting; the token refresh counts too). */
  readonly callsMade: number;
  /** GET users/me/<path>, e.g. get('messages', { q: 'in:inbox', maxResults: 10 }) or get(`threads/${id}`). */
  get<T = unknown>(path: string, query?: MailQuery): Promise<T>;
  /** Like get, but the raw body text (large answers such as attachments, parsed by the caller without JSON.parse). */
  getText(path: string, query?: MailQuery): Promise<string>;
  /** POST users/me/<path> with a JSON body, e.g. post('messages/send', { raw, threadId }). Never retried. */
  post<T = unknown>(path: string, body: unknown): Promise<T>;
}

// ------------------------------------------------------------------ persistence rows

export interface UserRow {
  id: number;
  moodleUserId: number;
  fullname: string;
  lang: string;
  settings: UserSettings;
  createdAt: number; // unix ms
  lastSeenAt: number | null;
  /** Course ids of the last interactive scope (set by listSweepUsers only), so the cron can sweep them too. */
  scopeCourseIds?: number[];
}

/** One user's Moodle connection: the web session, the app token (mobile web service), or both. */
export interface CredentialRow {
  userId: number;
  tokenEnc: string | null; // AES-GCM, base64url (iv||ciphertext); null = no app token
  privateTokenEnc: string | null;
  tokenHash: string | null; // sha256 hex of the token; detects "same token" on reconnect
  tokenHint: string | null; // last 4 chars
  status: 'active' | 'invalid'; // invalid = no channel is left
  connectedVia: ConnectVia;
  connectedAt: number;
  lastOkAt: number | null;
  lastError: string | null;
  // Moodle web session (services/credential-renewal). Always read back (null = none); putCredential leaves these
  // columns alone, only the patch methods change them.
  sessionEnc?: string | null; // MoodleSession cookie ("name=value"), encrypted like the token
  sesskeyEnc?: string | null; // the session's sesskey, encrypted; null = read from a page when first needed
  sessionOkAt?: number | null; // Moodle last answered through the session
  sessionTriedAt?: number | null; // a keepalive attempt with it last failed (not ended: unreachable, odd answer)
  renewedAt?: number | null; // a new token was last stored automatically
  autologinAt?: number | null; // last attempt to open a session with the private token
  busyUntil?: number | null; // a session request ran out of time: it counts as busy until then (MoodleBusy)
  sessionUsedAt?: number | null; // a console / MCP request last used the session (stamped at most once a minute)
  busyProbeAt?: number | null; // a request waiting out the busy mark last claimed the one check of the session
}

/** Credential fields a patch may change: all but the owner (a reconnect also sets the connection's origin). */
export type CredentialPatch = Partial<Omit<CredentialRow, 'userId'>>;

/** The stored state a conditional credential update requires; each given field must still hold this value. */
export interface CredentialExpect {
  tokenHash?: string | null; // null = no token
  sessionEnc?: string | null; // the encrypted cookie as read (null = no session)
  autologinAt?: number | null;
  busyUntil?: number | null;
  busyProbeAt?: number | null;
}

/** A credential whose web session the keepalive should visit, with its owner. */
export interface RenewalCandidate {
  user: UserRow;
  credential: CredentialRow;
}

/** A user's Waseda mailbox connection (optional, one per user; services/mail). */
export interface MailCredentialRow {
  userId: number;
  address: string;
  /** Google account id (id_token `sub`); null for a row stored without it (the address then identifies the account). */
  googleSub: string | null;
  /** Google refresh token, encrypted like CredentialRow.tokenEnc; null once revoked (the row only explains why). */
  refreshEnc: string | null;
  /** Granted Google scopes. */
  scopes: string[];
  status: 'active' | 'invalid';
  connectedAt: number;
  /** Last mail tool call that reached Gmail (idle cleanup); null = not used since connecting. */
  lastUsedAt: number | null;
  /** Why the connection stopped working (shown in the console); null while active. */
  lastError: string | null;
  /** The idle cleanup's last failed attempt to end it (such rows go behind the others); null = none. */
  idleTriedAt: number | null;
}

export type MailCredentialPatch = Partial<
  Pick<MailCredentialRow, 'refreshEnc' | 'status' | 'lastUsedAt' | 'lastError' | 'idleTriedAt'>
>;

export interface SessionRow {
  idHash: string; // sha256 hex of the cookie value
  userId: number;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
  userAgent: string | null;
}

export interface ApiKeyRow {
  id: string; // "key_<rand>"
  userId: number;
  name: string;
  prefix: string; // first 8 chars of the secret ("wmm_ab12"), display only
  keyHash: string; // sha256 hex of the full secret
  scopes: Scope[];
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export interface ActionRow {
  id: string; // "act_<rand>"
  userId: number;
  kind: ActionKind;
  status: ActionStatus;
  approval: Approval;
  title: string;
  details: string[];
  warnings: string[];
  payload: Record<string, unknown>; // kind-specific execution data (see services/actions.ts)
  /** What the action writes to (services/actions/target.ts); null = cannot conflict with other actions. */
  target: string | null;
  source: string;
  createdAt: number;
  expiresAt: number;
  executedAt: number | null;
  result: string | null;
  error: string | null;
}

export interface UploadDraftRow {
  id: string; // "upl_<rand>"
  userId: number;
  cmid: number;
  draftItemId: number;
  files: UploadedDraftFile[];
  totalBytes: number;
  createdAt: number;
  expiresAt: number;
}

export interface CourseSnapshotRow {
  userId: number;
  courseId: number;
  json: string; // compact CourseSnapshot JSON (services/sweep)
  fetchedAt: number; // last full core_course_get_contents
  checkedAt: number; // last update check (core_course_get_updates_since) or fetch
}

/** One part of a stored course list: its JSON and when Moodle answered it (epoch ms). */
export interface CourseListPart {
  json: string;
  at: number;
}

/** A user's stored course list (services/course-list.ts, migration 0020); a part is null until first stored. */
export interface CourseListRow {
  courses: string | null; // JSON: the timeline courses, trimmed to the fields the scope reads
  coursesAt: number | null;
  access: string | null; // JSON: [[courseId, lastaccess unix s], …]
  accessAt: number | null;
}

export interface AuditRow {
  id?: number;
  userId: number;
  at: number;
  actor: string; // "mcp:<source>" | "console" | "extension" | "system"
  action: string; // e.g. "connect", "tool:get_due_items", "action:execute", "apikey:create"
  detail: Record<string, unknown> | null; // never tokens or file bytes
}

/** A user's secret calendar feed (§17.2); the token itself is never stored, only its SHA-256. */
export interface CalendarFeedInfo {
  userId: number;
  createdAt: number;
  lastFetchAt: number | null;
  cacheAt: number | null; // when cacheIcs was rendered
}

export interface CalendarFeedRow extends CalendarFeedInfo {
  cacheIcs: string | null;
}

/** Persistence; the mail access approvals are declared in core/mail/access.ts. */
export interface Store extends MailAccessMethods, ForumListMethods, DueCacheMethods {
  // users
  getUser(id: number): Promise<UserRow | null>;
  getUserByMoodleId(moodleUserId: number): Promise<UserRow | null>;
  /** Insert or update fullname/lang; returns the row. */
  upsertUser(input: { moodleUserId: number; fullname: string; lang: string }): Promise<UserRow>;
  updateSettings(userId: number, settings: UserSettings): Promise<void>;
  touchUser(userId: number, at: number): Promise<void>;
  /** Deletes the user and every dependent row (credentials, sessions, keys, actions, uploads, index, audit). */
  deleteUser(userId: number): Promise<void>;

  // Moodle credential (one per user)
  getCredential(userId: number): Promise<CredentialRow | null>;
  putCredential(row: CredentialRow): Promise<void>;
  updateCredentialStatus(userId: number, patch: CredentialPatch): Promise<void>;
  /** Compare-and-set: applies `patch` only while the stored credential matches `expect`; returns whether it did. */
  updateCredentialIf(userId: number, expect: CredentialExpect, patch: CredentialPatch): Promise<boolean>;
  /**
   * The session keepalive's candidates: credentials with a web session last visited (confirmed, or tried without
   * success) at or before `visitedBefore`, most idle first (so failing sessions rotate behind the others).
   */
  listRenewalCandidates(opts: { visitedBefore: number; limit: number }): Promise<RenewalCandidate[]>;

  // Waseda mailbox connection (Worker only; the local entry throws)
  getMailCredential(userId: number): Promise<MailCredentialRow | null>;
  /** Insert or replace the user's connection (a reconnect replaces every field). */
  putMailCredential(row: MailCredentialRow): Promise<void>;
  updateMailCredential(userId: number, patch: MailCredentialPatch): Promise<void>;
  /**
   * Compare-and-set (like updateCredentialIf): applies `patch` only while the row still holds `expect.refreshEnc`, so a
   * request or run that used an older token never touches a newer connection. Returns whether it did.
   */
  updateMailCredentialIf(
    userId: number,
    expect: Pick<MailCredentialRow, 'refreshEnc'>,
    patch: MailCredentialPatch,
  ): Promise<boolean>;
  /** false when the user had none. */
  deleteMailCredential(userId: number): Promise<boolean>;
  /**
   * Active connections whose last use (or, never used, their connection) is at or before `before`. Rows never tried
   * (or tried longest ago) by the idle cleanup first, then oldest use first. The idle cleanup revokes them.
   */
  listIdleMailCredentials(before: number, limit: number): Promise<MailCredentialRow[]>;
  /** Mail slots ever taken (they are never given back, see migrations/0012_mail.sql). */
  countMailSlots(): Promise<number>;
  hasMailSlot(moodleUserId: number): Promise<boolean>;
  /**
   * Takes a slot for the Moodle user in one statement (no race between two users and the last slot): a new slot only
   * while fewer than `limit` are taken (null = no limit); a user's existing slot is kept as is. Returns whether the
   * user holds a slot now.
   */
  takeMailSlot(moodleUserId: number, at: number, limit: number | null): Promise<boolean>;

  // console sessions
  createSession(row: SessionRow): Promise<void>;
  getSession(idHash: string): Promise<SessionRow | null>;
  touchSession(idHash: string, at: number, expiresAt: number): Promise<void>;
  deleteSession(idHash: string): Promise<void>;
  deleteUserSessions(userId: number): Promise<void>;

  // API keys
  createApiKey(row: ApiKeyRow): Promise<void>;
  listApiKeys(userId: number): Promise<ApiKeyRow[]>; // newest first, includes revoked
  getApiKeyByHash(keyHash: string): Promise<ApiKeyRow | null>;
  revokeApiKey(userId: number, id: string, at: number): Promise<boolean>;
  touchApiKey(id: string, at: number): Promise<void>;

  // write actions
  createAction(row: ActionRow): Promise<void>;
  getAction(id: string): Promise<ActionRow | null>;
  /**
   * Atomically move a pending, unexpired action owned by userId to 'executing'. Returns true only for the single
   * caller that won the claim (D1: UPDATE … WHERE status='pending' AND expires_at > now, changes === 1). An action
   * with a target is not claimed while another action of the user with that target blocks it (target.ts blocksClaim:
   * one is executing, or one was executed at or after this one was created); in D1 that check is part of the same
   * UPDATE, so two rival actions can never both be claimed.
   */
  claimAction(id: string, userId: number, now: number): Promise<boolean>;
  /**
   * Atomically moves the user's pending, unexpired actions of `target` that another action of that target ran since
   * (target.ts supersedableIds) to 'superseded' with result SUPERSEDED_RESULT, each counted once in the funnel.
   * Returns the ids it moved.
   */
  supersedeActions(userId: number, target: string, now: number): Promise<string[]>;
  /**
   * A patch with a status applies only while the action is in ACTION_STATUS_FROM[status] (atomically); one without
   * just sets its fields. Returns whether the row changed: false = another request moved the action first.
   */
  updateAction(
    id: string,
    patch: Partial<Pick<ActionRow, 'status' | 'executedAt' | 'result' | 'error'>>,
  ): Promise<boolean>;
  listActions(
    userId: number,
    opts: { status?: ActionStatus; target?: string; limit: number; before?: number },
  ): Promise<ActionRow[]>;

  // upload drafts (signed upload links)
  createUploadDraft(row: UploadDraftRow): Promise<void>;
  getUploadDraft(id: string): Promise<UploadDraftRow | null>;
  appendUploadedFile(id: string, file: UploadedDraftFile): Promise<void>;
  /**
   * Atomically retire an upload link (expires_at = now) so no further file can reach its draft. Returns true only for
   * the single caller that consumed a still-valid draft.
   */
  consumeUploadDraft(id: string): Promise<boolean>;

  // course content snapshots (sweep + search)
  getCourseSnapshots(userId: number): Promise<CourseSnapshotRow[]>;
  putCourseSnapshot(row: CourseSnapshotRow): Promise<void>;
  touchCourseSnapshot(userId: number, courseId: number, checkedAt: number): Promise<void>;
  // public syllabus cache (global, keyed by Moodle course idnumber; json = SyllabusInfo or "null" for "no syllabus")
  getSyllabusCache(idnumbers: string[]): Promise<Map<string, { json: string; fetchedAt: number }>>;
  putSyllabusCache(idnumber: string, json: string, fetchedAt: number): Promise<void>;
  /**
   * Users with an active credential, for the scheduled sweep (never swept first, then least recently swept). `quiet`
   * leaves out users served by the web session while it is busy at `now` or was used by a request after `usedAfter`.
   */
  listSweepUsers(limit: number, quiet?: { now: number; usedAfter: number }): Promise<UserRow[]>;
  /** Stamps the user's last scheduled-sweep attempt (also after a failure or with an empty scope). */
  markSwept(userId: number, at: number): Promise<void>;
  /** Remembers the course ids an interactive call resolved as the scope; writes only when the list changed. */
  setScopeCourseIds(userId: number, ids: readonly number[]): Promise<void>;
  // the enrolled-course list copy (services/course-list.ts): one row per user, deleted on connect
  getCourseList(userId: number): Promise<CourseListRow | null>;
  /** Stores the given parts; a part left out keeps its stored value. */
  putCourseList(userId: number, parts: { courses?: CourseListPart; access?: CourseListPart }): Promise<void>;
  deleteCourseList(userId: number): Promise<void>;
  // class times inferred from Moodle attendance sessions (per user; an entry with no slots means "looked, found none")
  getInferredSchedules(userId: number): Promise<Map<number, InferredSchedule>>;
  putInferredSchedules(userId: number, schedules: ReadonlyMap<number, InferredSchedule>): Promise<void>;
  // manual due marks (services/due-marks; the Worker store's writes also drop the user's console copies)
  listDueMarks(userId: number): Promise<DueMark[]>;
  /** Inserts or replaces the mark of its key; beyond MAX_DUE_MARKS the user's oldest marks are dropped. */
  putDueMark(userId: number, mark: DueMark): Promise<void>;
  /** false when there was no such mark. */
  deleteDueMark(userId: number, key: string): Promise<boolean>;

  // secret ICS calendar feed (Worker only; the local entry throws)
  getCalendarFeed(userId: number): Promise<CalendarFeedInfo | null>;
  /** By the SHA-256 of the URL token; includes the cached feed. null = unknown or revoked. */
  getCalendarFeedByHash(tokenHash: string): Promise<CalendarFeedRow | null>;
  /** Creates the user's feed or rotates its token (the old URL stops working; fetch time and cache are reset). */
  replaceCalendarFeed(userId: number, feed: { tokenHash: string; createdAt: number }): Promise<void>;
  /** Revokes the feed; false when the user had none. */
  deleteCalendarFeed(userId: number): Promise<boolean>;
  /** Stamps a fetch; with `ics` it also replaces the cached feed (cacheAt = at). */
  recordCalendarFetch(userId: number, fetch: { at: number; ics?: string }): Promise<void>;

  // audit log
  audit(row: AuditRow): Promise<void>;
  listAudit(userId: number, opts: { limit: number; before?: number }): Promise<AuditRow[]>;
}

// ------------------------------------------------------------------ signing / crypto

export interface Signer {
  /** HMAC-signed, url-safe ticket "<b64url(json)>.<b64url(sig)>" with an `exp` (unix sec) inside. */
  sign(payload: Record<string, unknown>, ttlSec: number): Promise<string>;
  /** Returns the payload or null when malformed, tampered or expired. */
  verify<T extends Record<string, unknown>>(ticket: string): Promise<T | null>;
}

// ------------------------------------------------------------------ per-request service context

/** Aggregate usage counters, Worker `/mcp` requests only (stdio and the console never set it). Fire-and-forget. */
export interface UsageRecorder {
  toolCall(call: ToolCallStat): void;
}

/** One tool invocation as the statistics see it. */
interface ToolCallStat {
  tool: string;
  /** Wall time of the handler. */
  ms: number;
  /** null = succeeded. */
  failure: FailureClass | null;
}

export interface ServiceContext {
  user: UserRow;
  store: Store;
  signer: Signer;
  /** Lazily builds a budgeted client from the stored credential (see MoodleApi.channel). Throws NeedsReconnect. */
  moodle(): Promise<MoodleApi>;
  /**
   * The Waseda mailbox client; undefined when the user has no stored mail connection (or mail is not configured, or
   * stdio mode, or the context does not serve mail: only `/mcp` and the console's action approval build it). Lazily
   * built once per request; throws MailNeedsReconnect when the stored connection no longer works.
   */
  mail?: () => Promise<MailApi>;
  publicUrl: string; // e.g. https://wasemoodle.example.com (no trailing slash); '' in stdio mode
  mode: 'worker' | 'stdio';
  scopes: Scope[];
  /** Public syllabus term lookup (WMM / SYLLABUS_LOOKUP kill switch); undefined = on. */
  syllabusLookup?: boolean;
  source: string; // display label of the caller: OAuth client name, "API key: <name>", "Console", "Local"
  /** Counts MCP tool calls in the operator statistics; undefined = not counted. */
  usage?: UsageRecorder;
  /** Defer work past the response (Workers ctx.waitUntil; stdio runs it immediately). */
  defer(p: Promise<unknown>): void;
}
