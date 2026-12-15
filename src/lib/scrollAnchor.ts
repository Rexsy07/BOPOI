import { ActiveAppView } from '../types/index.ts';

export interface ScrollAnchorData {
  anchorPostId: string;
  anchorOffsetTop: number;
}

export interface ScrollRestoreTarget {
  view: ActiveAppView;
  scrollY: number;
  anchorPostId?: string;
  anchorOffsetTop?: number;
}

let stagedAnchor: {
  anchorPostId: string;
  anchorOffsetTop: number;
  stagedAt: number;
} | null = null;

/**
 * Stage the exact DOM post card the user tapped right before calling setActiveView,
 * so returning via Back restores that exact post to the same visual screen position
 * even if media or feed content above shifted slightly.
 */
export function stageOutgoingScrollAnchor(
  postId: string,
  element: HTMLElement | null | undefined
): void {
  if (typeof window === 'undefined' || !postId || !element) return;
  const rect = element.getBoundingClientRect();
  if (rect.height <= 0 && rect.width <= 0) return;
  stagedAnchor = {
    anchorPostId: postId,
    anchorOffsetTop: Math.round(rect.top),
    stagedAt: Date.now(),
  };
}

export function consumeStagedScrollAnchor(): ScrollAnchorData | null {
  if (!stagedAnchor) return null;
  const current = stagedAnchor;
  stagedAnchor = null;
  if (Date.now() - current.stagedAt > 1500) {
    return null;
  }
  return {
    anchorPostId: current.anchorPostId,
    anchorOffsetTop: current.anchorOffsetTop,
  };
}

/**
 * Fallback detector when navigating away without tapping a post directly:
 * captures the topmost visible post card below the sticky header.
 */
export function detectVisiblePostAnchor(): ScrollAnchorData | null {
  if (typeof document === 'undefined' || typeof window === 'undefined') return null;
  const nodes = document.querySelectorAll<HTMLElement>('[data-post-id]');
  if (nodes.length === 0) return null;

  const viewportHeight = window.innerHeight || 800;
  let bestCandidate: { postId: string; top: number; distance: number } | null = null;

  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    const postId = el.getAttribute('data-post-id');
    if (!postId) continue;
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0 || rect.bottom <= 88 || rect.top >= viewportHeight) continue;

    const distance = Math.abs(rect.top - 104);
    if (!bestCandidate || distance < bestCandidate.distance) {
      bestCandidate = {
        postId,
        top: Math.round(rect.top),
        distance,
      };
    }
  }

  return bestCandidate
    ? { anchorPostId: bestCandidate.postId, anchorOffsetTop: bestCandidate.top }
    : null;
}

/**
 * Pure math helper: computes the target scrollY needed so an anchored element's
 * viewport top matches its saved pre-navigation viewport top.
 */
export function computeAdjustedScrollTop(
  currentScrollY: number,
  currentElementTop: number,
  savedElementTop: number
): number {
  const delta = currentElementTop - savedElementTop;
  return Math.max(0, Math.round(currentScrollY + delta));
}

function escapePostIdSelector(postId: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(postId);
  }
  return postId.replace(/["\\]/g, '\\$&');
}

export function computeAnchoredScrollTop(
  fallbackScrollY: number,
  anchorPostId?: string,
  anchorOffsetTop?: number
): { targetScrollY: number; matchedAnchor: boolean } {
  if (
    typeof document === 'undefined' ||
    typeof window === 'undefined' ||
    !anchorPostId ||
    typeof anchorOffsetTop !== 'number' ||
    !Number.isFinite(anchorOffsetTop)
  ) {
    return { targetScrollY: Math.max(0, fallbackScrollY), matchedAnchor: false };
  }

  const selector = `[data-post-id="${escapePostIdSelector(anchorPostId)}"]`;
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) {
    return { targetScrollY: Math.max(0, fallbackScrollY), matchedAnchor: false };
  }

  const rect = el.getBoundingClientRect();
  if (rect.height <= 0 && rect.width <= 0) {
    return { targetScrollY: Math.max(0, fallbackScrollY), matchedAnchor: false };
  }

  const currentScrollY = Math.max(
    0,
    window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0
  );
  return {
    targetScrollY: computeAdjustedScrollTop(currentScrollY, rect.top, anchorOffsetTop),
    matchedAnchor: true,
  };
}
