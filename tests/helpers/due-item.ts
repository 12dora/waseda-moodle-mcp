import { withKey } from '../../src/core/services/due-key';
import type { DueItem } from '../../src/core/types';

/** A plain upcoming assignment due item (key derived as the services do); `patch` overrides any field. */
export function dueItem(patch: Partial<DueItem> = {}): DueItem {
  return withKey({
    kind: 'assign',
    courseId: 101,
    courseName: 'Finance & Accounting',
    cmid: 5001,
    name: 'Report 3',
    opensAt: null,
    dueAt: '2026-10-15T23:59:00+09:00',
    midnightDue: false,
    overdue: false,
    closed: false,
    notOpenYet: false,
    url: 'https://moodle.example.edu/mod/assign/view.php?id=5001',
    action: null,
    source: 'calendar',
    evidence: null,
    sourceUrl: null,
    isNew: false,
    submission: null,
    mark: null,
    ...patch,
  });
}
