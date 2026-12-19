/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { Suspense, lazy } from 'react';
import { BopoiProvider, useBopoi } from './context/BopoiContext.tsx';
import { SiteHeader } from './components/layout/SiteHeader.tsx';
import { SiteFooter } from './components/layout/SiteFooter.tsx';
import { DesktopNavRail } from './components/layout/DesktopNavRail.tsx';
import { DesktopDiscoveryRail } from './components/layout/DesktopDiscoveryRail.tsx';
import { HomeView } from './components/views/HomeView.tsx';
import { DiscoverView } from './components/views/DiscoverView.tsx';
import { CreateContentModal } from './components/modals/CreateContentModal.tsx';
import { CreateRoomModal } from './components/modals/CreateRoomModal.tsx';
import { SharePostModal } from './components/modals/SharePostModal.tsx';
import { LegalPoliciesModal } from './components/modals/LegalPoliciesModal.tsx';
import { ConfirmActionModal } from './components/modals/ConfirmActionModal.tsx';
import { ReportTicketModal } from './components/modals/ReportTicketModal.tsx';
import { GlobalSearchModal } from './components/modals/GlobalSearchModal.tsx';
import { StartPagePickerModal } from './components/modals/StartPagePickerModal.tsx';
import { BottomNavBar } from './components/navigation/BottomNavBar.tsx';
import { ErrorBoundary } from './components/layout/ErrorBoundary.tsx';
import { useMobileKeyboard } from './hooks/useMobileKeyboard.ts';
import { useNetworkStatus } from './hooks/useNetworkStatus.ts';
import { logClientWarn } from './lib/clientNetwork.ts';
import { computeAnchoredScrollTop } from './lib/scrollAnchor.ts';
import { WifiOff, Wifi } from 'lucide-react';

import { OnboardingView } from './components/views/OnboardingView.tsx';

// Fast Lazy-Loaded Secondary Views with automatic retry & stale-chunk recovery after deploys
function lazyWithRetry<T extends React.ComponentType<any>>(
  importer: () => Promise<{ default: T }>
) {
  return lazy(async () => {
    try {
      return await importer();
    } catch (firstErr) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        return await importer();
      } catch (secondErr) {
        try {
          const lastReload = Number(sessionStorage.getItem('bopoi_chunk_reload_at') || '0');
          if (Date.now() - lastReload > 15000) {
            sessionStorage.setItem('bopoi_chunk_reload_at', String(Date.now()));
            window.location.reload();
            return new Promise<{ default: T }>(() => {});
          }
        } catch (storageErr) {
          logClientWarn('lazy_chunk_reload_storage', storageErr);
        }
        throw secondErr ?? firstErr;
      }
    }
  });
}

