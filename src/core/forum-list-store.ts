/** The Store's stored forum discussion lists (migrations/0022_forum_lists.sql; services/forum-lists.ts uses them). */

/** One forum's discussion list as the view page showed it, with what decides whether it is still good. */
export interface StoredForumList {
  /** The forum activity. */
  forumCmid: number;
  /** The course overview's discussion count when the list was read. */
  numDiscussions: number;
  /** The list holds every discussion of the forum. */
  complete: boolean;
  /** The discussions as the web channel answers mod_forum_get_forum_discussions (opaque to the store). */
  rows: readonly unknown[];
  /** Epoch ms. */
  fetchedAt: number;
}

/**
 * Worker only: the local entry has none (every call is then answered live). Callers treat a missing method and a
 * failing one alike: the stored list is only an optimisation.
 */
export interface ForumListMethods {
  /** The stored lists of the given forums (one query); forums without one are left out. */
  getForumLists?(userId: number, cmids: readonly number[]): Promise<StoredForumList[]>;
  /** Inserts or replaces the lists (one statement per 15 lists). */
  putForumLists?(userId: number, lists: readonly StoredForumList[]): Promise<void>;
  /** Deletes the user's list of one forum, or of every forum without `cmid`. */
  dropForumLists?(userId: number, cmid?: number): Promise<void>;
}
