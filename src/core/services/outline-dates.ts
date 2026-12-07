/**
 * Date keys of the course outline (get_course), shared by the live read (courses.ts) and the stored snapshot
 * (sweep/snapshot.ts keeps them when they differ from its own keys), so both render the same.
 */

import type { RawDate } from '../moodle/raw-course';

/** Moodle `dataid` -> stable key; unknown ids stay verbatim. */
const DATE_KEYS: Record<string, string> = {
  duedate: 'due',
  allowsubmissionsfromdate: 'opens',
  cutoffdate: 'cutoff',
  gradingduedate: 'gradingDue',
  timeopen: 'opens',
  timeclose: 'closes',
};

function dateKeyFromLabel(label: string): string | null {
  const l = label.toLowerCase();
  if (/cut-?off/.test(l)) return 'cutoff';
  if (/due|期限|締切|締め切り/.test(l)) return 'due';
  if (/clos|終了/.test(l)) return 'closes';
  if (/open|開始/.test(l)) return 'opens';
  return null;
}

/** The outline's dates by key, unix seconds (unset timestamps skipped; a repeated key gets the date's position). */
export function outlineDateStamps(raw: RawDate[] | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  let i = 0;
  for (const d of raw ?? []) {
    i++;
    if (!d.timestamp) continue;
    let key = d.dataid ? (DATE_KEYS[d.dataid] ?? d.dataid) : (dateKeyFromLabel(d.label ?? '') ?? `date${i}`);
    if (key in out) key = `${key}${i}`;
    out[key] = d.timestamp;
  }
  return out;
}