const HomeLandingView = lazyWithRetry(() =>
  import('./components/views/HomeLandingView.tsx').then((m) => ({ default: m.HomeLandingView }))
);
const SplashView = lazyWithRetry(() =>
  import('./components/views/SplashView.tsx').then((m) => ({ default: m.SplashView }))
);
const ConfessionsView = lazyWithRetry(() =>
  import('./components/views/ConfessionsView.tsx').then((m) => ({ default: m.ConfessionsView }))
);
const PollsView = lazyWithRetry(() =>
  import('./components/views/PollsView.tsx').then((m) => ({ default: m.PollsView }))
);
const PollDetailView = lazyWithRetry(() =>
  import('./components/views/PollDetailView.tsx').then((m) => ({ default: m.PollDetailView }))
);
const DiscussionsView = lazyWithRetry(() =>
  import('./components/views/DiscussionsView.tsx').then((m) => ({ default: m.DiscussionsView }))
);
const RoomsView = lazyWithRetry(() =>
  import('./components/views/RoomsView.tsx').then((m) => ({ default: m.RoomsView }))
);
const RoomDetailView = lazyWithRetry(() =>
  import('./components/views/RoomDetailView.tsx').then((m) => ({ default: m.RoomDetailView }))
);
const PostDetailView = lazyWithRetry(() =>
  import('./components/views/PostDetailView.tsx').then((m) => ({ default: m.PostDetailView }))
);
const RegisterView = lazyWithRetry(() =>
  import('./components/views/RegisterView.tsx').then((m) => ({ default: m.RegisterView }))
);
const LinkReadyView = lazyWithRetry(() =>
  import('./components/views/LinkReadyView.tsx').then((m) => ({ default: m.LinkReadyView }))
);
const InboxView = lazyWithRetry(() =>
  import('./components/views/InboxView.tsx').then((m) => ({ default: m.InboxView }))
);
const MessageDetailModal = lazyWithRetry(() =>
  import('./components/views/MessageDetailModal.tsx').then((m) => ({ default: m.MessageDetailModal }))
);
const AnswerStudioView = lazyWithRetry(() =>
  import('./components/views/AnswerStudioView.tsx').then((m) => ({ default: m.AnswerStudioView }))
);
const ProfileView = lazyWithRetry(() =>
  import('./components/views/ProfileView.tsx').then((m) => ({ default: m.ProfileView }))
);
const PublicProfileView = lazyWithRetry(() =>
  import('./components/views/PublicProfileView.tsx').then((m) => ({ default: m.PublicProfileView }))
);
const PublicAskView = lazyWithRetry(() =>
  import('./components/views/PublicAskView.tsx').then((m) => ({ default: m.PublicAskView }))
);
const MessageSentView = lazyWithRetry(() =>
  import('./components/views/MessageSentView.tsx').then((m) => ({ default: m.MessageSentView }))
);
const AdminConsoleView = lazyWithRetry(() =>
  import('./components/views/AdminConsoleView.tsx').then((m) => ({ default: m.AdminConsoleView }))
);

import {
  CopiedClipboardIcon,
  BookmarkedIcon,
  DeleteRemoveIcon,
  SparklePolishIcon,
  InboxCaughtUpIcon,
  EditAliasIcon,
  SearchEmptyIcon,
  InboxShortcutIcon,
  LaunchTrendingIcon,
  ReceiveMessagesIcon,
  CampusMegaphoneIcon,
} from './components/brand/icons/index.ts';

const getToastBadge = (message: string) => {
  const m = message.toLowerCase();
  if (m.includes('copied') || m.includes('clipboard')) {
    return <CopiedClipboardIcon size={20} className="shrink-0" />;
  }
  if (m.includes('bookmark') || m.includes('saved')) {
    return <BookmarkedIcon size={20} className="shrink-0" />;
  }
  if (m.includes('delete') || m.includes('remove') || m.includes('flagged') || m.includes('block')) {
    return <DeleteRemoveIcon size={20} className="shrink-0" />;
  }
  if (m.includes('caught up')) {
    return <InboxCaughtUpIcon size={20} className="shrink-0" />;
  }
  if (m.includes('alias') || m.includes('persona') || m.includes('joined #')) {
    return <EditAliasIcon size={20} className="shrink-0" />;
  }
  if (m.includes('search') || m.includes('empty')) {
    return <SearchEmptyIcon size={20} className="shrink-0" />;
  }
  if (m.includes('inbox') || m.includes('shortcut')) {
    return <InboxShortcutIcon size={20} className="shrink-0" />;
  }
  if (m.includes('reply') || m.includes('comment') || m.includes('message')) {
    return <ReceiveMessagesIcon size={20} className="shrink-0" />;
  }
  if (m.includes('published') || m.includes('created') || m.includes('shared') || m.includes('opening')) {
    return <LaunchTrendingIcon size={20} className="shrink-0" />;
  }
  return <SparklePolishIcon size={20} className="shrink-0" />;
};

