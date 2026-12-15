import { useMemo, useRef } from 'react';
import { SocialPost } from '../types/index.ts';

export interface StableOrderSnapshot {
  key: string;
  orderedIds: string[];
  postsById: Record<string, SocialPost>;
}

export interface ReconcileStableOrderOptions {
  currentUserId?: string;
  currentUsername?: string;
  now?: number;
  cacheScope?: string;
}

const stableOrderCache = new Map<string, StableOrderSnapshot>();

export function clearStablePostOrderCache(cacheScope?: string): void {
  if (cacheScope) {
    stableOrderCache.delete(cacheScope);
  } else {
    stableOrderCache.clear();
  }
}

function isOwnRecentPost(
  post: SocialPost,
  currentUserId?: string,
  currentUsername?: string,
  now = Date.now()
): boolean {
  if (now - (post.createdTimestamp || 0) > 60_000) return false;
  const myLower = (currentUsername || '').trim().toLowerCase();
  if (currentUserId && post.authorUserId === currentUserId) return true;
  if (myLower && (post.authorUsername || '').trim().toLowerCase() === myLower) return true;
  return false;
}

/**
 * Pure reconciliation helper that locks post order for an active feed session
 * so liking, bookmarking, voting, or commenting never causes a post to jump
 * or vanish from the user's current viewport.
 */
export function reconcileStablePostOrder(
  prevSnapshot: StableOrderSnapshot | null,
  resetKey: string,
  candidatePosts: SocialPost[],
  sortFn: (posts: SocialPost[]) => SocialPost[],
  options: ReconcileStableOrderOptions = {}
): { posts: SocialPost[]; snapshot: StableOrderSnapshot } {
  const now = options.now ?? Date.now();
  const nextById = new Map<string, SocialPost>();
  for (const post of candidatePosts) {
    nextById.set(post.id, post);
  }

  // Full re-rank when resetKey changes (tab switch, filter change, search change, explicit refresh)
  // or when initializing from an empty snapshot.
  if (!prevSnapshot || prevSnapshot.key !== resetKey || prevSnapshot.orderedIds.length === 0) {
    const ranked = candidatePosts.length > 0 ? sortFn([...candidatePosts]) : [];
    const postsById: Record<string, SocialPost> = {};
    for (const p of ranked) postsById[p.id] = p;
    return {
      posts: ranked,
      snapshot: {
        key: resetKey,
        orderedIds: ranked.map((p) => p.id),
        postsById,
      },
    };
  }

  const usedNewIds = new Set<string>();
  const resolvedIds: string[] = [];

  for (const prevId of prevSnapshot.orderedIds) {
    if (nextById.has(prevId)) {
      resolvedIds.push(prevId);
      usedNewIds.add(prevId);
      continue;
    }

    // Handle optimistic temp ID -> persisted database UUID swap in-place
    const prevPost = prevSnapshot.postsById[prevId];
    if (prevPost) {
      const swapped = candidatePosts.find(
        (cand) =>
          !usedNewIds.has(cand.id) &&
          !prevSnapshot.postsById[cand.id] &&
          cand.content === prevPost.content &&
          cand.authorUsername === prevPost.authorUsername &&
          Math.abs((cand.createdTimestamp || 0) - (prevPost.createdTimestamp || 0)) < 20_000
      );
      if (swapped) {
        resolvedIds.push(swapped.id);
        usedNewIds.add(swapped.id);
      }
    }
  }

  const unseenPosts = candidatePosts.filter((p) => !usedNewIds.has(p.id));

  const ownNewPosts: SocialPost[] = [];
  const otherNewPosts: SocialPost[] = [];
  for (const post of unseenPosts) {
    if (isOwnRecentPost(post, options.currentUserId, options.currentUsername, now)) {
      ownNewPosts.push(post);
    } else {
      otherNewPosts.push(post);
    }
  }

  const orderedExisting = resolvedIds
    .map((id) => nextById.get(id))
    .filter((p): p is SocialPost => Boolean(p));

  let finalPosts = orderedExisting;

  // Newly published posts by the current user appear immediately right below pinned posts
  if (ownNewPosts.length > 0) {
    const sortedOwn = [...ownNewPosts].sort(
      (a, b) => (b.createdTimestamp || 0) - (a.createdTimestamp || 0)
    );
    const firstNonPinnedIndex = finalPosts.findIndex((p) => !p.isPinned);
    const insertAt = firstNonPinnedIndex === -1 ? finalPosts.length : firstNonPinnedIndex;
    finalPosts = [
      ...finalPosts.slice(0, insertAt),
      ...sortedOwn,
      ...finalPosts.slice(insertAt),
    ];
  }

  // Any other newly hydrated/arrived posts append at the bottom so nothing above shifts
  if (otherNewPosts.length > 0) {
    const sortedOther = sortFn([...otherNewPosts]);
    finalPosts = [...finalPosts, ...sortedOther];
  }

  const postsById: Record<string, SocialPost> = {};
  for (const p of finalPosts) postsById[p.id] = p;

  return {
    posts: finalPosts,
    snapshot: {
      key: resetKey,
      orderedIds: finalPosts.map((p) => p.id),
      postsById,
    },
  };
}

export function reconcileCachedPostOrder(
  cacheScope: string | undefined,
  fallbackSnapshot: StableOrderSnapshot | null,
  resetKey: string,
  candidatePosts: SocialPost[],
  sortFn: (posts: SocialPost[]) => SocialPost[],
  options: ReconcileStableOrderOptions = {}
): { posts: SocialPost[]; snapshot: StableOrderSnapshot } {
  const prevSnapshot = cacheScope
    ? (stableOrderCache.get(cacheScope) ?? fallbackSnapshot)
    : fallbackSnapshot;

  const result = reconcileStablePostOrder(
    prevSnapshot,
    resetKey,
    candidatePosts,
    sortFn,
    options
  );
  if (cacheScope) {
    stableOrderCache.set(cacheScope, result.snapshot);
  }
  return result;
}

/**
 * Locks post ranking order for the active view/tab/filter so in-feed engagement
 * (liking, bookmarking, voting, commenting) updates counts in place without
 * re-sorting and teleporting posts out of the user's viewport.
 */
export function useStablePostOrder(
  candidatePosts: SocialPost[],
  resetKey: string,
  sortFn: (posts: SocialPost[]) => SocialPost[],
  options: ReconcileStableOrderOptions = {}
): SocialPost[] {
  const snapshotRef = useRef<StableOrderSnapshot | null>(null);
  const sortFnRef = useRef(sortFn);
  sortFnRef.current = sortFn;

  const { currentUserId, currentUsername, cacheScope } = options;

  return useMemo(() => {
    const { posts, snapshot } = reconcileCachedPostOrder(
      cacheScope,
      snapshotRef.current,
      resetKey,
      candidatePosts,
      sortFnRef.current,
      { currentUserId, currentUsername }
    );
    snapshotRef.current = snapshot;
    return posts;
  }, [candidatePosts, resetKey, currentUserId, currentUsername, cacheScope]);
}
