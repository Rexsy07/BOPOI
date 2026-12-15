import { expect, test, describe } from 'bun:test';
import {
  reconcileStablePostOrder,
  reconcileCachedPostOrder,
  clearStablePostOrderCache,
} from '../src/hooks/useStablePostOrder.ts';
import { computeAdjustedScrollTop } from '../src/lib/scrollAnchor.ts';
import { SocialPost } from '../src/types/index.ts';

function makePost(id: string, likes: number, createdTimestamp: number, overrides: Partial<SocialPost> = {}): SocialPost {
  return {
    id,
    type: 'post',
    authorName: `User ${id}`,
    authorUsername: `user_${id}`,
    authorAvatar: '',
    isAnonymous: false,
    content: `Post ${id}`,
    createdAt: '1h',
    createdTimestamp,
    likes,
    hasLiked: false,
    commentsCount: 0,
    sharesCount: 0,
    ...overrides,
  };
}

describe('reconcileStablePostOrder', () => {
  const sortByLikes = (posts: SocialPost[]) => [...posts].sort((a, b) => b.likes - a.likes);

  test('keeps liked post in its exact slot instead of climbing the leaderboard', () => {
    const p1 = makePost('p1', 10, 1000);
    const p2 = makePost('p2', 5, 900);
    const p3 = makePost('p3', 2, 800);

    // Initial render ranks p1 -> p2 -> p3
    const first = reconcileStablePostOrder(null, 'for-you|All|all|0', [p1, p2, p3], sortByLikes);
    expect(first.posts.map((p) => p.id)).toEqual(['p1', 'p2', 'p3']);

    // User likes p3 heavily enough that it would outrank p1 and p2
    const p3Liked = { ...p3, likes: 50, hasLiked: true };
    const second = reconcileStablePostOrder(
      first.snapshot,
      'for-you|All|all|0',
      [p1, p2, p3Liked],
      sortByLikes
    );

    expect(second.posts.map((p) => p.id)).toEqual(['p1', 'p2', 'p3']);
    expect(second.posts[2].hasLiked).toBe(true);
    expect(second.posts[2].likes).toBe(50);
  });

  test('re-ranks when resetKey changes (tab switch or manual refresh)', () => {
    const p1 = makePost('p1', 10, 1000);
    const p2 = makePost('p2', 5, 900);
    const p3Liked = makePost('p3', 50, 800, { hasLiked: true });

    const first = reconcileStablePostOrder(null, 'for-you|All|all|0', [p1, p2, p3Liked], sortByLikes);
    // Simulate p3 having been liked after initial render
    const locked = reconcileStablePostOrder(
      {
        ...first.snapshot,
        orderedIds: ['p1', 'p2', 'p3'],
      },
      'for-you|All|all|0',
      [p1, p2, p3Liked],
      sortByLikes
    );
    expect(locked.posts.map((p) => p.id)).toEqual(['p1', 'p2', 'p3']);

    // Switching tab or incrementing refreshNonce re-ranks cleanly
    const refreshed = reconcileStablePostOrder(
      locked.snapshot,
      'for-you|All|all|1',
      [p1, p2, p3Liked],
      sortByLikes
    );
    expect(refreshed.posts.map((p) => p.id)).toEqual(['p3', 'p1', 'p2']);
  });

  test('preserves slot when an optimistic post ID is swapped for a persisted UUID', () => {
    const sortPinnedThenLikes = (posts: SocialPost[]) =>
      [...posts].sort((a, b) => (b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0) || b.likes - a.likes);
    const now = 1_700_000_000_000;
    const pinned = makePost('pinned', 1, now - 10000, { isPinned: true });
    const temp = makePost('post_temp_123', 0, now, {
      authorUsername: 'me',
      content: 'My fresh take',
    });
    const other = makePost('other', 20, now - 5000);

    const first = reconcileStablePostOrder(
      null,
      'for-you|All|all|0',
      [pinned, other],
      sortPinnedThenLikes,
      { currentUsername: 'me', now }
    );

    const withTemp = reconcileStablePostOrder(
      first.snapshot,
      'for-you|All|all|0',
      [pinned, temp, other],
      sortPinnedThenLikes,
      { currentUsername: 'me', now }
    );
    // Own new post inserted right below pinned post
    expect(withTemp.posts.map((p) => p.id)).toEqual(['pinned', 'post_temp_123', 'other']);

    // Optimistic ID replaced with DB UUID
    const persisted = { ...temp, id: '11111111-2222-3333-4444-555555555555' };
    const afterSwap = reconcileStablePostOrder(
      withTemp.snapshot,
      'for-you|All|all|0',
      [pinned, persisted, other],
      sortPinnedThenLikes,
      { currentUsername: 'me', now: now + 500 }
    );
    expect(afterSwap.posts.map((p) => p.id)).toEqual([
      'pinned',
      '11111111-2222-3333-4444-555555555555',
      'other',
    ]);
  });

  test('preserves locked feed order across unmount/remount via cacheScope', () => {
    const scope = 'test-home-unmount-remount';
    clearStablePostOrderCache(scope);

    const p1 = makePost('p1', 10, 1000);
    const p2 = makePost('p2', 5, 900);
    const p3 = makePost('p3', 2, 800);

    // Initial mount of HomeView
    const initial = reconcileCachedPostOrder(
      scope,
      null,
      'for-you|All|all|0',
      [p1, p2, p3],
      sortByLikes
    );
    expect(initial.posts.map((p) => p.id)).toEqual(['p1', 'p2', 'p3']);

    // User opens Post p3, likes & comments in PostDetailView, then goes back to HomeView.
    // HomeView remounts with fallbackSnapshot = null, but same cacheScope & resetKey.
    const p3Engaged = { ...p3, likes: 99, hasLiked: true, commentsCount: 12 };
    const remounted = reconcileCachedPostOrder(
      scope,
      null,
      'for-you|All|all|0',
      [p1, p2, p3Engaged],
      sortByLikes
    );

    expect(remounted.posts.map((p) => p.id)).toEqual(['p1', 'p2', 'p3']);
    expect(remounted.posts[2].likes).toBe(99);
    expect(remounted.posts[2].hasLiked).toBe(true);

    clearStablePostOrderCache(scope);
  });
});

describe('computeAdjustedScrollTop', () => {
  test('compensates when content above the tapped post expands or shrinks on remount', () => {
    // Tapped post was originally 180px from top at scrollY = 1400
    // After remount, GIFs above expanded by +135px, pushing the post to rect.top = 315 at scrollY = 1400
    expect(computeAdjustedScrollTop(1400, 315, 180)).toBe(1535);

    // After remount, content above was 90px shorter, pulling the post up to rect.top = 90 at scrollY = 1400
    expect(computeAdjustedScrollTop(1400, 90, 180)).toBe(1310);

    // Clamps cleanly at 0 if shifted near top of document
    expect(computeAdjustedScrollTop(50, 10, 120)).toBe(0);
  });
});
