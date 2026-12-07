import * as z from 'zod';
import { setDueMark } from '../../services/due-marks';
import { dueMarkOut } from '../schemas/courses';
import { defineTool, LOCAL_SETTING_HINTS } from './define';

const STATE_TEXT = {
  done: 'Marked done: it now counts as submitted (not overdue, not in the calendar feed).',
  not_mine: 'Marked not mine: hidden from the due list, the counts and the calendar feed.',
  clear: 'Mark cleared: the item is listed as Moodle shows it again.',
} as const;

const markDueItemTool = defineTool({
  name: 'mark_due_item',
  title: 'Mark due item',
  description:
    "Marks one item of get_due_items as done or as not the user's, or clears the mark. Use it only when the user says so " +
    '(e.g. "I handed that in on paper", "that deadline is for another class"); never guess. ' +
    'Moodle submissions, quiz attempts, questionnaire answers and forum posts are already detected automatically. ' +
    'item_key: the key printed at the end of the line when shown (tx:…), otherwise cm:<cmid>. Saved by this server only; nothing in Moodle changes.',
  annotations: LOCAL_SETTING_HINTS,
  input: z.object({
    item_key: z
      .string()
      .min(4)
      .max(20)
      .describe('The key printed at the end of the line when shown (tx:…), otherwise cm:<cmid>.'),
    state: z
      .enum(['done', 'not_mine', 'clear'])
      .describe("'done' = counts as submitted; 'not_mine' = hide it; 'clear' = remove the mark."),
  }),
  output: dueMarkOut,
  async run(ctx, a) {
    const saved = await setDueMark(
      ctx,
      { key: a.item_key, state: a.state === 'clear' ? null : a.state },
      `mcp:${ctx.source}`,
    );
    return { text: `${STATE_TEXT[a.state]} (key ${saved.key})`, data: saved };
  },
});

export const dueMarkTools = [markDueItemTool];