const FastViewSkeleton: React.FC = () => (
  <div className="w-full divide-y divide-[#EAE6F0] dark:divide-[#262036] animate-pulse">
    <div className="p-5 space-y-3">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-full bg-[#EAE6F0] dark:bg-[#262036]" />
        <div className="space-y-1.5 flex-1">
          <div className="h-3 w-32 rounded bg-[#EAE6F0] dark:bg-[#262036]" />
          <div className="h-2.5 w-24 rounded bg-[#F0EEF5] dark:bg-[#1C1729]" />
        </div>
      </div>
      <div className="h-4 w-4/5 rounded bg-[#F0EEF5] dark:bg-[#1C1729]" />
      <div className="h-4 w-3/5 rounded bg-[#F0EEF5] dark:bg-[#1C1729]" />
    </div>
    <div className="p-5 space-y-3">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-full bg-[#EAE6F0] dark:bg-[#262036]" />
        <div className="space-y-1.5 flex-1">
          <div className="h-3 w-28 rounded bg-[#EAE6F0] dark:bg-[#262036]" />
          <div className="h-2.5 w-20 rounded bg-[#F0EEF5] dark:bg-[#1C1729]" />
        </div>
      </div>
      <div className="h-20 w-full rounded-2xl bg-[#F0EEF5] dark:bg-[#1C1729]" />
    </div>
  </div>
);

const AppContent: React.FC = () => {
  const {
    activeView,
    setActiveView,
    goBack,
    consumePendingScrollRestore,
    toasts,
    isAuthenticated,
    user,
    campusAnnouncements,
    isCreateModalOpen,
    isCreateRoomModalOpen,
    isSearchModalOpen,
    sharingPost,
    activeLegalDoc,
    confirmDialog,
    reportModalTarget,
  } = useBopoi();
  const isLoggedIn = Boolean(isAuthenticated && user.username && user.username !== 'student');
  const { isKeyboardOpen } = useMobileKeyboard();
  const { isOnline, justReconnected } = useNetworkStatus();
  const activeAnnouncement = campusAnnouncements.find((a) => a.isActive);

  // Restore exact scroll position (anchored to the tapped post) on Back, or reset to top on forward navigation
  React.useLayoutEffect(() => {
    const restore = consumePendingScrollRestore(activeView);
    if (!restore) {
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
      const mainEl = document.querySelector('main');
      if (mainEl) mainEl.scrollTop = 0;
      return;
    }

    let cancelled = false;
    let userInteracted = false;
    const prevOverflowAnchor = document.documentElement.style.overflowAnchor;
    document.documentElement.style.overflowAnchor = 'none';

    const cancelOnUserInput = () => {
      userInteracted = true;
    };
    const cancelOnKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === 'ArrowDown' ||
        e.key === 'ArrowUp' ||
        e.key === 'PageDown' ||
        e.key === 'PageUp' ||
        e.key === 'Home' ||
        e.key === 'End' ||
        e.key === ' '
      ) {
        userInteracted = true;
      }
    };

    window.addEventListener('wheel', cancelOnUserInput, { passive: true, once: true });
    window.addEventListener('touchstart', cancelOnUserInput, { passive: true, once: true });
    window.addEventListener('touchmove', cancelOnUserInput, { passive: true, once: true });
    window.addEventListener('keydown', cancelOnKeyDown, { passive: true });

    const alignToRestoredPosition = () => {
      if (cancelled || userInteracted) return;
      const { targetScrollY } = computeAnchoredScrollTop(
        restore.scrollY,
        restore.anchorPostId,
        restore.anchorOffsetTop
      );
      if (Math.abs(window.scrollY - targetScrollY) >= 1) {
        window.scrollTo({ top: targetScrollY, left: 0, behavior: 'instant' as ScrollBehavior });
      }
    };

    // Initial jump to saved scrollY, then immediate exact post-anchor correction before first paint
    window.scrollTo({ top: restore.scrollY, left: 0, behavior: 'instant' as ScrollBehavior });
    alignToRestoredPosition();

    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let rafId = 0;
    const tick = () => {
      if (cancelled || userInteracted) return;
      alignToRestoredPosition();
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - startedAt < 750) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        document.documentElement.style.overflowAnchor = prevOverflowAnchor;
      }
    };
    rafId = window.requestAnimationFrame(tick);

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (now - startedAt < 800) {
          alignToRestoredPosition();
        }
      });
      const mainEl = document.querySelector('main');
      if (mainEl) resizeObserver.observe(mainEl);
      resizeObserver.observe(document.body);
    }

    return () => {
      cancelled = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      document.documentElement.style.overflowAnchor = prevOverflowAnchor;
      window.removeEventListener('wheel', cancelOnUserInput);
      window.removeEventListener('touchstart', cancelOnUserInput);
      window.removeEventListener('touchmove', cancelOnUserInput);
      window.removeEventListener('keydown', cancelOnKeyDown);
    };
  }, [activeView, consumePendingScrollRestore]);

  // Desktop Escape shortcut to step back from detail views when no modal or input is focused
  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (
        isCreateModalOpen ||
        isCreateRoomModalOpen ||
        isSearchModalOpen ||
        sharingPost ||
        activeLegalDoc ||
        confirmDialog ||
        reportModalTarget
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (
        tag === 'input' ||
        tag === 'textarea' ||
        tag === 'select' ||
        target?.isContentEditable
      ) {
        return;
      }

      if (activeView === 'post-detail') {
        e.preventDefault();
        goBack('home');
      } else if (activeView === 'poll-detail') {
        e.preventDefault();
        goBack('polls');
      } else if (activeView === 'message-detail') {
        e.preventDefault();
        goBack('inbox');
      } else if (activeView === 'public-profile' || activeView === 'public-ask') {
        e.preventDefault();
        goBack('discover');
      } else if (activeView === 'answer-studio') {
        e.preventDefault();
        goBack('message-detail');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeView,
    goBack,
    isCreateModalOpen,
    isCreateRoomModalOpen,
    isSearchModalOpen,
    sharingPost,
    activeLegalDoc,
    confirmDialog,
    reportModalTarget,
  ]);

  const renderActiveView = () => {
    switch (activeView) {
      case 'home':
        return <HomeView />;
      case 'landing':
        return <HomeLandingView />;
      case 'splash':
        return <SplashView />;
      case 'onboarding':
        return user.onboardingCompleted ? <HomeView /> : <OnboardingView />;
      case 'confessions':
        return <ConfessionsView />;
      case 'polls':
        return <PollsView />;
      case 'poll-detail':
        return <PollDetailView />;
      case 'discussions':
        return <DiscussionsView />;
      case 'discover':
        return <DiscoverView />;
      case 'rooms':
        return <RoomsView />;
      case 'room-detail':
        return <RoomDetailView />;
      case 'post-detail':
        return <PostDetailView />;
      case 'register':
        return <RegisterView initialMode="signup" />;
      case 'link-ready':
        return <LinkReadyView />;
      case 'inbox':
        return <InboxView />;
      case 'message-detail':
        return <MessageDetailModal />;
      case 'answer-studio':
        return <AnswerStudioView />;
      case 'profile':
        return isLoggedIn ? <ProfileView initialTab="posts" /> : <RegisterView initialMode="login" />;
      case 'saved':
        return isLoggedIn ? <ProfileView initialTab="saved" /> : <RegisterView initialMode="login" />;
      case 'public-profile':
        return <PublicProfileView />;
      case 'public-ask':
        return <PublicAskView />;
      case 'message-sent':
        return <MessageSentView />;
      case 'admin':
        return isLoggedIn && (user.isAdmin || user.role === 'admin') ? (
          <AdminConsoleView />
        ) : (
          <HomeView />
        );
      default:
        return <HomeView />;
    }
  };

  const isStandaloneView =
    activeView === 'landing' ||
    activeView === 'splash' ||
    activeView === 'onboarding' ||
    activeView === 'register' ||
    activeView === 'link-ready' ||
    activeView === 'message-sent' ||
    (!isLoggedIn && activeView === 'public-ask');

  const isWideWorkspace = activeView === 'answer-studio' || activeView === 'admin';
  const isFullViewportChat = activeView === 'room-detail';

  return (
    <div
      className={`${
        isKeyboardOpen ? '' : 'min-h-svh'
      } w-full max-w-full flex flex-col bg-[#FAF9FC] dark:bg-[#09070D] text-[#191525] dark:text-[#F4F2FA] antialiased selection:bg-[#5420F5] selection:text-white ${
        !isStandaloneView && !isFullViewportChat && !isKeyboardOpen
          ? 'pb-[calc(58px+env(safe-area-inset-bottom))] lg:pb-0'
          : 'pb-0'
      }`}
    >
      {/* Toast Notification Container with Action Badges */}
      <div className="fixed top-16 lg:top-4 right-4 z-50 flex flex-col items-end gap-2 pointer-events-none max-w-[calc(100vw-2rem)] sm:max-w-sm">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`px-3.5 py-2.5 rounded-2xl text-xs font-bold shadow-xl border backdrop-blur-md pointer-events-auto transition-all animate-in slide-in-from-top-2 flex items-center gap-2.5 ${
              t.type === 'success'
                ? 'bg-[#191525] dark:bg-[#1D182B] text-white border-emerald-400/40 shadow-emerald-500/10'
                : t.type === 'error'
                ? 'bg-red-600 text-white border-red-400/40 shadow-red-500/20'
                : 'bg-[#191525] dark:bg-[#1D182B] text-white border-purple-400/40 shadow-purple-500/20'
            }`}
          >
            <div className="w-7 h-7 rounded-xl bg-white dark:bg-[#0E0C14] flex items-center justify-center p-0.5 shrink-0 shadow-2xs">
              {getToastBadge(t.message)}
            </div>
            <span className="leading-snug break-words">{t.message}</span>
          </div>
        ))}
      </div>

      {/* Network Offline / Reconnected Banner */}
      {(!isOnline || justReconnected) && (
        <div
          role="status"
          aria-live="polite"
          className={`sticky top-0 z-50 w-full px-4 py-2 text-xs font-bold flex items-center justify-center gap-2 transition-colors ${
            isOnline
              ? 'bg-emerald-600 text-white'
              : 'bg-amber-600 text-white'
          }`}
        >
          {isOnline ? (
            <>
              <Wifi className="w-3.5 h-3.5 shrink-0" />
              <span>Back online — syncing campus updates.</span>
            </>
          ) : (
            <>
              <WifiOff className="w-3.5 h-3.5 shrink-0" />
              <span>You&apos;re offline — showing cached posts. Reconnect to send or post.</span>
            </>
          )}
        </div>
      )}

      {/* Mobile / Landing Top Bar */}
      <ErrorBoundary inline widgetName="Top Header">
        <SiteHeader />
      </ErrorBoundary>

      {/* Main Layout Shell */}
      {isStandaloneView ? (
        <main className="flex-1 w-full min-w-0 flex flex-col">
          <ErrorBoundary key={activeView} compact onRecoverHome={() => setActiveView('home')}>
            <Suspense fallback={<FastViewSkeleton />}>{renderActiveView()}</Suspense>
          </ErrorBoundary>
        </main>
      ) : isWideWorkspace ? (
        <div className="max-w-[1280px] mx-auto w-full flex justify-center lg:px-4 flex-1 min-w-0">
          <ErrorBoundary inline widgetName="Navigation Rail">
            <DesktopNavRail />
          </ErrorBoundary>
          <main className="flex-1 min-w-0 max-w-5xl lg:border-x border-[#EAE6F0] dark:border-[#262036] bg-white dark:bg-[#0E0C14] min-h-svh flex flex-col">
            <ErrorBoundary key={activeView} compact onRecoverHome={() => setActiveView('home')}>
              <Suspense fallback={<FastViewSkeleton />}>{renderActiveView()}</Suspense>
            </ErrorBoundary>
          </main>
        </div>
      ) : (
        <div className="max-w-[1280px] mx-auto w-full flex justify-center lg:px-4 flex-1 min-w-0">
          <ErrorBoundary inline widgetName="Navigation Rail">
            <DesktopNavRail />
          </ErrorBoundary>
          <main className="flex-1 min-w-0 max-w-[640px] lg:border-x border-[#EAE6F0] dark:border-[#262036] bg-white dark:bg-[#0E0C14] min-h-svh flex flex-col">
            {activeAnnouncement && !isFullViewportChat && (
              <div
                onClick={() => setActiveView(activeAnnouncement.actionView || 'home')}
                className={`flex items-center justify-between gap-3 px-4 py-2 text-xs border-b cursor-pointer transition-colors ${
                  activeAnnouncement.severity === 'urgent'
                    ? 'bg-rose-600 text-white border-rose-700'
                    : activeAnnouncement.severity === 'celebration'
                    ? 'bg-emerald-600 text-white border-emerald-700'
                    : 'bg-[#191525] dark:bg-[#1B1628] text-white border-[#EAE6F0] dark:border-[#262036]'
                }`}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <CampusMegaphoneIcon size={15} />
                  <span className="font-black text-[11px] text-[#FFC928] shrink-0">
                    {activeAnnouncement.campus &&
                    activeAnnouncement.campus !== 'All Campuses' &&
                    activeAnnouncement.campus !== 'All Users'
                      ? activeAnnouncement.campus
                      : 'Announcement'}
                    :
                  </span>
                  <span className="font-bold truncate">{activeAnnouncement.title}</span>
                </div>
                <span className="text-[11px] font-black underline shrink-0">View</span>
              </div>
            )}
            <ErrorBoundary key={activeView} compact onRecoverHome={() => setActiveView('home')}>
              <Suspense fallback={<FastViewSkeleton />}>{renderActiveView()}</Suspense>
            </ErrorBoundary>
          </main>
          <ErrorBoundary inline widgetName="Campus Discovery Rail">
            <DesktopDiscoveryRail />
          </ErrorBoundary>
        </div>
      )}

      {/* Modals isolated inside widget ErrorBoundaries so modal failures never crash the app */}
      <ErrorBoundary inline widgetName="Post Composer">
        <CreateContentModal />
      </ErrorBoundary>
      <ErrorBoundary inline widgetName="Room Creator">
        <CreateRoomModal />
      </ErrorBoundary>
      <ErrorBoundary inline widgetName="Share Dialog">
        <SharePostModal />
      </ErrorBoundary>
      <ErrorBoundary inline widgetName="Policy Viewer">
        <LegalPoliciesModal />
      </ErrorBoundary>
      <ErrorBoundary inline widgetName="Confirmation Dialog">
        <ConfirmActionModal />
      </ErrorBoundary>
      <ErrorBoundary inline widgetName="Safety Report Dialog">
        <ReportTicketModal />
      </ErrorBoundary>
      <ErrorBoundary inline widgetName="Search Dialog">
        <GlobalSearchModal />
      </ErrorBoundary>
      <ErrorBoundary inline widgetName="Start Page Picker">
        <StartPagePickerModal />
      </ErrorBoundary>

      {/* Mobile-First 5-Tab Navigation Bar for app views (hidden on lg+ and while typing on mobile keyboard) */}
      {!isStandaloneView && !isKeyboardOpen && (
        <ErrorBoundary inline widgetName="Bottom Navigation">
          <BottomNavBar />
        </ErrorBoundary>
      )}

      {/* Website Footer ONLY on public pre-login landing page */}
      {activeView === 'landing' && (
        <ErrorBoundary inline widgetName="Footer">
          <SiteFooter />
        </ErrorBoundary>
      )}
    </div>
  );
};

export default function App() {
  return (
    <ErrorBoundary>
      <BopoiProvider>
        <AppContent />
      </BopoiProvider>
    </ErrorBoundary>
  );
}
