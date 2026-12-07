/** D1 implementation of the core Store, assembled from per-table-group modules (src/worker/store/*). */

import type { Store } from '../core/context';
import type { DueCacheMethods } from '../core/due-cache-store';
import type { ForumListMethods } from '../core/forum-list-store';
import { actionMethods, uploadMethods } from './store/actions';
import { calendarMethods } from './store/calendar';
import { type ConsoleCacheMethods, consoleCacheMethods } from './store/console-cache';
import { courseListMethods } from './store/course-lists';
import { dueCacheMethods } from './store/due-cache';
import { dueMarkMethods } from './store/due-marks';
import { type EphemeralMethods, ephemeralMethods } from './store/ephemeral';
import { forumListMethods } from './store/forum-lists';
import { type HandoffMethods, handoffMethods } from './store/handoffs';
import { inferredMethods } from './store/inferred';
import { logMethods, purgeExpired } from './store/logs';
import { mailMethods } from './store/mail';
import { mailAccessMethods } from './store/mail-access';
import { apiKeyMethods, sessionMethods } from './store/sessions';
import { type SiteMethods, siteMethods } from './store/site';
import { snapshotMethods } from './store/snapshots';
import { type UsageMethods, usageMethods } from './store/usage';
import { type UsageReportMethods, usageReportMethods } from './store/usage-report';
import { userMethods } from './store/users';

type SessionMethods = ReturnType<typeof sessionMethods>;

/**
 * The core Store plus the Worker-only extras (single-query session lookup, hand-off codes, pending OAuth requests, rate
 * limits, usage counters, site state, the console's answer copies, retention sweep).
 */
export interface D1Store
  extends Store,
    HandoffMethods,
    EphemeralMethods,
    UsageMethods,
    UsageReportMethods,
    SiteMethods,
    ConsoleCacheMethods {
  getSessionWithUser: SessionMethods['getSessionWithUser'];
  // the D1 store always has the stored forum lists (Store leaves them optional for the local entry)
  getForumLists: Required<ForumListMethods>['getForumLists'];
  putForumLists: Required<ForumListMethods>['putForumLists'];
  dropForumLists: Required<ForumListMethods>['dropForumLists'];
  // and the stored due-list reads (statuses, announcement mentions)
  getDueStatuses: Required<DueCacheMethods>['getDueStatuses'];
  putDueStatuses: Required<DueCacheMethods>['putDueStatuses'];
  invalidateDueStatus: Required<DueCacheMethods>['invalidateDueStatus'];
  getAnnouncements: Required<DueCacheMethods>['getAnnouncements'];
  putAnnouncements: Required<DueCacheMethods>['putAnnouncements'];
  /** Retention sweep of one purge group (index modulo the group count), or of all groups when none is given. */
  purgeExpired(now: number, group?: number): Promise<Record<string, number>>;
}

export function createD1Store(db: D1Database): D1Store {
  return {
    ...userMethods(db),
    ...sessionMethods(db),
    ...apiKeyMethods(db),
    ...actionMethods(db),
    ...uploadMethods(db),
    ...snapshotMethods(db),
    ...courseListMethods(db),
    ...inferredMethods(db),
    ...dueMarkMethods(db),
    ...forumListMethods(db),
    ...dueCacheMethods(db),
    ...calendarMethods(db),
    ...mailMethods(db),
    ...mailAccessMethods(db),
    ...logMethods(db),
    ...handoffMethods(db),
    ...ephemeralMethods(db),
    ...usageMethods(db),
    ...usageReportMethods(db),
    ...siteMethods(db),
    ...consoleCacheMethods(db),
    purgeExpired: (now, group) => purgeExpired(db, now, group),
  };
}
