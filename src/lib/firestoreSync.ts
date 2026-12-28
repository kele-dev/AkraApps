import type { Post, ReadingGoal, ReadingProgress } from '../types';

export const FIRESTORE_QUERY_LIMITS = {
  books: 200,
  users: 200,
  progress: 200,
  goals: 50,
  posts: 200,
  stories: 100,
  shelves: 100,
  buddyReads: 100,
  buddyMessages: 200,
  notifications: 100,
} as const;

export function canDeletePost(
  post: Pick<Post, 'userId'> | undefined | null,
  currentUserId: string
): boolean {
  if (!post || !currentUserId || currentUserId === 'guest') {
    return false;
  }
  return post.userId === currentUserId;
}

export function filterOwnedRecordsForSync<
  TProgress extends Pick<ReadingProgress, 'userId'>,
  TGoal extends Pick<ReadingGoal, 'userId'>,
  TPost extends Pick<Post, 'userId'>,
  TStory extends { userId: string } = { userId: string },
  TShelf extends { userId: string } = { userId: string },
  TBuddyRead extends { userIds: string[] } = { userIds: string[] },
  TBuddyMsg extends { userId: string } = { userId: string },
  TNotif extends { userId: string; fromUserId: string } = { userId: string; fromUserId: string }
>(
  currentUserId: string,
  records: {
    readingProgress: TProgress[];
    goals: TGoal[];
    posts: TPost[];
    stories?: TStory[];
    shelves?: TShelf[];
    buddyReads?: TBuddyRead[];
    buddyMessages?: TBuddyMsg[];
    notifications?: TNotif[];
  }
): {
  readingProgress: TProgress[];
  goals: TGoal[];
  posts: TPost[];
  stories: TStory[];
  shelves: TShelf[];
  buddyReads: TBuddyRead[];
  buddyMessages: TBuddyMsg[];
  notifications: TNotif[];
} {
  if (!currentUserId || currentUserId === 'guest') {
    return {
      readingProgress: [],
      goals: [],
      posts: [],
      stories: [],
      shelves: [],
      buddyReads: [],
      buddyMessages: [],
      notifications: [],
    };
  }
  return {
    readingProgress: records.readingProgress.filter((p) => p.userId === currentUserId),
    goals: records.goals.filter((g) => g.userId === currentUserId),
    posts: records.posts.filter((p) => p.userId === currentUserId),
    stories: (records.stories ?? []).filter((s) => s.userId === currentUserId),
    shelves: (records.shelves ?? []).filter((sh) => sh.userId === currentUserId),
    buddyReads: (records.buddyReads ?? []).filter((br) => br.userIds.includes(currentUserId)),
    buddyMessages: (records.buddyMessages ?? []).filter((bm) => bm.userId === currentUserId),
    notifications: (records.notifications ?? []).filter(
      (n) => n.userId === currentUserId || n.fromUserId === currentUserId
    ),
  };
}

export function diffSyncDocs<T>(
  previous: ReadonlyMap<string, string> | undefined,
  docs: Array<{ id: string; data: T }>
): { changed: Array<{ id: string; data: T }>; next: Map<string, string> } {
  const next = new Map<string, string>();
  const changed: Array<{ id: string; data: T }> = [];
  for (const entry of docs) {
    const hash = JSON.stringify(entry.data);
    next.set(entry.id, hash);
    if (previous?.get(entry.id) !== hash) changed.push(entry);
  }
  return { changed, next };
}

// Fetched rows win, except over the current user's own local rows: a local edit
// may not have been written yet.
export function mergeProgressRows(
  prev: ReadingProgress[],
  rows: ReadingProgress[],
  currentUserId: string
): ReadingProgress[] {
  if (rows.length === 0) return prev;
  const byId = new Map(prev.map((row) => [row.id, row]));
  for (const row of rows) {
    if (row.userId === currentUserId && byId.has(row.id)) continue;
    byId.set(row.id, row);
  }
  return [...byId.values()];
}
