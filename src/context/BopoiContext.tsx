import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  UserProfile,
  AnonymousMessage,
  MessageAnswer,
  SafetySettings,
  StudentAppTab,
  StartupNavView,
  ActiveAppView,
  InboxFilter,
  SocialPost,
  SocialPostType,
  QuotedPostPreview,
  CommunityRoom,
  RoomActiveMember,
  RoomMessage,
  CreatorProfile,
  SocialComment,
  RoomAssignedPersona,
  AppNotification,
  ModerationReport,
  ReportChatMessage,
  CampusAnnouncement,
  AdminAuditLog,
  PlatformSettings,
} from '../types/index.ts';
import {
  persistRoomPersona,
  getSavedRoomPersona,
  removeRoomPersona,
} from '../utils/roomPersonas.ts';
import {
  mergePostHashtags,
  normalizeHashtag,
} from '../utils/hashtags.ts';
import { createMutationLockGuard } from '../utils/mutationLock.ts';
import {
  ScrollRestoreTarget,
  consumeStagedScrollAnchor,
  detectVisiblePostAnchor,
} from '../lib/scrollAnchor.ts';
import {
  THEME_STORAGE_KEY,
  resolveInitialTheme,
  persistThemePreference,
  getThemeColorHex,
  type AppTheme,
} from '../utils/themePreference.ts';
import {
  generateDeterministicCharacter,
  serializeCharacterConfig,
  parseCharacterConfig,
  CHARACTER_MOODS,
  CharacterMoodOption,
  applyMoodToAvatarUrl,
} from '../components/brand/character/index.ts';
import {
  realtimeManager,
  ConnectionStatus,
  syncCharacterToBackendStore,
  getCharacterFromBackendStore,
  fetchSyncedSocialPosts,
  fetchSyncedRooms,
  fetchSyncedMessages,
  fetchSyncedAnswers,
} from '../utils/realtimeManager.ts';
import {
  supabase,
  isSupabaseConfigured,
  getOrCreateAnonymousSenderToken,
  fetchSupabaseProfiles,
  fetchSupabaseNotifications,
  fetchSupabaseAdminData,
  subscribeToSupabaseRealtime,
  getAdminUserOverrides,
  saveAdminUserOverride,
  getAdminCreatedUsers,
  saveAdminCreatedUser,
  markAdminDeletedUser,
  saveAdminRoomOverride,
  uploadRoomIconToSupabaseStorage,
  persistRoomIconToDatabase,
  markAdminDeletedRoom,
  unmarkAdminDeletedRoom,
  ensureRoomMembershipInSupabase,
  markAdminDeletedRoomMessage,
  saveAdminPostOverride,
  markAdminDeletedPost,
  markAdminDeletedComment,
  markAdminDeletedAnonMessage,
  markAdminDeletedAnswer,
  FollowEdge,
  getLocalFollowEdges,
  saveLocalFollowEdges,
  markLocalFollowEdge,
  getLocalUnfollowTombstones,
  executeActivationPipeline,
  triggerPostVectorGeneration,
  invalidateGraphCacheForUser,
  recordPostBanditInteraction,
  encodeRoomMessageWithMedia,
  encodeSocialPostEnvelope,
  saveLocalRoomMessageBackup,
  removeLocalRoomMessageBackup,
  inferCanonicalPostCategory,
  fetchUserModerationReports,
  getSupabaseAuthHeaders,
  getCoalescedSession,
  clearCachedSupabaseSession,
  hasStoredSupabaseAuthToken,
  isApiRouteUnavailable,
  markApiRouteUnavailable,
} from '../lib/supabase.ts';
import {
  formatFriendlyAuthError,
  isMissingColumnError,
  isSupabaseConnectivityError,
  logSupabaseWarn,
  SELF_PROFILE_COLUMNS,
  SELF_PROFILE_CORE_COLUMNS,
  trackSupabaseMutation,
  USER_SAFETY_COLUMNS,
} from '../lib/supabaseResilience.ts';
import {
  stripSensitiveUserOverrideFields,
  sanitizeUserForLocalStorage,
} from '../utils/urlSanitizer.ts';
import {
  serializeReportCaseEnvelope,
  getUnreadReportCountForReporter,
  mergeModerationReports,
} from '../lib/reportChat.ts';
import { initRealtimeSubscriptions } from '../services/realtime.ts';
import {
  safeReadJson,
  safeReadJsonArray,
  safeReadJsonObject,
  safeReadString,
  safeRemoveItem,
  safeWriteJson,
  safeWriteString,
} from '../utils/safeStorage.ts';
import {
  isNavigatorOffline,
  logClientWarn,
  resilientFetch,
} from '../lib/clientNetwork.ts';

function withAuthTimeout<T>(
  promise: PromiseLike<T>,
  ms: number,
  timeoutMessage: string
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(timeoutMessage));
    }, ms);
    Promise.resolve(promise).then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export type LegalDocumentType = 'terms' | 'privacy' | 'guidelines' | null;

export interface ReportModalTarget {
  targetType:
    | 'social_post'
    | 'post_comment'
    | 'room_message'
    | 'anonymous_message'
    | 'user_profile'
    | 'support_ticket'
    | string;
  targetId: string;
  targetLabel?: string;
  targetPreview?: string;
  defaultSubject?: string;
}

const bopoiQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60000,
      refetchInterval: 180000,
      refetchIntervalInBackground: false,
      refetchOnWindowFocus: false,
      retry: 0,
    },
  },
});

const VALID_ACTIVE_VIEWS: ReadonlySet<ActiveAppView> = new Set<ActiveAppView>([
  'splash',
  'onboarding',
  'landing',
  'register',
  'link-ready',
  'home',
  'discover',
  'confessions',
  'polls',
  'poll-detail',
  'discussions',
  'rooms',
  'room-detail',
  'post-detail',
  'inbox',
  'message-detail',
  'answer-studio',
  'profile',
  'saved',
  'public-profile',
  'public-ask',
  'message-sent',
  'admin',
]);

const sanitizeActiveView = (view: unknown, fallback: ActiveAppView = 'home'): ActiveAppView =>
  typeof view === 'string' && VALID_ACTIVE_VIEWS.has(view as ActiveAppView)
    ? (view as ActiveAppView)
    : fallback;

// Fast O(N) structural equality helpers to avoid expensive JSON.stringify on large state trees
function arePostsEqualFast(a: SocialPost[], b: SocialPost[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const pa = a[i];
    const pb = b[i];
    if (
      pa.id !== pb.id ||
      pa.likes !== pb.likes ||
      pa.commentsCount !== pb.commentsCount ||
      pa.sharesCount !== pb.sharesCount ||
      pa.pollTotalVotes !== pb.pollTotalVotes ||
      pa.hasLiked !== pb.hasLiked ||
      pa.isBookmarked !== pb.isBookmarked ||
      pa.userVotedOptionId !== pb.userVotedOptionId ||
      pa.isPinned !== pb.isPinned ||
      pa.isFeatured !== pb.isFeatured ||
      pa.authorIsVerified !== pb.authorIsVerified ||
      pa.authorName !== pb.authorName ||
      pa.category !== pb.category ||
      pa.content !== pb.content ||
      pa.title !== pb.title ||
      pa.mediaUrl !== pb.mediaUrl ||
      pa.quotedPostId !== pb.quotedPostId ||
      (pa.comments?.length || 0) !== (pb.comments?.length || 0) ||
      (pa.pollOptions?.length || 0) !== (pb.pollOptions?.length || 0)
    ) {
      return false;
    }
    if (pa.pollOptions && pb.pollOptions) {
      for (let j = 0; j < pa.pollOptions.length; j++) {
        const oa = pa.pollOptions[j];
        const ob = pb.pollOptions[j];
        if (oa.id !== ob.id || oa.votes !== ob.votes || oa.text !== ob.text) {
          return false;
        }
      }
    }
  }
  return true;
}

function areRoomsEqualFast(a: CommunityRoom[], b: CommunityRoom[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ra = a[i];
    const rb = b[i];
    const maLen = ra.messages?.length || 0;
    const mbLen = rb.messages?.length || 0;
    if (
      ra.id !== rb.id ||
      ra.name !== rb.name ||
      ra.description !== rb.description ||
      ra.category !== rb.category ||
      ra.iconEmoji !== rb.iconEmoji ||
      ra.iconBg !== rb.iconBg ||
      (Number.isFinite(ra.membersCount) ? ra.membersCount : 0) !==
        (Number.isFinite(rb.membersCount) ? rb.membersCount : 0) ||
      (Number.isFinite(ra.onlineCount) ? ra.onlineCount : 0) !==
        (Number.isFinite(rb.onlineCount) ? rb.onlineCount : 0) ||
      (ra.activeMembers?.length || 0) !== (rb.activeMembers?.length || 0) ||
      (ra.activeMembers?.[0]?.userId || '') !== (rb.activeMembers?.[0]?.userId || '') ||
      ra.isJoined !== rb.isJoined ||
      ra.isLocked !== rb.isLocked ||
      ra.isFeatured !== rb.isFeatured ||
      ra.isAnonymousOnly !== rb.isAnonymousOnly ||
      maLen !== mbLen ||
      (maLen > 0 &&
        (ra.messages![maLen - 1].id !== rb.messages![mbLen - 1].id ||
          (ra.messages![maLen - 1].mediaUrl || '') !==
            (rb.messages![mbLen - 1].mediaUrl || '') ||
          ra.messages![maLen - 1].likes !== rb.messages![mbLen - 1].likes))
    ) {
      return false;
    }
  }
  return true;
}

function areMessagesEqualFast(a: AnonymousMessage[], b: AnonymousMessage[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ma = a[i];
    const mb = b[i];
    const caLen = ma.comments?.length || 0;
    const cbLen = mb.comments?.length || 0;
    const lastCa = caLen > 0 ? ma.comments![caLen - 1] : undefined;
    const lastCb = cbLen > 0 ? mb.comments![cbLen - 1] : undefined;
    const ra = ma.reactions || {};
    const rb = mb.reactions || {};
    const raKeys = Object.keys(ra);
    const rbKeys = Object.keys(rb);
    if (
      ma.id !== mb.id ||
      ma.text !== mb.text ||
      ma.isRead !== mb.isRead ||
      ma.readAt !== mb.readAt ||
      ma.isAnswered !== mb.isAnswered ||
      ma.isReported !== mb.isReported ||
      ma.likes !== mb.likes ||
      ma.repliesCount !== mb.repliesCount ||
      raKeys.length !== rbKeys.length ||
      raKeys.some((k) => ra[k] !== rb[k]) ||
      caLen !== cbLen ||
      lastCa?.id !== lastCb?.id ||
      (lastCa?.mediaUrl || '') !== (lastCb?.mediaUrl || '') ||
      (lastCa?.text || '') !== (lastCb?.text || '') ||
      (lastCa?.likes ?? 0) !== (lastCb?.likes ?? 0)
    ) {
      return false;
    }
  }
  return true;
}

function areNotificationsEqualFast(a: AppNotification[], b: AppNotification[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const na = a[i];
    const nb = b[i];
    if (
      na.id !== nb.id ||
      na.isRead !== nb.isRead ||
      na.title !== nb.title ||
      na.body !== nb.body
    ) {
      return false;
    }
  }
  return true;
}

function getLocalRoomMemberships(userKey: string): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(`bopoi_room_memberships_${(userKey || 'guest').toLowerCase()}`);
    return raw ? JSON.parse(raw) : {};
  } catch (err) {
    logClientWarn('read_room_memberships', err);
    return {};
  }
}

function saveLocalRoomMembership(userKey: string, roomId: string, isJoined: boolean) {
  try {
    const key = `bopoi_room_memberships_${(userKey || 'guest').toLowerCase()}`;
    const current = getLocalRoomMemberships(userKey);
    current[roomId] = isJoined;
    localStorage.setItem(key, JSON.stringify(current));
  } catch (err) {
    logClientWarn('save_room_membership', err);
  }
}

interface ToastInfo {
  id: string;
  message: string;
  type?: 'success' | 'info' | 'error';
}

export interface ConfirmDialogState {
  title: string;
  description: string;
  badge?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'danger' | 'primary' | 'warning';
  icon?:
    | 'delete'
    | 'join'
    | 'leave'
    | 'follow'
    | 'unfollow'
    | 'logout'
    | 'lock'
    | 'unlock'
    | 'shield'
    | 'sparkle'
    | 'verify'
    | 'default';
  roomPreview?: {
    name: string;
    category: string;
    description: string;
    iconEmoji: string;
    iconBg: string;
    membersCount: number;
    onlineCount: number;
    isAnonymousOnly?: boolean;
    isJoined?: boolean;
  };
  onConfirm: () => void;
}

interface BopoiContextType {
  user: UserProfile;
  messages: AnonymousMessage[];
  answers: Record<string, MessageAnswer>;
  safetySettings: SafetySettings;
  activeTab: StudentAppTab;
  activeView: ActiveAppView;
  selectedMessage: AnonymousMessage | null;
  selectedAnswer: MessageAnswer | null;
  inboxFilter: InboxFilter;
  deviceMode: 'frame' | 'fullscreen';
  toasts: ToastInfo[];
  unreadCount: number;
  unreadReportsCount: number;

  // Real-time Notifications
  notifications: AppNotification[];
  unreadNotificationsCount: number;
  markNotificationsRead: (notificationId?: string) => void;

  // Theme (Crisp White vs Night Campus Dark Mode)
  theme: 'light' | 'dark';
  setTheme: (theme: 'light' | 'dark') => void;
  toggleTheme: () => void;

  // Navigation & View Actions
  setActiveTab: (tab: StudentAppTab) => void;
  setActiveView: (view: ActiveAppView) => void;
  defaultLoginView: StartupNavView;
  setDefaultLoginView: (view: StartupNavView) => void;
  isStartPagePickerOpen: boolean;
  setIsStartPagePickerOpen: (open: boolean) => void;
  goBack: (fallbackView?: ActiveAppView) => void;
  consumePendingScrollRestore: (view: ActiveAppView) => ScrollRestoreTarget | null;
  setSelectedMessage: (msg: AnonymousMessage | null) => void;
  setSelectedAnswer: (ans: MessageAnswer | null) => void;
  setInboxFilter: (filter: InboxFilter) => void;
  setDeviceMode: (mode: 'frame' | 'fullscreen') => void;
  showToast: (message: string, type?: 'success' | 'info' | 'error') => void;

  // Multi-Account & Auth Actions
  accounts: UserProfile[];
  isAuthenticated: boolean;
  loginAccount: (
    usernameOrEmail: string,
    password?: string,
    options?: { deferCommit?: boolean }
  ) => Promise<{
    success: boolean;
    error?: string;
    user?: UserProfile;
    commit?: () => void;
  }>;
  registerAccount: (
    params: {
      displayName: string;
      username: string;
      email: string;
      password?: string;
      campus?: string;
      bio?: string;
      avatarUrl: string;
      selectedTags?: string[];
      facultyId?: string;
    },
    options?: { deferCommit?: boolean }
  ) => Promise<{
    success: boolean;
    error?: string;
    requiresEmailConfirmation?: boolean;
    user?: UserProfile;
    commit?: () => void;
  }>;
  switchAccount: (username: string) => void;
  logoutAccount: () => void;
  completeOnboarding: (destination?: ActiveAppView) => void;

  // Public Ask Target Recipient
  askingRecipient: UserProfile | CreatorProfile | null;
  setAskingRecipient: (recipient: UserProfile | CreatorProfile | null) => void;
  openPublicAskFor: (recipient?: UserProfile | CreatorProfile | string | null) => void;
  toggleAnswerLike: (messageId: string) => void;

  // Domain Actions
  sendAnonymousMessage: (recipientUsername: string, text: string) => { success: boolean; error?: string };
  markAsRead: (messageId: string) => void;
  toggleLinkActive: () => void;
  saveAnswer: (messageId: string, answerText: string, isPublic: boolean, isDraft?: boolean) => void;
  deleteMessage: (messageId: string) => void;
  reportMessage: (messageId: string, reason: string, details?: string) => ModerationReport;
  blockSender: (messageId: string) => void;
  unblockSender: (senderId: string) => void;
  clearBlockedSenders: () => void;
  submitSupportTicket: (subject: string, message: string) => ModerationReport | null;
  reportModalTarget: ReportModalTarget | null;
  openReportModal: (target: ReportModalTarget) => void;
  closeReportModal: () => void;
  activeReportTicketId: string | null;
  setActiveReportTicketId: (id: string | null) => void;
  openTicketInSettings: (reportId?: string) => void;
  sendReportChatMessage: (
    reportId: string,
    text: string,
    senderRole: 'reporter' | 'moderator'
  ) => boolean;
  markReportChatRead: (reportId: string, viewerRole: 'reporter' | 'moderator') => void;
  userModerationReports: ModerationReport[];
  updateProfile: (updates: Partial<UserProfile>) => void;
  addHiddenWord: (word: string) => void;
  removeHiddenWord: (word: string) => void;
  copyUserLink: (usernameOverride?: string) => Promise<boolean>;
  resetToDemo: () => void;
  addReaction: (messageId: string, emoji: string) => void;
  toggleLike: (messageId: string) => void;
  addComment: (
    messageId: string,
    text: string,
    role?: 'recipient' | 'sender' | boolean,
    media?: { mediaUrl: string; mediaType: 'image' | 'video' | 'gif' }
  ) => void;
  getUnreadConvoCount: (msg: AnonymousMessage, viewerRole?: 'recipient' | 'sender') => number;
  markConvoAsRead: (messageId: string, viewerRole?: 'recipient' | 'sender') => void;
  lastSentMessageId: string | null;
  setLastSentMessageId: (id: string | null) => void;
  sentMessages: AnonymousMessage[];
  sentMessageIds: string[];

  // Social Platform Additions
  socialPosts: SocialPost[];
  rooms: CommunityRoom[];
  creators: CreatorProfile[];
  feedTab: 'for-you' | 'following' | 'latest' | 'trending';
  setFeedTab: (tab: 'for-you' | 'following' | 'latest' | 'trending') => void;
  selectedPost: SocialPost | null;
  setSelectedPost: (post: SocialPost | null) => void;
  sharingPost: SocialPost | null;
  setSharingPost: (post: SocialPost | null) => void;
  openPostShare: (post: SocialPost) => void;
  incrementPostShare: (postId: string) => void;
  isCreateModalOpen: boolean;
  setIsCreateModalOpen: (open: boolean) => void;
  togglePostLike: (postId: string) => void;
  togglePostBookmark: (postId: string) => void;
  votePoll: (postId: string, optionId: string) => void;
  addPostComment: (
    postId: string,
    text: string,
    parentId?: string,
    replyToAuthor?: string,
    isAnonymous?: boolean,
    characterMood?: string,
    media?: { mediaUrl: string; mediaType: 'image' | 'video' | 'gif' }
  ) => void;
  toggleCommentLike: (postId: string, commentId: string) => void;
  toggleJoinRoom: (roomId: string) => void;
  toggleFollowCreator: (creatorId: string) => void;
  followEdges: FollowEdge[];
  getFollowersForUser: (usernameOrId?: string) => CreatorProfile[];
  getFollowingForUser: (usernameOrId?: string) => CreatorProfile[];
  isFollowingUser: (usernameOrId?: string) => boolean;
  selectedRoomId: string | null;
  setSelectedRoomId: (id: string | null) => void;
  enterRoom: (roomId: string) => void;
  isCreateRoomModalOpen: boolean;
  setIsCreateRoomModalOpen: (open: boolean) => void;
  createRoom: (params: {
    name: string;
    description: string;
    category: string;
    iconEmoji: string;
    iconBg: string;
    starterMessage?: string;
    isAnonymousOnly?: boolean;
    creatorAlias?: string;
    tags?: string[];
  }) => CommunityRoom;
  deleteRoom: (roomId: string) => void;
  updateRoomIcon: (roomId: string, iconEmoji: string, iconBg: string) => void;
  sendRoomMessage: (
    roomId: string,
    text: string,
    isAnonymous?: boolean,
    authorAlias?: string,
    replyTo?: RoomMessage['replyTo'],
    authorMaskEmoji?: string,
    media?: { mediaUrl: string; mediaType: 'image' | 'video' | 'gif' }
  ) => void;
  toggleRoomMessageLike: (roomId: string, messageId: string) => void;
  addRoomMessageReaction: (roomId: string, messageId: string, emoji: string) => void;
  assignPersonaToRoom: (roomId: string, persona: RoomAssignedPersona) => void;
  getRoomPersona: (roomId: string) => RoomAssignedPersona | null;
  selectedPublicUser: CreatorProfile | UserProfile | null;
  setSelectedPublicUser: (u: CreatorProfile | UserProfile | null) => void;
  viewUserProfile: (
    userOrUsername: string | UserProfile | CreatorProfile,
    isAnonymousContext?: boolean,
    campusContext?: string
  ) => void;
  createSocialPost: (newPost: {
    type: SocialPostType;
    content: string;
    title?: string;
    category?: string;
    hashtags?: string[];
    isAnonymous?: boolean;
    pollOptions?: { text: string }[];
    characterMood?: string;
    media?: { mediaUrl: string; mediaType: 'image' | 'video' | 'gif' };
    quotedPost?: QuotedPostPreview;
  }) => SocialPost;
  repostSocialPost: (post: SocialPost) => void;
  openQuoteComposer: (post: SocialPost) => void;
  deleteSocialPost: (postId: string) => void;
  reportPost: (postId: string, reason?: string, details?: string) => ModerationReport;

  // Real-time Connection & Sync
  connectionStatus: ConnectionStatus;
  reconnectRealtime: () => void;

  // Character Moods / Emotes & Backend Sync
  characterMood: string;
  setCharacterMood: (moodId: string) => void;
  availableMoods: CharacterMoodOption[];
  syncCharacterConfig: (avatarUrl: string, moodId?: string) => void;

  // Global Search, Hashtags & Legal Docs & Comment Deep-Link Sharing
  isSearchModalOpen: boolean;
  setIsSearchModalOpen: (open: boolean) => void;
  globalSearchQuery: string;
  setGlobalSearchQuery: (q: string) => void;
  activeHashtag: string | null;
  setActiveHashtag: (tag: string | null) => void;
  openHashtag: (tag: string) => void;
  draftHashtag: string | null;
  setDraftHashtag: (tag: string | null) => void;
  draftPostType: SocialPostType | null;
  setDraftPostType: (postType: SocialPostType | null) => void;
  draftQuotedPost: SocialPost | null;
  setDraftQuotedPost: (post: SocialPost | null) => void;
  openCreateWithHashtag: (tag?: string, defaultType?: SocialPostType) => void;
  activeLegalDoc: LegalDocumentType;
  openLegalDoc: (doc: LegalDocumentType) => void;
  highlightedCommentId: string | null;
  setHighlightedCommentId: (id: string | null) => void;
  shareCommentLink: (postId: string, commentId: string, authorName?: string) => void;

  // Real-Time Admin Console State & Actions (Strictly Database Role-Based)
  isAdminUnlocked: boolean;
  moderationReports: ModerationReport[];
  campusAnnouncements: CampusAnnouncement[];
  adminAuditLogs: AdminAuditLog[];
  platformSettings: PlatformSettings;
  allPlatformMessages: AnonymousMessage[];
  adminUpdateUser: (targetUserId: string, updates: Partial<UserProfile>) => void;
  adminDeleteUser: (targetUserId: string) => void;
  adminCreateUser: (params: {
    displayName: string;
    username: string;
    email: string;
    campus: string;
    role: 'student' | 'creator' | 'moderator' | 'admin';
    isVerified?: boolean;
  }) => void;
  adminUpdatePost: (postId: string, updates: Partial<SocialPost>) => void;
  adminDeleteComment: (postId: string, commentId: string) => void;
  adminUpdateRoom: (roomId: string, updates: Partial<CommunityRoom>) => void;
  adminDeleteRoomMessage: (roomId: string, messageId: string) => void;
  adminDeleteAnonymousMessage: (messageId: string) => void;
  adminDeleteMessageComment: (messageId: string, commentId: string) => void;
  adminDeleteAnswer: (messageId: string) => void;
  adminResolveReport: (
    reportId: string,
    status: 'resolved' | 'dismissed',
    options?: { deleteTarget?: boolean; banTargetUser?: boolean; adminNotes?: string }
  ) => void;
  adminBroadcastAnnouncement: (params: {
    title: string;
    body: string;
    campus: string;
    severity: 'info' | 'celebration' | 'urgent';
    actionView?: ActiveAppView;
  }) => void;
  adminToggleAnnouncementActive: (announcementId: string) => void;
  adminDeleteAnnouncement: (announcementId: string) => void;
  adminUpdatePlatformSettings: (updates: Partial<PlatformSettings>) => void;

  // Global Custom Confirmation Modal
  confirmDialog: ConfirmDialogState | null;
  requestConfirm: (options: ConfirmDialogState) => void;
  closeConfirmDialog: () => void;
}

const DEFAULT_GUEST_USER: UserProfile = {
  id: '',
  username: '',
  displayName: '',
  email: '',
  avatarUrl:
    'bopoi-char://v1?aura=royal-violet&skin=amber&hair=afro-puffs&hc=jet-black&eyes=confident-smile&ew=scholar-frames&fit=purple-hoodie',
  bio: '',
  linkActive: true,
  followersCount: 0,
  followingCount: 0,
  campus: 'Chrisland University',
  customPrompt: "There's something you've been wanting to ask...",
};

const INITIAL_SAFETY: SafetySettings = {
  hiddenWords: [],
  blockedSenders: [],
  allowPublicSharing: true,
};

const BopoiContext = createContext<BopoiContextType | undefined>(undefined);

const BopoiInnerProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const queryClient = useQueryClient();
  const isInternalNavRef = useRef(false);
  const pendingPollVotesRef = useRef<Record<string, { optionId: string; ts: number }>>({});
  const pollVoteQueueRef = useRef<Record<string, Promise<void>>>({});

  // Real-time WebSocket Manager Connection Status
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>(() =>
    realtimeManager.getStatus()
  );

  useEffect(() => {
    return realtimeManager.onStatusChange((nextStatus) => {
      setConnectionStatus(nextStatus);
    });
  }, []);

  const reconnectRealtime = () => {
    realtimeManager.reconnect();
  };

  // Theme State (Night Campus dark default with Crisp White light toggle)
  const [theme, setThemeState] = useState<AppTheme>(() =>
    resolveInitialTheme(
      typeof window !== 'undefined' ? window.localStorage : undefined,
      (stage, err) => logClientWarn(stage, err)
    )
  );

  useEffect(() => {
    try {
      if (theme === 'dark') {
        document.documentElement.classList.add('dark');
      } else {
        document.documentElement.classList.remove('dark');
      }
      const metaTheme = document.querySelector('meta[name="theme-color"]');
      if (metaTheme) {
        metaTheme.setAttribute('content', getThemeColorHex(theme));
      }
    } catch (err) {
      logClientWarn('apply_theme', err);
    }
  }, [theme]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== THEME_STORAGE_KEY) return;
      if (event.newValue === 'light' || event.newValue === 'dark') {
        setThemeState(event.newValue);
      } else if (event.newValue === null) {
        setThemeState('dark');
      }
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, []);

  const setTheme = (next: AppTheme) => {
    persistThemePreference(
      typeof window !== 'undefined' ? window.localStorage : undefined,
      next,
      (stage, err) => logClientWarn(stage, err)
    );
    setThemeState(next);
  };

  const toggleTheme = () => {
    const next: AppTheme = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
  };

  // Global Search, Hashtag Filter & Legal Docs & Highlighted Comment state
  const [isSearchModalOpen, setIsSearchModalOpen] = useState(false);
  const [globalSearchQuery, setGlobalSearchQuery] = useState('');
  const [activeHashtag, setActiveHashtag] = useState<string | null>(null);
  const [draftHashtag, setDraftHashtag] = useState<string | null>(null);
  const [draftPostType, setDraftPostType] = useState<SocialPostType | null>(null);
  const [draftQuotedPost, setDraftQuotedPost] = useState<SocialPost | null>(null);
  const [activeLegalDoc, setActiveLegalDoc] = useState<LegalDocumentType>(null);
  const [highlightedCommentId, setHighlightedCommentId] = useState<string | null>(() => {
    try {
      if (typeof window !== 'undefined') {
        const params = new URLSearchParams(window.location.search);
        return params.get('comment');
      }
    } catch (err) {
      logClientWarn('parse_comment_param', err);
    }
    return null;
  });

  const openLegalDoc = (doc: LegalDocumentType) => {
    setActiveLegalDoc(doc);
  };

  // Global Custom Confirmation Modal State
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);
  const requestConfirm = (options: ConfirmDialogState) => {
    setConfirmDialog(options);
  };
  const closeConfirmDialog = () => {
    setConfirmDialog(null);
  };

  // Registered accounts directory (loaded from Supabase profiles or real local signups)
  const [accounts, setAccounts] = useState<UserProfile[]>(() =>
    safeReadJsonArray<UserProfile>('bopoi_accounts', [])
  );

  const [user, setUser] = useState<UserProfile>(() => {
    if (isSupabaseConfigured && !hasStoredSupabaseAuthToken()) {
      safeRemoveItem('bopoi_user');
      safeWriteString('bopoi_authenticated', 'false');
      return DEFAULT_GUEST_USER;
    }
    const rawUser = safeReadJson<UserProfile | null>('bopoi_user', null);
    if (rawUser && typeof rawUser === 'object' && rawUser.username && rawUser.username !== 'student' && rawUser.id) {
      // Never trust client-side localStorage for admin elevation when Supabase is active;
      // admin status is strictly hydrated from the verified Supabase database session.
      const baseUser: UserProfile = isSupabaseConfigured
        ? {
            ...rawUser,
            isAdmin: false,
            role: rawUser.role === 'admin' ? 'student' : rawUser.role,
          }
        : rawUser;
      const syncedChar = getCharacterFromBackendStore(baseUser.username);
      if (syncedChar && syncedChar.avatarUrl) {
        return { ...baseUser, avatarUrl: syncedChar.avatarUrl };
      }
      return baseUser;
    }
    return DEFAULT_GUEST_USER;
  });

  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(() => {
    if (isSupabaseConfigured && !hasStoredSupabaseAuthToken()) {
      return false;
    }
    const parsedAuth = safeReadJson<boolean>('bopoi_authenticated', false);
    const parsedUser = safeReadJson<UserProfile | null>('bopoi_user', null);
    return Boolean(
      parsedAuth &&
        parsedUser &&
        typeof parsedUser === 'object' &&
        parsedUser.username &&
        parsedUser.username !== 'student' &&
        parsedUser.id
    );
  });

  const STARTUP_NAV_VIEWS: StartupNavView[] = ['home', 'discover', 'inbox', 'profile'];

  const isValidStartupNavView = (value: unknown): value is StartupNavView =>
    typeof value === 'string' && STARTUP_NAV_VIEWS.includes(value as StartupNavView);

  const getSavedStartupNavView = (
    userId?: string,
    metadataView?: unknown
  ): StartupNavView => {
    if (typeof window !== 'undefined') {
      const pendingPreLogin = safeReadString('bopoi_default_login_view_pending');
      if (isValidStartupNavView(pendingPreLogin)) return pendingPreLogin;

      if (userId) {
        const perUser = safeReadString(`bopoi_default_login_view_${userId}`);
        if (isValidStartupNavView(perUser)) return perUser;
      }
      if (isValidStartupNavView(metadataView)) return metadataView;

      const globalSaved = safeReadString('bopoi_default_login_view');
      if (isValidStartupNavView(globalSaved)) return globalSaved;
    }
    if (isValidStartupNavView(metadataView)) return metadataView;
    return 'home';
  };

  const [defaultLoginView, setDefaultLoginViewState] = useState<StartupNavView>(() =>
    getSavedStartupNavView(user.id && user.username !== 'student' ? user.id : undefined)
  );
  const [isStartPagePickerOpen, setIsStartPagePickerOpen] = useState(false);

  const setDefaultLoginView = (view: StartupNavView) => {
    if (!isValidStartupNavView(view)) return;
    setDefaultLoginViewState(view);
    const hasLoggedInUser = Boolean(isAuthenticated && user.id && user.username && user.username !== 'student');
    safeWriteString('bopoi_default_login_view', view);
    if (hasLoggedInUser) {
      safeWriteString(`bopoi_default_login_view_${user.id}`, view);
      safeRemoveItem('bopoi_default_login_view_pending');
    } else {
      safeWriteString('bopoi_default_login_view_pending', view);
    }
    if (supabase && hasLoggedInUser) {
      supabase.auth
        .updateUser({ data: { default_login_view: view } })
        .catch((err) => logSupabaseWarn('update_default_login_view', err));
    }
    const labelMap: Record<StartupNavView, string> = {
      home: 'Home',
      discover: 'Discover',
      inbox: 'Inbox',
      profile: 'Profile',
    };
    showToast(`${labelMap[view]} will open first on login`, 'success');
  };

  // Character Mood / Emote state
  const [characterMood, setCharacterMoodState] = useState<string>(() => {
    try {
      const savedMood = safeReadString('bopoi_character_mood');
      if (savedMood && CHARACTER_MOODS.some((m) => m.id === savedMood)) {
        return savedMood;
      }
      const cfg = parseCharacterConfig(user.avatarUrl, user.username);
      return cfg.moodId || cfg.eyesId || 'confident-smile';
    } catch (err) {
      logClientWarn('read_character_mood', err);
      return 'confident-smile';
    }
  });

  const [allMessages, setMessages] = useState<AnonymousMessage[]>(() =>
    safeReadJsonArray<AnonymousMessage>('bopoi_messages', [])
  );

  const [answers, setAnswers] = useState<Record<string, MessageAnswer>>(() =>
    safeReadJsonObject<Record<string, MessageAnswer>>('bopoi_answers', {})
  );

  const [notifications, setNotifications] = useState<AppNotification[]>([]);

  const [safetySettings, setSafetySettings] = useState<SafetySettings>(() => {
    const parsed = safeReadJsonObject<SafetySettings>('bopoi_safety', INITIAL_SAFETY);
    return {
      hiddenWords: Array.isArray(parsed.hiddenWords) ? parsed.hiddenWords : INITIAL_SAFETY.hiddenWords,
      blockedSenders: Array.isArray(parsed.blockedSenders) ? parsed.blockedSenders : [],
      allowPublicSharing: typeof parsed.allowPublicSharing === 'boolean' ? parsed.allowPublicSharing : true,
    };
  });

  const [activeTab, setActiveTab] = useState<StudentAppTab>('home');

  const [askingRecipient, setAskingRecipient] = useState<UserProfile | CreatorProfile | null>(() => {
    try {
      if (typeof window !== 'undefined') {
        const hash = window.location.hash.replace(/^#\/?/, '').trim();
        const params = new URLSearchParams(window.location.search);
        let askUser = params.get('ask') || params.get('user');
        if (!askUser && hash.startsWith('ask-')) {
          askUser = hash.replace(/^ask-/, '');
        } else if (!askUser && hash.startsWith('@')) {
          askUser = hash.replace(/^@/, '').replace(/\/ask$/, '');
        }
        if (askUser) {
          const clean = askUser.replace(/^@/, '').trim().toLowerCase();
          return {
            id: `usr_${clean}`,
            username: clean,
            displayName: clean.split('_')[0].replace(/^\w/, (c) => c.toUpperCase()),
            email: '',
            avatarUrl: serializeCharacterConfig(generateDeterministicCharacter(clean)),
            bio: 'Send me an anonymous message on Bopoi!',
            linkActive: true,
            followersCount: 0,
            followingCount: 0,
            campus: 'University of Lagos',
          };
        }
        const savedAsk = safeReadJson<UserProfile | CreatorProfile | null>('bopoi_asking_recipient', null);
        if (savedAsk && typeof savedAsk === 'object' && 'username' in savedAsk) {
          return savedAsk;
        }
      }
    } catch (err) {
      logClientWarn('parse_asking_recipient', err);
    }
    return null;
  });

  // Synchronize active view with URL hash, query parameters, or persisted localStorage state
  const [activeView, setActiveViewState] = useState<ActiveAppView>(() => {
    try {
      if (typeof window !== 'undefined') {
        const hash = window.location.hash.replace(/^#\/?/, '').trim();
        const params = new URLSearchParams(window.location.search);
        if (
          params.get('ask') ||
          hash.startsWith('ask-') ||
          (hash.startsWith('@') && hash.endsWith('/ask'))
        ) {
          return 'public-ask';
        }
        let targetId = params.get('post');
        if (
          !targetId &&
          hash &&
          hash !== 'post-detail' &&
          hash !== 'poll-detail' &&
          (hash.startsWith('post-') || hash.startsWith('post='))
        ) {
          targetId = hash.replace(/^post[-=]/, '');
        }
        if (targetId) {
          const pool = safeReadJsonArray<SocialPost>('bopoi_social_posts', []);
          const found = pool.find((p) => p.id === targetId);
          return found?.type === 'poll' ? 'poll-detail' : 'post-detail';
        }
        let targetRoomId = params.get('room');
        if (
          !targetRoomId &&
          hash &&
          hash !== 'room-detail' &&
          (hash.startsWith('room-') || hash.startsWith('room='))
        ) {
          targetRoomId = hash.replace(/^room[-=]/, '');
        }
        if (targetRoomId) {
          return 'room-detail';
        }
        if (hash) return sanitizeActiveView(hash, getSavedStartupNavView());
        const viewParam = params.get('view') || params.get('page');
        if (viewParam) return sanitizeActiveView(viewParam, getSavedStartupNavView());

        const savedView = safeReadString('bopoi_active_view');
        if (savedView) {
          return sanitizeActiveView(savedView, getSavedStartupNavView());
        }
      }
    } catch (err) {
      logClientWarn('parse_active_view', err);
    }
    return getSavedStartupNavView();
  });
  const activeViewRef = useRef<ActiveAppView>(activeView);
  activeViewRef.current = activeView;

  const [selectedMessage, setSelectedMessage] = useState<AnonymousMessage | null>(() => {
    const parsed = safeReadJson<AnonymousMessage | null>('bopoi_selected_message', null);
    return parsed && typeof parsed === 'object' && 'id' in parsed ? parsed : null;
  });

  const [selectedAnswer, setSelectedAnswer] = useState<MessageAnswer | null>(() => {
    const parsed = safeReadJson<MessageAnswer | null>('bopoi_selected_answer', null);
    return parsed && typeof parsed === 'object' && 'id' in parsed ? parsed : null;
  });

  const [inboxFilter, setInboxFilter] = useState<InboxFilter>('all');
  const [reportModalTarget, setReportModalTarget] = useState<ReportModalTarget | null>(null);
  const [activeReportTicketId, setActiveReportTicketId] = useState<string | null>(null);
  const [deviceMode, setDeviceMode] = useState<'frame' | 'fullscreen'>('frame');
  const [toasts, setToasts] = useState<ToastInfo[]>([]);
  const [lastSentMessageId, setLastSentMessageId] = useState<string | null>(null);
  const [feedTab, setFeedTab] = useState<'for-you' | 'following' | 'latest' | 'trending'>('for-you');

  const [socialPosts, setSocialPosts] = useState<SocialPost[]>(() =>
    safeReadJsonArray<SocialPost>('bopoi_social_posts', [])
  );

  const socialPostsRef = useRef<SocialPost[]>(socialPosts);
  useEffect(() => {
    socialPostsRef.current = socialPosts;
  }, [socialPosts]);

  const [selectedPost, setSelectedPost] = useState<SocialPost | null>(() => {
    try {
      if (typeof window !== 'undefined') {
        const hash = window.location.hash.replace(/^#\/?/, '').trim();
        const params = new URLSearchParams(window.location.search);
        let targetId = params.get('post');
        if (
          !targetId &&
          hash &&
          hash !== 'post-detail' &&
          hash !== 'poll-detail' &&
          (hash.startsWith('post-') || hash.startsWith('post='))
        ) {
          targetId = hash.replace(/^post[-=]/, '');
        }
        if (targetId) {
          const pool = safeReadJsonArray<SocialPost>('bopoi_social_posts', []);
          return pool.find((p) => p.id === targetId) || null;
        }
        const savedPost = safeReadJson<SocialPost | null>('bopoi_selected_post', null);
        if (savedPost && typeof savedPost === 'object' && 'id' in savedPost) return savedPost;
      }
    } catch (err) {
      logClientWarn('parse_selected_post', err);
    }
    return null;
  });

  const [sharingPost, setSharingPost] = useState<SocialPost | null>(null);
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [isCreateRoomModalOpen, setIsCreateRoomModalOpen] = useState(false);
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(() => {
    try {
      if (typeof window !== 'undefined') {
        const hash = window.location.hash.replace(/^#\/?/, '').trim();
        const params = new URLSearchParams(window.location.search);
        let targetRoomId = params.get('room');
        if (
          !targetRoomId &&
          hash &&
          hash !== 'room-detail' &&
          (hash.startsWith('room-') || hash.startsWith('room='))
        ) {
          targetRoomId = hash.replace(/^room[-=]/, '');
        }
        if (targetRoomId) return targetRoomId;
        const saved = safeReadString('bopoi_selected_room');
        if (saved && saved !== 'detail') return saved;
      }
    } catch (err) {
      logClientWarn('parse_selected_room', err);
    }
    return null;
  });

  const [selectedPublicUser, setSelectedPublicUser] = useState<CreatorProfile | UserProfile | null>(
    () => {
      const parsed = safeReadJson<CreatorProfile | UserProfile | null>(
        'bopoi_selected_public_user',
        null
      );
      return parsed && typeof parsed === 'object' && 'username' in parsed ? parsed : null;
    }
  );

  const [rooms, setRooms] = useState<CommunityRoom[]>(() =>
    safeReadJsonArray<CommunityRoom>('bopoi_rooms', [])
  );
  const roomsRef = useRef<CommunityRoom[]>(rooms);
  roomsRef.current = rooms;

  const [creators, setCreators] = useState<CreatorProfile[]>(() =>
    safeReadJsonArray<CreatorProfile>('bopoi_creators', [])
  );

  const [sentMessageIds, setSentMessageIds] = useState<string[]>(() =>
    safeReadJsonArray<string>('bopoi_sent_message_ids', [])
  );
  const userRef = useRef<UserProfile>(user);
  userRef.current = user;
  const sentMessageIdsRef = useRef<string[]>(sentMessageIds);
  sentMessageIdsRef.current = sentMessageIds;
  const allMessagesRef = useRef<AnonymousMessage[]>(allMessages);
  allMessagesRef.current = allMessages;

  const [readConvoMap, setReadConvoMap] = useState<Record<string, number | boolean>>(() =>
    safeReadJsonObject<Record<string, number | boolean>>('bopoi_read_convo_comments', {})
  );

  useEffect(() => {
    safeWriteJson('bopoi_read_convo_comments', readConvoMap);
  }, [readConvoMap]);

  // ============================================================================
  // REAL-TIME ADMIN CONSOLE STATE & PERSISTENCE (DATABASE ADMIN ONLY)
  // ============================================================================
  const isAdminUnlocked = Boolean(
    isAuthenticated &&
      user.username &&
      user.username !== 'student' &&
      (user.isAdmin === true || user.role === 'admin')
  );

  const isAdminUnlockedRef = useRef<boolean>(isAdminUnlocked);
  useEffect(() => {
    isAdminUnlockedRef.current = isAdminUnlocked;
    safeRemoveItem('bopoi_admin_unlocked');
  }, [isAdminUnlocked]);

  // Keep 'admin' view/path strictly closed unless logged into an admin account
  useEffect(() => {
    if (activeView === 'admin' && !isAdminUnlocked) {
      setActiveViewState('home');
      try {
        if (typeof window !== 'undefined') {
          safeWriteString('bopoi_active_view', 'home');
          if (window.location.hash.replace(/^#\/?/, '').trim() === 'admin') {
            window.history.replaceState({ view: 'home' }, '', `${window.location.pathname}#home`);
          }
        }
      } catch (err) {
        logClientWarn('guard_admin_view_history', err);
      }
    }
  }, [activeView, isAdminUnlocked]);

  const [moderationReports, setModerationReports] = useState<ModerationReport[]>(() =>
    safeReadJsonArray<ModerationReport>('bopoi_moderation_reports', [])
  );

  const [campusAnnouncements, setCampusAnnouncements] = useState<CampusAnnouncement[]>(() =>
    safeReadJsonArray<CampusAnnouncement>('bopoi_campus_announcements', [])
  );

  const [adminAuditLogs, setAdminAuditLogs] = useState<AdminAuditLog[]>(() =>
    safeReadJsonArray<AdminAuditLog>('bopoi_admin_audit_logs', [])
  );

  const [platformSettings, setPlatformSettings] = useState<PlatformSettings>(() =>
    safeReadJsonObject<PlatformSettings>('bopoi_platform_settings', {
      globalBlockedWords: ['scam', 'phishing', 'doxx'],
      allowAnonymousConfessions: true,
      allowNewRooms: true,
      maintenanceMode: false,
      updatedAt: 'Just now',
    })
  );

  const [adminExtraMessages, setAdminExtraMessages] = useState<AnonymousMessage[]>([]);
  const [followEdges, setFollowEdges] = useState<FollowEdge[]>(() => getLocalFollowEdges());

  useEffect(() => {
    safeWriteJson('bopoi_moderation_reports', moderationReports, { trimArrayMax: 100 });
  }, [moderationReports]);

  useEffect(() => {
    safeWriteJson('bopoi_campus_announcements', campusAnnouncements, { trimArrayMax: 50 });
  }, [campusAnnouncements]);

  useEffect(() => {
    safeWriteJson('bopoi_admin_audit_logs', adminAuditLogs, { trimArrayMax: 100 });
  }, [adminAuditLogs]);

  useEffect(() => {
    safeWriteJson('bopoi_platform_settings', platformSettings);
  }, [platformSettings]);

  const broadcastReportSync = () => {
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        const ch = new BroadcastChannel('bopoi_reports_sync');
        ch.postMessage({ type: 'reports_updated', ts: Date.now() });
        ch.close();
      }
    } catch (err) {
      logClientWarn('broadcast_report_sync', err);
    }
  };

  const syncAdminTablesFromSupabase = async () => {
    const currentUser = userRef.current;
    const isAdminNow = isAdminUnlockedRef.current;
    const includeAdminTables = isAdminNow && activeViewRef.current === 'admin';

    const hasUuid = Boolean(currentUser.id && /^[0-9a-f-]{36}$/i.test(currentUser.id));
    const [data, myReports] = await Promise.all([
      isSupabaseConfigured
        ? fetchSupabaseAdminData(isAdminNow, { includeAdminTables })
        : Promise.resolve(null),
      !isAdminNow && hasUuid
        ? fetchUserModerationReports(currentUser.id, currentUser.username || undefined)
        : Promise.resolve([]),
    ]);

    if (data) {
      if (isAdminNow && data.reports.length > 0) {
        setModerationReports((prev) => mergeModerationReports(data.reports, prev));
      }
      if (data.announcements.length > 0) setCampusAnnouncements(data.announcements);
      if (isAdminNow && data.auditLogs.length > 0) setAdminAuditLogs(data.auditLogs);
      if (data.platformSettings) setPlatformSettings(data.platformSettings);
      if (isAdminNow && data.allAnonMessages.length > 0) {
        setAdminExtraMessages(data.allAnonMessages);
      }
    } else if (
      includeAdminTables &&
      typeof fetch !== 'undefined' &&
      !isNavigatorOffline() &&
      !isApiRouteUnavailable('/api/reports')
    ) {
      try {
        const authHeaders = await getSupabaseAuthHeaders();
        const resp = await resilientFetch<any>(
          '/api/reports?isAdmin=true',
          { headers: authHeaders },
          { timeoutMs: 10000 }
        );
        markApiRouteUnavailable('/api/reports', resp.status);
        if (resp.ok && Array.isArray(resp.data?.reports) && resp.data.reports.length > 0) {
          setModerationReports((prev) => mergeModerationReports(resp.data.reports, prev));
        }
      } catch (err) {
        logClientWarn('fetch_admin_reports_fallback', err);
      }
    }

    if (myReports.length > 0) {
      setModerationReports((prev) => mergeModerationReports(myReports, prev));
    }
  };

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    let ch: BroadcastChannel | null = null;
    try {
      ch = new BroadcastChannel('bopoi_reports_sync');
      ch.onmessage = () => {
        const parsed = safeReadJsonArray<ModerationReport>('bopoi_moderation_reports', []);
        if (parsed.length > 0) {
          setModerationReports((prev) => mergeModerationReports(parsed, prev));
        }
        syncAdminTablesFromSupabase();
      };
    } catch (err) {
      logClientWarn('listen_report_sync_channel', err);
    }
    return () => {
      if (ch) ch.close();
    };
  }, [user.id, user.username]);

  const pendingAuthTransitionRef = useRef(false);
  const pendingAuthTransitionSinceRef = useRef(0);
  const lastRealtimeTokenRef = useRef<string | null>(null);

  const isAuthTransitionLocked = () => {
    if (!pendingAuthTransitionRef.current) return false;
    if (Date.now() - pendingAuthTransitionSinceRef.current > 4000) {
      pendingAuthTransitionRef.current = false;
      pendingAuthTransitionSinceRef.current = 0;
      return false;
    }
    return true;
  };

  // ============================================================================
  // SUPABASE AUTH SESSION & REAL-TIME DATABASE SYNCHRONIZATION
  // ============================================================================
  useEffect(() => {
    const sb = supabase;
    if (!sb) return;
    let unmounted = false;

    const clearAuthState = () => {
      clearCachedSupabaseSession();
      safeRemoveItem('bopoi_user');
      safeRemoveItem('bopoi_notifications');
      safeWriteString('bopoi_authenticated', 'false');
      queryClient.cancelQueries({ queryKey: ['bopoi'] });
      queryClient.removeQueries({ queryKey: ['bopoi'] });
      setUser(DEFAULT_GUEST_USER);
      setIsAuthenticated(false);
      setNotifications([]);
    };

    const loadSessionAndProfile = async (explicitSession?: any) => {
      try {
        const session =
          explicitSession !== undefined
            ? explicitSession
            : (await withAuthTimeout(sb.auth.getSession(), 10000, 'Session check timed out')).data
                ?.session ?? null;

        if (unmounted) return;

        if (session?.access_token && session.access_token !== lastRealtimeTokenRef.current) {
          lastRealtimeTokenRef.current = session.access_token;
          try {
            sb.realtime.setAuth(session.access_token);
          } catch (err) {
            logSupabaseWarn('realtime_set_auth', err);
          }
        }

        if (!session?.user) {
          lastRealtimeTokenRef.current = null;
          if (!isAuthTransitionLocked()) {
            clearAuthState();
          }
          return;
        }

        const authUser = session.user;
        let profileRow: any = null;
        try {
          let profileRes: { data: Record<string, any>[] | null; error: any } = await withAuthTimeout(
            sb.from('profiles').select(SELF_PROFILE_COLUMNS).eq('id', authUser.id).limit(1),
            10000,
            'Profile lookup timed out'
          );
          if (profileRes.error && isMissingColumnError(profileRes.error)) {
            profileRes = await withAuthTimeout(
              sb.from('profiles').select(SELF_PROFILE_CORE_COLUMNS).eq('id', authUser.id).limit(1),
              10000,
              'Profile lookup timed out'
            );
          }
          profileRow = Array.isArray(profileRes.data) ? profileRes.data[0] ?? null : null;
        } catch (err) {
          logSupabaseWarn('session_profile_lookup', err);
          profileRow = null;
        }

        if (unmounted) return;

        const meta = authUser.user_metadata || {};
        const fallbackUsernameRaw =
          meta.username ||
          (authUser.email ? authUser.email.split('@')[0] : '') ||
          `user_${String(authUser.id).slice(0, 6)}`;
        const fallbackUsername =
          String(fallbackUsernameRaw).trim().toLowerCase().replace(/[^a-z0-9_.]/g, '') ||
          `user_${String(authUser.id).slice(0, 6)}`;

        const resolvedUsername = String(profileRow?.username || fallbackUsername).trim();
        const overrides = getAdminUserOverrides();
        const rawOv =
          overrides[authUser.id] ||
          (resolvedUsername ? overrides[resolvedUsername.toLowerCase()] : undefined) ||
          {};
        const ov = stripSensitiveUserOverrideFields(rawOv);

        const loadedUser: UserProfile = {
          id: profileRow?.id || authUser.id,
          username: resolvedUsername,
          displayName: String(
            profileRow?.display_name || meta.display_name || resolvedUsername
          ),
          email: profileRow?.email || authUser.email || '',
          avatarUrl:
            profileRow?.avatar_url ||
            meta.avatar_url ||
            DEFAULT_GUEST_USER.avatarUrl,
          bio: profileRow?.bio || meta.bio || '',
          linkActive: profileRow?.link_active ?? true,
          followersCount: profileRow?.followers_count ?? 0,
          followingCount: profileRow?.following_count ?? 0,
          campus: profileRow?.campus || meta.campus || 'Chrisland University',
          customPrompt:
            profileRow?.custom_prompt || "There's something you've been wanting to ask...",
          role:
            profileRow?.role ||
            (profileRow?.is_admin
              ? 'admin'
              : profileRow?.is_creator
              ? 'creator'
              : 'student'),
          isAdmin: Boolean(profileRow?.is_admin || profileRow?.role === 'admin'),
          isVerified: Boolean(
            profileRow?.is_verified !== undefined && profileRow?.is_verified !== null
              ? profileRow.is_verified
              : profileRow?.is_creator
          ),
          isCreator: Boolean(profileRow?.is_creator ?? profileRow?.is_verified),
          isSuspended: Boolean(profileRow?.is_suspended),
          suspensionReason: profileRow?.suspension_reason || undefined,
          onboardingCompleted: Boolean(
            profileRow?.onboarding_completed ??
              meta.onboarding_completed ??
              true
          ),
          ...ov,
        };

        // Heal missing profile row cleanly when authenticated user exists without a profile row yet
        if (!profileRow) {
          trackSupabaseMutation(
            'heal_missing_profile',
            sb.from('profiles').upsert(
              {
                id: authUser.id,
                username: loadedUser.username,
                display_name: loadedUser.displayName,
                email: loadedUser.email,
                avatar_url: loadedUser.avatarUrl,
                bio: loadedUser.bio,
                campus: loadedUser.campus,
                custom_prompt: loadedUser.customPrompt,
                link_active: true,
                onboarding_completed: loadedUser.onboardingCompleted,
              },
              { onConflict: 'id' }
            )
          );
        }

        if (!isAuthTransitionLocked()) {
          if (userRef.current.id && userRef.current.id !== loadedUser.id) {
            queryClient.cancelQueries({ queryKey: ['bopoi'] });
            queryClient.removeQueries({ queryKey: ['bopoi'] });
          }
          setUser(loadedUser);
          setIsAuthenticated(true);
          const resolvedDefault = getSavedStartupNavView(
            loadedUser.id,
            meta.default_login_view
          );
          setDefaultLoginViewState(resolvedDefault);
          safeWriteString('bopoi_default_login_view', resolvedDefault);
          safeWriteString(`bopoi_default_login_view_${loadedUser.id}`, resolvedDefault);
          safeRemoveItem('bopoi_default_login_view_pending');
        }

        try {
          const { data: safetyRows } = await sb
            .from('user_safety_settings')
            .select(USER_SAFETY_COLUMNS)
            .eq('user_id', authUser.id)
            .limit(1);
          const safetyRow = Array.isArray(safetyRows) ? safetyRows[0] : null;
          if (!unmounted && safetyRow) {
            setSafetySettings({
              hiddenWords: Array.isArray(safetyRow.hidden_words) ? safetyRow.hidden_words : [],
              blockedSenders: Array.isArray(safetyRow.blocked_senders)
                ? safetyRow.blocked_senders
                : [],
              allowPublicSharing: safetyRow.allow_public_sharing ?? true,
            });
          }
        } catch (err) {
          logSupabaseWarn('load_safety_settings', err);
        }
      } catch (err) {
        logSupabaseWarn('load_session_and_profile', err);
      }
    };

    loadSessionAndProfile();

    const { data: authSub } = sb.auth.onAuthStateChange((event, session) => {
      if (session?.access_token && session.access_token !== lastRealtimeTokenRef.current) {
        lastRealtimeTokenRef.current = session.access_token;
        try {
          sb.realtime.setAuth(session.access_token);
        } catch (err) {
          logSupabaseWarn('auth_change_realtime_auth', err);
        }
      }
      if (event === 'SIGNED_OUT' || !session?.user) {
        lastRealtimeTokenRef.current = null;
        if (!isAuthTransitionLocked()) {
          clearAuthState();
        }
      } else if (!isAuthTransitionLocked()) {
        loadSessionAndProfile(session);
      }
    });

    const handleStorageAuthSync = (e: StorageEvent) => {
      if (!e.key) return;
      if (e.key === 'bopoi_authenticated' && e.newValue === 'false') {
        lastRealtimeTokenRef.current = null;
        clearAuthState();
        return;
      }
      if (e.key.startsWith('sb-') && e.key.endsWith('-auth-token')) {
        if (!hasStoredSupabaseAuthToken()) {
          lastRealtimeTokenRef.current = null;
          clearAuthState();
        } else {
          loadSessionAndProfile();
        }
      }
    };
    window.addEventListener('storage', handleStorageAuthSync);

    return () => {
      unmounted = true;
      window.removeEventListener('storage', handleStorageAuthSync);
      authSub.subscription.unsubscribe();
    };
  }, [queryClient]);

  // Clear notifications on sign-out and hydrate public ask recipient from cached directory
  useEffect(() => {
    const isLoggedInUser = Boolean(
      isAuthenticated && user.id && user.username && user.username !== 'student'
    );
    if (!isLoggedInUser) {
      setNotifications([]);
    }
    if (askingRecipient?.username && accounts.length > 0) {
      const askLower = askingRecipient.username.toLowerCase();
      const realRec = accounts.find((p) => (p.username || '').toLowerCase() === askLower);
      if (realRec && realRec.id !== askingRecipient.id) {
        setAskingRecipient(realRec);
      }
    }
  }, [user.id, user.username, isAuthenticated, askingRecipient?.username, accounts]);

  // Dedicated Instant Realtime Stream for Inbox Messages, 1-on-1 DMs, Story Answers, Notifications, Room Chat & Post Comments
  useEffect(() => {
    if (!isSupabaseConfigured) return;

    const authUid =
      isAuthenticated && user.id && user.username && user.username !== 'student'
        ? user.id
        : undefined;

    return initRealtimeSubscriptions(
      {
        onRoomMessageInsert: (roomId, incomingMsg) => {
          setRooms((prev) =>
            prev.map((room) => {
              if (room.id !== roomId) return room;
              const existing = room.messages || [];
              if (existing.some((m) => m.id === incomingMsg.id)) return room;

              const optimisticIdx = existing.findIndex(
                (m) =>
                  m.id.startsWith('rm_') &&
                  m.text === incomingMsg.text &&
                  (m.mediaUrl || '') === (incomingMsg.mediaUrl || '') &&
                  m.authorName === incomingMsg.authorName &&
                  Math.abs(m.createdTimestamp - incomingMsg.createdTimestamp) < 15000
              );

              if (optimisticIdx !== -1) {
                const reconciled = [...existing];
                reconciled[optimisticIdx] = {
                  ...reconciled[optimisticIdx],
                  ...incomingMsg,
                };
                return { ...room, messages: reconciled };
              }

              return {
                ...room,
                messages: [...existing, incomingMsg],
              };
            })
          );
        },
        onRoomMessageUpdate: (roomId, updatedMsg) => {
          setRooms((prev) =>
            prev.map((room) => {
              if (room.id !== roomId || !room.messages) return room;
              return {
                ...room,
                messages: room.messages.map((m) =>
                  m.id === updatedMsg.id
                    ? {
                        ...m,
                        ...updatedMsg,
                        hasLiked: m.hasLiked,
                        userReactions: m.userReactions,
                      }
                    : m
                ),
              };
            })
          );
        },
        onRoomMessageDelete: (roomId, deletedId) => {
          setRooms((prev) =>
            prev.map((room) => {
              if (roomId && room.id !== roomId) return room;
              if (!room.messages) return room;
              return {
                ...room,
                messages: room.messages.filter((m) => m.id !== deletedId),
              };
            })
          );
        },
        onPostCommentInsert: (postId, incomingComment) => {
          const applyCommentInsert = (post: SocialPost): SocialPost => {
            if (post.id !== postId) return post;
            const existing = post.comments || [];
            if (existing.some((c) => c.id === incomingComment.id)) return post;

            const optimisticIdx = existing.findIndex(
              (c) =>
                c.id.startsWith('comm_') &&
                c.text === incomingComment.text &&
                (c.mediaUrl || '') === (incomingComment.mediaUrl || '') &&
                c.authorUsername === incomingComment.authorUsername &&
                Math.abs(c.createdTimestamp - incomingComment.createdTimestamp) < 15000
            );

            if (optimisticIdx !== -1) {
              const reconciled = [...existing];
              reconciled[optimisticIdx] = {
                ...reconciled[optimisticIdx],
                ...incomingComment,
              };
              return { ...post, comments: reconciled };
            }

            const nextComments = [...existing, incomingComment];
            return {
              ...post,
              comments: nextComments,
              commentsCount: Math.max(post.commentsCount + 1, nextComments.length),
            };
          };

          setSocialPosts((prev) => prev.map(applyCommentInsert));
          setSelectedPost((prev) => (prev && prev.id === postId ? applyCommentInsert(prev) : prev));
        },
        onPostCommentUpdate: (postId, updatedComment) => {
          const applyCommentUpdate = (post: SocialPost): SocialPost => {
            if (post.id !== postId || !post.comments) return post;
            return {
              ...post,
              comments: post.comments.map((c) =>
                c.id === updatedComment.id
                  ? { ...c, ...updatedComment, hasLiked: c.hasLiked }
                  : c
              ),
            };
          };

          setSocialPosts((prev) => prev.map(applyCommentUpdate));
          setSelectedPost((prev) => (prev && prev.id === postId ? applyCommentUpdate(prev) : prev));
        },
        onPostCommentDelete: (postId, deletedCommentId) => {
          const applyCommentDelete = (post: SocialPost): SocialPost => {
            if (postId && post.id !== postId) return post;
            if (!post.comments) return post;
            const filtered = post.comments.filter((c) => c.id !== deletedCommentId);
            if (filtered.length === post.comments.length) return post;
            return {
              ...post,
              comments: filtered,
              commentsCount: Math.max(0, post.commentsCount - 1),
            };
          };

          setSocialPosts((prev) => prev.map(applyCommentDelete));
          setSelectedPost((prev) => (prev ? applyCommentDelete(prev) : prev));
        },
        onAnonymousMessageInsert: (incomingMsg, meta) => {
          const curUser = userRef.current;
          const curUserLower = (curUser.username || '').toLowerCase();
          const incRecipientLower = (incomingMsg.recipientUsername || '').toLowerCase();
          const isForMe =
            Boolean(curUser.id && meta.recipientUserId && meta.recipientUserId === curUser.id) ||
            Boolean(
              curUserLower &&
                curUserLower !== 'student' &&
                incRecipientLower === curUserLower
            ) ||
            Boolean(curUser.id && meta.senderUserId && meta.senderUserId === curUser.id) ||
            sentMessageIdsRef.current.includes(incomingMsg.id);

          if (!isForMe) return;

          setMessages((prev) => {
            if (prev.some((m) => m.id === incomingMsg.id)) return prev;
            const optIdx = prev.findIndex(
              (m) =>
                m.id.startsWith('msg_') &&
                m.text === incomingMsg.text &&
                (m.recipientUsername || '').toLowerCase() === incRecipientLower &&
                Math.abs(m.createdTimestamp - incomingMsg.createdTimestamp) < 20000
            );
            if (optIdx !== -1) {
              const reconciled = [...prev];
              reconciled[optIdx] = {
                ...reconciled[optIdx],
                ...incomingMsg,
                comments: reconciled[optIdx].comments || incomingMsg.comments,
              };
              return reconciled;
            }
            return [incomingMsg, ...prev];
          });
          queryClient.invalidateQueries({ queryKey: ['bopoi', 'messages'] });
        },
        onAnonymousMessageUpdate: (updatedMsg) => {
          const applyUpdate = (m: AnonymousMessage): AnonymousMessage => {
            if (m.id !== updatedMsg.id) return m;
            return {
              ...m,
              ...updatedMsg,
              comments: m.comments || updatedMsg.comments,
              userReaction: m.userReaction,
            };
          };
          setMessages((prev) => {
            if (!prev.some((m) => m.id === updatedMsg.id)) return prev;
            return prev.map(applyUpdate);
          });
          setSelectedMessage((prev) =>
            prev && prev.id === updatedMsg.id ? applyUpdate(prev) : prev
          );
        },
        onAnonymousMessageDelete: (deletedId) => {
          setMessages((prev) => prev.filter((m) => m.id !== deletedId));
          setSelectedMessage((prev) => (prev && prev.id === deletedId ? null : prev));
        },
        onMessageCommentInsert: (messageId, incomingComment) => {
          const hasParentLocally = allMessagesRef.current.some((m) => m.id === messageId);
          if (!hasParentLocally) {
            queryClient.invalidateQueries({ queryKey: ['bopoi', 'messages'] });
            return;
          }

          const applyCommentInsert = (m: AnonymousMessage): AnonymousMessage => {
            if (m.id !== messageId) return m;
            const existing = m.comments || [];
            if (existing.some((c) => c.id === incomingComment.id)) return m;

            const optIdx = existing.findIndex(
              (c) =>
                c.id.startsWith('c_') &&
                c.authorRole === incomingComment.authorRole &&
                c.text === incomingComment.text &&
                (c.mediaUrl || '') === (incomingComment.mediaUrl || '') &&
                Math.abs(c.createdTimestamp - incomingComment.createdTimestamp) < 20000
            );

            if (optIdx !== -1) {
              const reconciled = [...existing];
              reconciled[optIdx] = {
                ...reconciled[optIdx],
                ...incomingComment,
              };
              return { ...m, comments: reconciled, repliesCount: reconciled.length };
            }

            const nextComments = [...existing, incomingComment];
            return {
              ...m,
              comments: nextComments,
              repliesCount: Math.max(m.repliesCount, nextComments.length),
            };
          };

          setMessages((prev) => prev.map(applyCommentInsert));
          setSelectedMessage((prev) =>
            prev && prev.id === messageId ? applyCommentInsert(prev) : prev
          );
        },
        onMessageCommentUpdate: (messageId, updatedComment) => {
          const applyCommentUpdate = (m: AnonymousMessage): AnonymousMessage => {
            if (m.id !== messageId || !m.comments) return m;
            return {
              ...m,
              comments: m.comments.map((c) =>
                c.id === updatedComment.id ? { ...c, ...updatedComment } : c
              ),
            };
          };
          setMessages((prev) => prev.map(applyCommentUpdate));
          setSelectedMessage((prev) =>
            prev && prev.id === messageId ? applyCommentUpdate(prev) : prev
          );
        },
        onMessageCommentDelete: (messageId, deletedCommentId) => {
          const applyCommentDelete = (m: AnonymousMessage): AnonymousMessage => {
            if (messageId && m.id !== messageId) return m;
            if (!m.comments) return m;
            const filtered = m.comments.filter((c) => c.id !== deletedCommentId);
            if (filtered.length === m.comments.length) return m;
            return { ...m, comments: filtered, repliesCount: filtered.length };
          };
          setMessages((prev) => prev.map(applyCommentDelete));
          setSelectedMessage((prev) => (prev ? applyCommentDelete(prev) : prev));
        },
        onMessageAnswerUpsert: (answer) => {
          setAnswers((prev) => ({
            ...prev,
            [answer.messageId]: answer,
          }));
          setSelectedAnswer((prev) =>
            prev && prev.messageId === answer.messageId ? answer : prev
          );
          setMessages((prev) =>
            prev.map((m) =>
              m.id === answer.messageId ? { ...m, isAnswered: true } : m
            )
          );
        },
        onMessageAnswerDelete: (messageId, answerId) => {
          setAnswers((prev) => {
            const targetKey =
              messageId ||
              Object.keys(prev).find((k) => prev[k]?.id === answerId) ||
              '';
            if (!targetKey || !prev[targetKey]) return prev;
            const next = { ...prev };
            delete next[targetKey];
            return next;
          });
        },
        onNotificationInsert: (incomingNotif) => {
          setNotifications((prev) => {
            if (prev.some((n) => n.id === incomingNotif.id)) return prev;
            return [incomingNotif, ...prev].slice(0, 50);
          });
        },
        onNotificationUpdate: (updatedNotif) => {
          setNotifications((prev) =>
            prev.map((n) => (n.id === updatedNotif.id ? { ...n, ...updatedNotif } : n))
          );
        },
        onRoomPresenceUpsert: (roomId, userId, lastSeenAt) => {
          const now = Date.now();
          const ACTIVE_WINDOW_MS = 2.5 * 60 * 1000;
          if (now - lastSeenAt >= ACTIVE_WINDOW_MS) return;

          setRooms((prev) =>
            prev.map((room) => {
              if (room.id !== roomId) return room;
              const existingMember = (room.activeMembers || []).find(
                (m) => m.userId === userId
              );
              const assigned =
                room.assignedPersonas?.[userId] ||
                (userRef.current.id === userId
                  ? getSavedRoomPersona(roomId, userId, room.assignedPersonas)
                  : null);

              const updatedMember: RoomActiveMember = {
                userId,
                alias:
                  assigned?.alias ||
                  existingMember?.alias ||
                  (userRef.current.id === userId ? userRef.current.displayName : '') ||
                  'Masked Student',
                maskId: assigned?.maskId || existingMember?.maskId || 'masked-student',
                maskEmoji: assigned?.maskEmoji ?? existingMember?.maskEmoji,
                lastSeenAt,
              };

              const freshOthers = (room.activeMembers || []).filter(
                (m) => m.userId !== userId && now - m.lastSeenAt < ACTIVE_WINDOW_MS
              );
              const nextActive = [updatedMember, ...freshOthers].sort(
                (a, b) => b.lastSeenAt - a.lastSeenAt
              );
              return {
                ...room,
                activeMembers: nextActive,
                onlineCount: nextActive.length,
              };
            })
          );
        },
        onRoomPresenceDelete: (roomId, userId) => {
          const now = Date.now();
          const ACTIVE_WINDOW_MS = 2.5 * 60 * 1000;
          setRooms((prev) =>
            prev.map((room) => {
              if (room.id !== roomId) return room;
              const current = room.activeMembers || [];
              const nextActive = current.filter(
                (m) => m.userId !== userId && now - m.lastSeenAt < ACTIVE_WINDOW_MS
              );
              if (
                nextActive.length === current.length &&
                room.onlineCount === nextActive.length
              ) {
                return room;
              }
              return {
                ...room,
                activeMembers: nextActive,
                onlineCount: nextActive.length,
              };
            })
          );
        },
        onRoomUpdate: (roomPatch) => {
          setRooms((prev) =>
            prev.map((room) => {
              if (room.id !== roomPatch.id) return room;
              return {
                ...room,
                ...(roomPatch.name !== undefined ? { name: roomPatch.name } : {}),
                ...(roomPatch.description !== undefined
                  ? { description: roomPatch.description }
                  : {}),
                ...(roomPatch.category !== undefined ? { category: roomPatch.category } : {}),
                ...(roomPatch.iconEmoji !== undefined ? { iconEmoji: roomPatch.iconEmoji } : {}),
                ...(roomPatch.iconBg !== undefined ? { iconBg: roomPatch.iconBg } : {}),
                ...(roomPatch.isLocked !== undefined ? { isLocked: roomPatch.isLocked } : {}),
                ...(roomPatch.isAnonymousOnly !== undefined
                  ? { isAnonymousOnly: roomPatch.isAnonymousOnly }
                  : {}),
                ...(roomPatch.isFeatured !== undefined
                  ? { isFeatured: roomPatch.isFeatured }
                  : {}),
              };
            })
          );
        },
        onRoomDelete: (roomId) => {
          setRooms((prev) => prev.filter((room) => room.id !== roomId));
        },
        onReconnected: () => {
          const now = Date.now();
          if (now - lastStreamReconnectSyncRef.current < 30000) return;
          lastStreamReconnectSyncRef.current = now;
          queryClient.invalidateQueries({
            queryKey: ['bopoi'],
            stale: true,
            refetchType: 'active',
          });
        },
      },
      { authUserId: authUid }
    );
  }, [user.id, isAuthenticated, queryClient]);

  // Subscribe to Supabase Postgres Realtime Changes across all 27 tables with 150ms burst coalescing
  useEffect(() => {
    if (!isSupabaseConfigured) return;
    const pendingGroups = new Set<string>();
    let coalesceTimer: ReturnType<typeof setTimeout> | null = null;

    const flushInvalidations = () => {
      coalesceTimer = null;
      const groups = Array.from(pendingGroups);
      pendingGroups.clear();

      if (groups.includes('socialPosts')) {
        queryClient.invalidateQueries({ queryKey: ['bopoi', 'socialPosts'] });
      }
      if (groups.includes('rooms')) {
        queryClient.invalidateQueries({ queryKey: ['bopoi', 'rooms'] });
      }
      if (groups.includes('messages')) {
        queryClient.invalidateQueries({ queryKey: ['bopoi', 'messages'] });
      }
      if (groups.includes('answers')) {
        queryClient.invalidateQueries({ queryKey: ['bopoi', 'answers'] });
      }
      if (groups.includes('notifications') && user.id) {
        queryClient.invalidateQueries({ queryKey: ['bopoi', 'notifications'] });
      }
      if (groups.includes('profiles')) {
        queryClient.invalidateQueries({ queryKey: ['bopoi', 'profiles'] });
      }
      if (groups.includes('adminData')) {
        syncAdminTablesFromSupabase();
      }
      if (groups.includes('safety') && supabase && user.id) {
        supabase
          .from('user_safety_settings')
          .select(USER_SAFETY_COLUMNS)
          .eq('user_id', user.id)
          .limit(1)
          .then(
            ({ data: safetyRows, error }) => {
              if (error) {
                logSupabaseWarn('realtime_safety_refresh', error);
                return;
              }
              const safetyRow = Array.isArray(safetyRows) ? safetyRows[0] : null;
              if (safetyRow) {
                setSafetySettings({
                  hiddenWords: Array.isArray(safetyRow.hidden_words) ? safetyRow.hidden_words : [],
                  blockedSenders: Array.isArray(safetyRow.blocked_senders)
                    ? safetyRow.blocked_senders
                    : [],
                  allowPublicSharing: safetyRow.allow_public_sharing ?? true,
                });
              }
            },
            (err) => logSupabaseWarn('realtime_safety_refresh_reject', err)
          );
      }
    };

    const scheduleGroupFlush = (group: string) => {
      pendingGroups.add(group);
      if (!coalesceTimer) {
        coalesceTimer = setTimeout(flushInvalidations, 150);
      }
    };

    let lastGlobalReconnectSync = 0;
    const unsubscribe = subscribeToSupabaseRealtime(
      user.id || undefined,
      (table) => {
        if (
          table === 'social_posts' ||
          table === 'poll_options' ||
          table === 'poll_votes' ||
          table === 'post_likes' ||
          table === 'post_bookmarks' ||
          table === 'post_comments' ||
          table === 'post_comment_likes'
        ) {
          scheduleGroupFlush('socialPosts');
        } else if (
          table === 'community_rooms' ||
          table === 'room_memberships' ||
          table === 'room_assigned_personas' ||
          table === 'room_messages' ||
          table === 'room_message_likes' ||
          table === 'room_message_reactions' ||
          table === 'room_presence'
        ) {
          scheduleGroupFlush('rooms');
        } else if (
          table === 'anonymous_messages' ||
          table === 'message_comments' ||
          table === 'moderation_reports'
        ) {
          scheduleGroupFlush('messages');
          scheduleGroupFlush('adminData');
        } else if (table === 'message_answers' || table === 'message_answer_likes') {
          scheduleGroupFlush('answers');
        } else if (table === 'notifications' && user.id) {
          scheduleGroupFlush('notifications');
        } else if (table === 'profiles' || table === 'user_follows') {
          scheduleGroupFlush('profiles');
        } else if (
          table === 'campus_announcements' ||
          table === 'admin_audit_logs' ||
          table === 'platform_settings'
        ) {
          scheduleGroupFlush('adminData');
        } else if (table === 'user_safety_settings' && supabase && user.id) {
          scheduleGroupFlush('safety');
        }
      },
      () => {
        const now = Date.now();
        if (now - lastGlobalReconnectSync < 30000) return;
        lastGlobalReconnectSync = now;
        queryClient.invalidateQueries({
          queryKey: ['bopoi'],
          stale: true,
          refetchType: 'active',
        });
      }
    );

    // Silent background catch-up when returning to the tab, focusing window, or restoring connection
    let lastWakeSync = 0;
    const handleWakeSync = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastWakeSync < 45000) return;
      lastWakeSync = now;
      queryClient.invalidateQueries({
        queryKey: ['bopoi'],
        stale: true,
        refetchType: 'active',
      });
    };
    window.addEventListener('online', handleWakeSync);
    document.addEventListener('visibilitychange', handleWakeSync);

    return () => {
      if (coalesceTimer) clearTimeout(coalesceTimer);
      window.removeEventListener('online', handleWakeSync);
      document.removeEventListener('visibilitychange', handleWakeSync);
      unsubscribe();
    };
  }, [user.id, isAuthenticated, queryClient]);

  // Live Room Presence Heartbeat + Exit Cleanup + Stale Presence Pruner
  useEffect(() => {
    const ACTIVE_WINDOW_MS = 2.5 * 60 * 1000;
    const pruneInterval = window.setInterval(() => {
      const now = Date.now();
      setRooms((prev) => {
        let changed = false;
        const next = prev.map((r) => {
          const members = r.activeMembers || [];
          if (members.length === 0) return r;
          const fresh = members.filter((m) => now - m.lastSeenAt < ACTIVE_WINDOW_MS);
          if (fresh.length !== members.length) {
            changed = true;
            return {
              ...r,
              activeMembers: fresh,
              onlineCount: fresh.length,
            };
          }
          return r;
        });
        return changed ? next : prev;
      });
    }, 30000);
    return () => window.clearInterval(pruneInterval);
  }, []);

  useEffect(() => {
    const activeRoomId = activeView === 'room-detail' ? selectedRoomId : null;
    const uid = user.id || user.username || '';
    const isRealMember = Boolean(
      isAuthenticated && uid && user.username && user.username !== 'student'
    );
    if (!activeRoomId || !isRealMember) return;

    const getPersonaInfo = (): RoomActiveMember => {
      const room = roomsRef.current.find((r) => r.id === activeRoomId);
      const saved = getSavedRoomPersona(activeRoomId, uid, room?.assignedPersonas);
      return {
        userId: uid,
        alias: saved?.alias || user.displayName || 'Masked Student',
        maskId: saved?.maskId || 'masked-student',
        maskEmoji: saved?.maskEmoji,
        lastSeenAt: Date.now(),
      };
    };

    const applyLocalPresence = (present: boolean) => {
      const now = Date.now();
      const member = getPersonaInfo();
      setRooms((prev) =>
        prev.map((r) => {
          if (r.id !== activeRoomId) return r;
          const currentActive = (r.activeMembers || []).filter(
            (m) => m.userId !== uid && now - m.lastSeenAt < 2.5 * 60 * 1000
          );
          const nextActive = present
            ? [{ ...member, lastSeenAt: now }, ...currentActive]
            : currentActive;
          return {
            ...r,
            activeMembers: nextActive,
            onlineCount: nextActive.length,
          };
        })
      );
      realtimeManager.publish('ROOM_PRESENCE_UPDATE', {
        roomId: activeRoomId,
        member,
        isActive: present,
      });
    };

    const sendHeartbeat = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      applyLocalPresence(true);
      if (supabase && /^[0-9a-f-]{36}$/i.test(activeRoomId)) {
        trackSupabaseMutation(
          'room_presence_heartbeat',
          supabase.rpc('room_presence_heartbeat', { p_room_id: activeRoomId })
        );
      }
    };

    sendHeartbeat();
    const hbInterval = window.setInterval(sendHeartbeat, 45000);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        sendHeartbeat();
      }
    };
    const onBeforeUnload = () => {
      if (
        supabase &&
        /^[0-9a-f-]{36}$/i.test(activeRoomId) &&
        /^[0-9a-f-]{36}$/i.test(uid)
      ) {
        trackSupabaseMutation(
          'room_presence_leave_unload',
          supabase
            .from('room_presence')
            .delete()
            .eq('room_id', activeRoomId)
            .eq('user_id', uid)
        );
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('beforeunload', onBeforeUnload);

    return () => {
      window.clearInterval(hbInterval);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('beforeunload', onBeforeUnload);
      applyLocalPresence(false);
      if (
        supabase &&
        /^[0-9a-f-]{36}$/i.test(activeRoomId) &&
        /^[0-9a-f-]{36}$/i.test(uid)
      ) {
        trackSupabaseMutation(
          'room_presence_leave_cleanup',
          supabase
            .from('room_presence')
            .delete()
            .eq('room_id', activeRoomId)
            .eq('user_id', uid)
        );
      }
    };
  }, [activeView, selectedRoomId, user.id, user.username, isAuthenticated]);

  // Persist activeView and selected items to localStorage so reloading any page preserves state
  useEffect(() => {
    safeWriteString('bopoi_active_view', activeView);
  }, [activeView]);

  useEffect(() => {
    if (selectedPost) {
      safeWriteJson('bopoi_selected_post', selectedPost);
    }
  }, [selectedPost]);

  useEffect(() => {
    if (selectedPublicUser) {
      safeWriteJson('bopoi_selected_public_user', selectedPublicUser);
    }
  }, [selectedPublicUser]);

  useEffect(() => {
    if (selectedMessage) {
      safeWriteJson('bopoi_selected_message', selectedMessage);
    }
  }, [selectedMessage]);

  useEffect(() => {
    if (selectedAnswer) {
      safeWriteJson('bopoi_selected_answer', selectedAnswer);
    }
  }, [selectedAnswer]);

  useEffect(() => {
    if (askingRecipient) {
      safeWriteJson('bopoi_asking_recipient', askingRecipient);
    }
  }, [askingRecipient]);

  useEffect(() => {
    if (selectedRoomId && selectedRoomId !== 'detail') {
      safeWriteString('bopoi_selected_room', selectedRoomId);
    } else if (!selectedRoomId && rooms.length > 0) {
      setSelectedRoomId(rooms[0].id);
    }
  }, [selectedRoomId, rooms]);

  // Navigation History Stack for reliable Back button navigation
  const navHistoryRef = useRef<
    {
      view: ActiveAppView;
      roomId?: string | null;
      post?: SocialPost | null;
      publicUser?: CreatorProfile | UserProfile | null;
      scrollY?: number;
      anchorPostId?: string;
      anchorOffsetTop?: number;
    }[]
  >((() => {
    try {
      if (typeof window !== 'undefined') {
        const saved = sessionStorage.getItem('bopoi_nav_history');
        if (saved) {
          const parsed = JSON.parse(saved);
          if (Array.isArray(parsed)) return parsed;
        }
      }
    } catch (err) {
      logClientWarn('read_nav_history', err);
    }
    return [];
  })());

  const pendingScrollRestoreRef = useRef<ScrollRestoreTarget | null>(null);

  const getCurrentWindowScrollY = (): number => {
    if (typeof window === 'undefined') return 0;
    const docTop = document.documentElement ? document.documentElement.scrollTop : 0;
    const bodyTop = document.body ? document.body.scrollTop : 0;
    return Math.max(0, Math.round(window.scrollY || docTop || bodyTop || 0));
  };

  const consumePendingScrollRestore = useCallback(
    (view: ActiveAppView): ScrollRestoreTarget | null => {
      const pending = pendingScrollRestoreRef.current;
      if (!pending || pending.view !== view) return null;
      pendingScrollRestoreRef.current = null;
      return pending;
    },
    []
  );

  const pushNavHistory = (entry: {
    view: ActiveAppView;
    roomId?: string | null;
    post?: SocialPost | null;
    publicUser?: CreatorProfile | UserProfile | null;
    scrollY?: number;
    anchorPostId?: string;
    anchorOffsetTop?: number;
  }) => {
    try {
      const stack = navHistoryRef.current;
      const top = stack[stack.length - 1];
      if (!top || top.view !== entry.view || top.roomId !== entry.roomId) {
        const nextStack = [...stack.slice(-24), entry];
        navHistoryRef.current = nextStack;
        if (typeof window !== 'undefined') {
          sessionStorage.setItem('bopoi_nav_history', JSON.stringify(nextStack));
        }
      } else if (typeof entry.scrollY === 'number') {
        const updatedStack = [
          ...stack.slice(0, -1),
          {
            ...top,
            scrollY: entry.scrollY,
            anchorPostId: entry.anchorPostId,
            anchorOffsetTop: entry.anchorOffsetTop,
          },
        ];
        navHistoryRef.current = updatedStack;
        if (typeof window !== 'undefined') {
          sessionStorage.setItem('bopoi_nav_history', JSON.stringify(updatedStack));
        }
      }
    } catch (err) {
      logClientWarn('push_nav_history', err);
    }
  };

  const setActiveView = (view: ActiveAppView) => {
    const resolvedView: ActiveAppView =
      view === 'admin' && !isAdminUnlockedRef.current ? 'home' : view;
    const outgoingScrollY = getCurrentWindowScrollY();
    const stagedAnchor = consumeStagedScrollAnchor();
    const anchor =
      resolvedView !== activeView ? (stagedAnchor ?? detectVisiblePostAnchor()) : null;
    pendingScrollRestoreRef.current = null;

    if (resolvedView !== activeView) {
      pushNavHistory({
        view: activeView,
        roomId: selectedRoomId,
        post: selectedPost,
        publicUser: selectedPublicUser,
        scrollY: outgoingScrollY,
        anchorPostId: anchor?.anchorPostId,
        anchorOffsetTop: anchor?.anchorOffsetTop,
      });
    }
    setActiveViewState(resolvedView);
    if (resolvedView !== 'post-detail' && resolvedView !== 'poll-detail') {
      setHighlightedCommentId(null);
    }
    try {
      if (typeof window !== 'undefined') {
        isInternalNavRef.current = true;
        safeWriteString('bopoi_active_view', resolvedView);
        if (resolvedView !== activeView) {
          const currentState =
            window.history.state && typeof window.history.state === 'object'
              ? window.history.state
              : { view: activeView, roomId: selectedRoomId, postId: selectedPost?.id };
          window.history.replaceState(
            {
              ...currentState,
              scrollY: outgoingScrollY,
              anchorPostId: anchor?.anchorPostId,
              anchorOffsetTop: anchor?.anchorOffsetTop,
            },
            ''
          );
        }
        const cleanHash =
          resolvedView === 'room-detail' && selectedRoomId
            ? `#room-${selectedRoomId}`
            : (resolvedView === 'post-detail' || resolvedView === 'poll-detail') && selectedPost?.id
            ? `#post-${selectedPost.id}`
            : `#${resolvedView}`;
        window.history.pushState(
          { view: resolvedView, roomId: selectedRoomId, postId: selectedPost?.id, scrollY: 0 },
          '',
          `${window.location.pathname}${cleanHash}`
        );
        if (resolvedView === activeView) {
          window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
        }
        setTimeout(() => {
          isInternalNavRef.current = false;
        }, 60);
      }
    } catch (err) {
      isInternalNavRef.current = false;
      logClientWarn('set_active_view_history', err);
    }
  };

  const goBack = (fallbackView: ActiveAppView = 'home') => {
    try {
      const stack = [...navHistoryRef.current];
      while (stack.length > 0) {
        const popped = stack.pop()!;
        if (
          popped.view !== activeView ||
          (activeView === 'room-detail' && popped.roomId !== selectedRoomId)
        ) {
          navHistoryRef.current = stack;
          if (typeof window !== 'undefined') {
            sessionStorage.setItem('bopoi_nav_history', JSON.stringify(stack));
          }
          const targetScrollY =
            typeof popped.scrollY === 'number' && Number.isFinite(popped.scrollY)
              ? Math.max(0, popped.scrollY)
              : 0;
          pendingScrollRestoreRef.current = {
            view: popped.view,
            scrollY: targetScrollY,
            anchorPostId: popped.anchorPostId,
            anchorOffsetTop: popped.anchorOffsetTop,
          };
          if (popped.roomId) setSelectedRoomId(popped.roomId);
          if (popped.post) setSelectedPost(popped.post);
          if (popped.publicUser) setSelectedPublicUser(popped.publicUser);
          setActiveViewState(popped.view);
          if (typeof window !== 'undefined') {
            isInternalNavRef.current = true;
            safeWriteString('bopoi_active_view', popped.view);
            const cleanHash =
              popped.view === 'room-detail' && popped.roomId
                ? `#room-${popped.roomId}`
                : `#${popped.view}`;
            window.history.replaceState(
              {
                view: popped.view,
                roomId: popped.roomId,
                scrollY: targetScrollY,
                anchorPostId: popped.anchorPostId,
                anchorOffsetTop: popped.anchorOffsetTop,
              },
              '',
              `${window.location.pathname}${cleanHash}`
            );
            setTimeout(() => {
              isInternalNavRef.current = false;
            }, 60);
          }
          return;
        }
      }
    } catch (err) {
      isInternalNavRef.current = false;
      logClientWarn('go_back_history', err);
    }
    setActiveView(fallbackView);
  };

  // Listen to browser hash/popstate changes
  useEffect(() => {
    let isFirstLoad = true;
    if (typeof window !== 'undefined' && 'scrollRestoration' in window.history) {
      window.history.scrollRestoration = 'manual';
    }

    const handleUrlNavigation = (event?: PopStateEvent | HashChangeEvent) => {
      if (isInternalNavRef.current) return;
      try {
        if (event && event.type === 'popstate') {
          const popEvent = event as PopStateEvent;
          if (popEvent.state && popEvent.state.view) {
            const restoredView = popEvent.state.view as ActiveAppView;
            const restoredScrollY =
              typeof popEvent.state.scrollY === 'number' && Number.isFinite(popEvent.state.scrollY)
                ? Math.max(0, popEvent.state.scrollY)
                : 0;
            pendingScrollRestoreRef.current = {
              view: restoredView,
              scrollY: restoredScrollY,
              anchorPostId:
                typeof popEvent.state.anchorPostId === 'string'
                  ? popEvent.state.anchorPostId
                  : undefined,
              anchorOffsetTop:
                typeof popEvent.state.anchorOffsetTop === 'number' &&
                Number.isFinite(popEvent.state.anchorOffsetTop)
                  ? popEvent.state.anchorOffsetTop
                  : undefined,
            };
            const top = navHistoryRef.current[navHistoryRef.current.length - 1];
            if (
              top &&
              top.view === restoredView &&
              (popEvent.state.roomId ?? top.roomId) === top.roomId
            ) {
              const trimmed = navHistoryRef.current.slice(0, -1);
              navHistoryRef.current = trimmed;
              sessionStorage.setItem('bopoi_nav_history', JSON.stringify(trimmed));
            }
            if (popEvent.state.roomId) setSelectedRoomId(popEvent.state.roomId);
            if (popEvent.state.postId) {
              const target = socialPostsRef.current.find((p) => p.id === popEvent.state.postId);
              if (target) setSelectedPost(target);
            }
            setActiveViewState(restoredView);
            safeWriteString('bopoi_active_view', restoredView);
            return;
          }
        }

        const hash = window.location.hash.replace(/^#\/?/, '').trim();
        const params = new URLSearchParams(window.location.search);

        const askParam = isFirstLoad ? params.get('ask') || params.get('user') : null;
        if (
          askParam ||
          hash.startsWith('ask-') ||
          (hash.startsWith('@') && hash.endsWith('/ask'))
        ) {
          if (isFirstLoad && window.location.search) {
            window.history.replaceState(
              { view: 'public-ask' },
              '',
              `${window.location.pathname}#public-ask`
            );
          }
          setActiveViewState('public-ask');
          isFirstLoad = false;
          return;
        }

        let targetPostId = isFirstLoad ? params.get('post') : null;
        const commentParam = isFirstLoad ? params.get('comment') : null;
        if (commentParam) {
          setHighlightedCommentId(commentParam);
        }
        if (
          !targetPostId &&
          hash &&
          hash !== 'post-detail' &&
          hash !== 'poll-detail' &&
          (hash.startsWith('post-') || hash.startsWith('post='))
        ) {
          targetPostId = hash.replace(/^post[-=]/, '');
        }

        if (targetPostId) {
          const target = socialPostsRef.current.find((p) => p.id === targetPostId);
          if (target) {
            setSelectedPost(target);
            const targetView = target.type === 'poll' ? 'poll-detail' : 'post-detail';
            setActiveViewState(targetView);
            if (isFirstLoad && window.location.search) {
              window.history.replaceState(
                { view: targetView, postId: targetPostId },
                '',
                `${window.location.pathname}#post-${targetPostId}`
              );
            }
            isFirstLoad = false;
            return;
          }
        }

        let targetRoomId = isFirstLoad ? params.get('room') : null;
        if (
          !targetRoomId &&
          hash &&
          hash !== 'room-detail' &&
          (hash.startsWith('room-') || hash.startsWith('room='))
        ) {
          targetRoomId = hash.replace(/^room[-=]/, '');
        }

        if (targetRoomId && targetRoomId !== 'detail') {
          setSelectedRoomId(targetRoomId);
          setActiveViewState('room-detail');
          if (isFirstLoad && window.location.search) {
            window.history.replaceState(
              { view: 'room-detail', roomId: targetRoomId },
              '',
              `${window.location.pathname}#room-${targetRoomId}`
            );
          }
          isFirstLoad = false;
          return;
        }

        if (
          hash &&
          !hash.startsWith('post-') &&
          !hash.startsWith('post=') &&
          !hash.startsWith('room-') &&
          !hash.startsWith('room=')
        ) {
          const requestedView = sanitizeActiveView(hash, 'home');
          const safeView: ActiveAppView =
            requestedView === 'admin' && !isAdminUnlockedRef.current ? 'home' : requestedView;
          setActiveViewState(safeView);
          if (safeView !== hash) {
            window.history.replaceState({ view: safeView }, '', `${window.location.pathname}#${safeView}`);
          }
        } else if (isFirstLoad) {
          const rawRestored = sanitizeActiveView(
            safeReadString('bopoi_active_view'),
            getSavedStartupNavView()
          );
          const restored: ActiveAppView =
            rawRestored === 'admin' && !isAdminUnlockedRef.current
              ? getSavedStartupNavView()
              : rawRestored;
          setActiveViewState(restored);
          window.history.replaceState(
            { view: restored },
            '',
            `${window.location.pathname}#${restored}`
          );
        }
        isFirstLoad = false;
      } catch (err) {
        logClientWarn('handle_url_navigation', err);
        isFirstLoad = false;
      }
    };

    handleUrlNavigation();
    window.addEventListener('hashchange', handleUrlNavigation);
    window.addEventListener('popstate', handleUrlNavigation);
    return () => {
      window.removeEventListener('hashchange', handleUrlNavigation);
      window.removeEventListener('popstate', handleUrlNavigation);
    };
  }, []);

  // Debounced sync to localStorage (never call queryClient.setQueryData from useEffect on active query keys,
  // which causes a React 19 useSyncExternalStore updateStoreInstance -> forceStoreRerender infinite loop)
  useEffect(() => {
    const timer = setTimeout(() => {
      safeWriteJson('bopoi_social_posts', socialPosts, { trimArrayMax: 80 });
    }, 400);
    return () => clearTimeout(timer);
  }, [socialPosts]);

  useEffect(() => {
    const timer = setTimeout(() => {
      safeWriteJson('bopoi_rooms', rooms, { trimArrayMax: 50 });
    }, 400);
    return () => clearTimeout(timer);
  }, [rooms]);

  const isAuthScreen =
    activeView === 'register' || (activeView === 'profile' && !isAuthenticated);

  // TanStack Query real-time synchronization (calm intervals; Realtime pushes live updates, paused on auth screens so login/signup get full DB headroom)
  const { data: queriedPosts } = useQuery({
    queryKey: ['bopoi', 'socialPosts', user.id],
    queryFn: () => fetchSyncedSocialPosts(user.id || undefined),
    enabled: !isAuthScreen,
    staleTime: 60000,
    refetchInterval: 180000,
    refetchIntervalInBackground: false,
  });

  const { data: queriedRooms } = useQuery({
    queryKey: ['bopoi', 'rooms', user.id],
    queryFn: () => fetchSyncedRooms(user.id || undefined),
    enabled: !isAuthScreen,
    staleTime: 45000,
    refetchInterval:
      activeView === 'rooms' || activeView === 'room-detail' ? 45000 : 180000,
    refetchIntervalInBackground: false,
  });

  const { data: queriedMessages } = useQuery({
    queryKey: ['bopoi', 'messages', user.id],
    queryFn: () => fetchSyncedMessages(user.id || undefined),
    enabled:
      !isAuthScreen &&
      (isAuthenticated || activeView === 'inbox' || activeView === 'message-detail'),
    staleTime: 45000,
    refetchInterval:
      activeView === 'inbox' || activeView === 'message-detail' ? 45000 : 180000,
    refetchIntervalInBackground: false,
  });

  // Silent background sync on view navigation only if cached view data is stale
  useEffect(() => {
    if (!isSupabaseConfigured || isAuthScreen) return;
    if (activeView === 'inbox' || activeView === 'message-detail') {
      queryClient.invalidateQueries({ queryKey: ['bopoi', 'messages'], stale: true, refetchType: 'active' });
      queryClient.invalidateQueries({ queryKey: ['bopoi', 'answers'], stale: true, refetchType: 'active' });
    } else if (activeView === 'rooms' || activeView === 'room-detail') {
      queryClient.invalidateQueries({ queryKey: ['bopoi', 'rooms'], stale: true, refetchType: 'active' });
    }
  }, [activeView, selectedRoomId, selectedMessage?.id, queryClient, isAuthScreen]);

  const { data: queriedAnswers } = useQuery({
    queryKey: ['bopoi', 'answers'],
    queryFn: () => fetchSyncedAnswers(),
    enabled: !isAuthScreen,
    staleTime: 60000,
    refetchInterval: 180000,
    refetchIntervalInBackground: false,
  });

  const { data: queriedNotifications } = useQuery({
    queryKey: ['bopoi', 'notifications', user.id],
    queryFn: () => fetchSupabaseNotifications(user.id || undefined),
    enabled: Boolean(
      isSupabaseConfigured &&
        isAuthenticated &&
        !isAuthScreen &&
        user.id &&
        user.username &&
        user.username !== 'student'
    ),
    staleTime: 45000,
    refetchInterval: 120000,
    refetchIntervalInBackground: false,
  });

  useQuery({
    queryKey: ['bopoi', 'adminAndReports', user.id, isAdminUnlocked, activeView === 'admin'],
    queryFn: async () => {
      await syncAdminTablesFromSupabase();
      return true;
    },
    enabled: !isAuthScreen,
    staleTime: 90000,
    refetchInterval: activeView === 'admin' ? 90000 : 300000,
    refetchIntervalInBackground: false,
  });

  const { data: queriedProfiles } = useQuery({
    queryKey: ['bopoi', 'profiles', user.id, user.username],
    queryFn: () =>
      fetchSupabaseProfiles(
        user.id || undefined,
        user.username && user.username !== 'student' ? user.username : undefined
      ),
    enabled: !isAuthScreen,
    staleTime: 90000,
    refetchInterval: 300000,
    refetchIntervalInBackground: false,
  });

  useEffect(() => {
    if (!queriedNotifications) return;
    setNotifications((prev) =>
      areNotificationsEqualFast(prev, queriedNotifications) ? prev : queriedNotifications
    );
  }, [queriedNotifications]);

  useEffect(() => {
    if (!queriedProfiles) return;
    setAccounts(queriedProfiles.profiles);
    setCreators(queriedProfiles.creators);
    if (queriedProfiles.followEdges) {
      setFollowEdges(queriedProfiles.followEdges);
    }
    if (isAuthenticated && user.username && user.username !== 'student') {
      const targetUserLower = (user.username || '').toLowerCase();
      const myProfile = queriedProfiles.profiles.find(
        (p) =>
          p.id === user.id ||
          (targetUserLower && (p.username || '').toLowerCase() === targetUserLower)
      );
      if (myProfile) {
        setUser((prev) => {
          if (
            prev.followersCount === myProfile.followersCount &&
            prev.followingCount === myProfile.followingCount &&
            prev.linkActive === myProfile.linkActive &&
            Boolean(prev.isVerified) === Boolean(myProfile.isVerified) &&
            Boolean(prev.isSuspended) === Boolean(myProfile.isSuspended)
          ) {
            return prev;
          }
          return {
            ...prev,
            followersCount: myProfile.followersCount,
            followingCount: myProfile.followingCount,
            linkActive: myProfile.linkActive,
            isVerified: myProfile.isVerified,
            isSuspended: myProfile.isSuspended,
          };
        });
      }
    }
    setSelectedPublicUser((prevPub) => {
      if (!prevPub) return null;
      const pubLower = (prevPub.username || '').toLowerCase();
      const updatedCreator = queriedProfiles.creators.find(
        (c) =>
          c.id === prevPub.id ||
          (pubLower && (c.username || '').toLowerCase() === pubLower)
      );
      if (updatedCreator) {
        return {
          ...prevPub,
          followersCount: updatedCreator.followersCount ?? 0,
          followingCount: updatedCreator.followingCount ?? 0,
          ...('isFollowing' in prevPub ? { isFollowing: updatedCreator.isFollowing } : {}),
        };
      }
      const updatedProfile = queriedProfiles.profiles.find(
        (p) =>
          p.id === prevPub.id ||
          (pubLower && (p.username || '').toLowerCase() === pubLower)
      );
      if (updatedProfile) {
        return {
          ...prevPub,
          followersCount: updatedProfile.followersCount,
          followingCount: updatedProfile.followingCount,
        };
      }
      return prevPub;
    });
  }, [queriedProfiles, isAuthenticated, user.id, user.username]);

  useEffect(() => {
    if (!queriedPosts) return;
    setSocialPosts((prev) => {
      const now = Date.now();
      // Preserve any in-flight optimistic posts created in the last 12 seconds not yet in server response
      const inFlightPosts = prev.filter(
        (p) =>
          p.id.startsWith('post_') &&
          now - p.createdTimestamp < 12000 &&
          !queriedPosts.some(
            (qp) =>
              qp.id === p.id ||
              (qp.content === p.content &&
                qp.authorUsername === p.authorUsername &&
                Math.abs(qp.createdTimestamp - p.createdTimestamp) < 15000)
          )
      );

      // Preserve any in-flight optimistic comments and poll votes on existing posts
      const mergedPosts = queriedPosts.map((qp) => {
        const localPost = prev.find((lp) => lp.id === qp.id);
        let nextPost = qp;

        const pendingVote = pendingPollVotesRef.current[qp.id];
        if (pendingVote) {
          if (qp.userVotedOptionId === pendingVote.optionId) {
            delete pendingPollVotesRef.current[qp.id];
          } else if (
            now - pendingVote.ts < 8000 &&
            localPost?.pollOptions &&
            localPost.userVotedOptionId === pendingVote.optionId
          ) {
            nextPost = {
              ...nextPost,
              pollOptions: localPost.pollOptions,
              pollTotalVotes: localPost.pollTotalVotes,
              userVotedOptionId: localPost.userVotedOptionId,
            };
          } else if (now - pendingVote.ts >= 8000) {
            delete pendingPollVotesRef.current[qp.id];
          }
        }

        if (!localPost?.comments?.length) return nextPost;
        const serverComments = nextPost.comments || [];
        const inFlightComments = localPost.comments.filter(
          (c) =>
            c.id.startsWith('comm_') &&
            now - c.createdTimestamp < 12000 &&
            !serverComments.some(
              (sc) =>
                sc.id === c.id ||
                (sc.text === c.text &&
                  sc.authorUsername === c.authorUsername &&
                  Math.abs(sc.createdTimestamp - c.createdTimestamp) < 15000)
            )
        );
        if (inFlightComments.length === 0) return nextPost;
        const combined = [...serverComments, ...inFlightComments];
        return {
          ...nextPost,
          comments: combined,
          commentsCount: Math.max(nextPost.commentsCount, combined.length),
        };
      });

      const finalPosts = [...inFlightPosts, ...mergedPosts];
      if (arePostsEqualFast(prev, finalPosts)) return prev;
      return finalPosts;
    });
    // Also keep selectedPost updated if open
    setSelectedPost((prevSelected) => {
      if (!prevSelected) return null;
      const matched = queriedPosts.find((p) => p.id === prevSelected.id);
      if (!matched) return prevSelected;
      const now = Date.now();
      let nextSelected = matched;

      const pendingVote = pendingPollVotesRef.current[matched.id];
      if (
        pendingVote &&
        matched.userVotedOptionId !== pendingVote.optionId &&
        now - pendingVote.ts < 8000 &&
        prevSelected.pollOptions &&
        prevSelected.userVotedOptionId === pendingVote.optionId
      ) {
        nextSelected = {
          ...nextSelected,
          pollOptions: prevSelected.pollOptions,
          pollTotalVotes: prevSelected.pollTotalVotes,
          userVotedOptionId: prevSelected.userVotedOptionId,
        };
      }

      const localComments = prevSelected.comments || [];
      const serverComments = nextSelected.comments || [];
      const inFlight = localComments.filter(
        (c) =>
          c.id.startsWith('comm_') &&
          now - c.createdTimestamp < 12000 &&
          !serverComments.some(
            (sc) =>
              sc.id === c.id ||
              (sc.text === c.text &&
                sc.authorUsername === c.authorUsername &&
                Math.abs(sc.createdTimestamp - c.createdTimestamp) < 15000)
          )
      );
      if (inFlight.length === 0) return nextSelected;
      const combined = [...serverComments, ...inFlight];
      return {
        ...nextSelected,
        comments: combined,
        commentsCount: Math.max(nextSelected.commentsCount, combined.length),
      };
    });
  }, [queriedPosts]);

  useEffect(() => {
    if (!queriedRooms) return;
    setRooms((prev) => {
      const now = Date.now();
      const userKey = user.id || user.username || 'guest';
      const localMemberships = getLocalRoomMemberships(userKey);

      const inFlightRooms = prev.filter(
        (r) =>
          r.id.startsWith('room_') &&
          (now - (r.createdTimestamp || 0) < 12000 || r.isCustomRoom) &&
          !queriedRooms.some(
            (qr) =>
              qr.id === r.id ||
              (qr.name || '').trim().toLowerCase() === (r.name || '').trim().toLowerCase()
          )
      );

      const mergedRooms = queriedRooms.map((qr) => {
        const localRoom = prev.find((lr) => lr.id === qr.id);
        const effectiveIsJoined =
          localMemberships[qr.id] !== undefined
            ? localMemberships[qr.id]
            : Boolean(qr.isJoined || localRoom?.isJoined);

        const baseRoom: CommunityRoom =
          effectiveIsJoined !== Boolean(qr.isJoined)
            ? { ...qr, isJoined: effectiveIsJoined }
            : qr;

        if (!localRoom?.messages?.length) return baseRoom;
        const serverMsgs = baseRoom.messages || [];
        const inFlightMsgs = localRoom.messages.filter(
          (m) =>
            m.id.startsWith('rm_') &&
            !serverMsgs.some(
              (sm) =>
                sm.id === m.id ||
                (sm.text === m.text &&
                  (sm.mediaUrl || '') === (m.mediaUrl || '') &&
                  sm.authorName === m.authorName &&
                  Math.abs(sm.createdTimestamp - m.createdTimestamp) < 120000)
            )
        );
        if (inFlightMsgs.length === 0) return baseRoom;
        return {
          ...baseRoom,
          messages: [...serverMsgs, ...inFlightMsgs],
        };
      });

      const finalRooms = [...inFlightRooms, ...mergedRooms];
      if (areRoomsEqualFast(prev, finalRooms)) return prev;
      return finalRooms;
    });
  }, [queriedRooms, user.id, user.username]);

  useEffect(() => {
    if (!queriedMessages) return;
    const mergeInFlightMessagesAndComments = (
      prevList: AnonymousMessage[],
      serverList: AnonymousMessage[]
    ): AnonymousMessage[] => {
      const now = Date.now();
      const inFlightMessages = prevList.filter(
        (m) =>
          m.id.startsWith('msg_') &&
          now - m.createdTimestamp < 15000 &&
          !serverList.some(
            (sm) =>
              sm.id === m.id ||
              (sm.text === m.text &&
                sm.recipientUsername.toLowerCase() === m.recipientUsername.toLowerCase() &&
                Math.abs(sm.createdTimestamp - m.createdTimestamp) < 20000)
          )
      );

      const mergedServer = serverList.map((qm) => {
        const localMsg = prevList.find((lm) => lm.id === qm.id);
        if (!localMsg?.comments?.length) return qm;
        const serverComments = qm.comments || [];
        const inFlightComments = localMsg.comments.filter(
          (c) =>
            c.id.startsWith('c_') &&
            now - c.createdTimestamp < 15000 &&
            !serverComments.some(
              (sc) =>
                sc.id === c.id ||
                (sc.text === c.text &&
                  (sc.mediaUrl || '') === (c.mediaUrl || '') &&
                  sc.authorRole === c.authorRole &&
                  Math.abs(sc.createdTimestamp - c.createdTimestamp) < 20000)
            )
        );
        if (inFlightComments.length === 0) return qm;
        const combined = [...serverComments, ...inFlightComments];
        return {
          ...qm,
          comments: combined,
          repliesCount: Math.max(qm.repliesCount, combined.length),
        };
      });

      return [...inFlightMessages, ...mergedServer];
    };

    let mergedForSelected: AnonymousMessage[] = queriedMessages;
    setMessages((prev) => {
      const merged = mergeInFlightMessagesAndComments(prev, queriedMessages);
      mergedForSelected = merged;
      if (areMessagesEqualFast(prev, merged)) return prev;
      return merged;
    });
    setSelectedMessage((prevMsg) => {
      if (!prevMsg) return null;
      return mergedForSelected.find((m) => m.id === prevMsg.id) || prevMsg;
    });
  }, [queriedMessages]);

  useEffect(() => {
    if (!queriedAnswers) return;
    setAnswers((prev) => {
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(queriedAnswers);
      if (
        prevKeys.length === nextKeys.length &&
        prevKeys.every(
          (k) =>
            prev[k]?.id === queriedAnswers[k]?.id &&
            prev[k]?.likes === queriedAnswers[k]?.likes &&
            prev[k]?.isPublic === queriedAnswers[k]?.isPublic &&
            prev[k]?.isDraft === queriedAnswers[k]?.isDraft &&
            prev[k]?.answerText === queriedAnswers[k]?.answerText
        )
      ) {
        return prev;
      }
      return queriedAnswers;
    });
  }, [queriedAnswers]);

  // Centralized WebSocket Manager event listener for instant cross-tab / real-time updates
  useEffect(() => {
    return realtimeManager.onEvent((packet) => {
      const { type, payload } = packet;
      if (type === 'ROOM_MESSAGE_NEW' && payload) {
        const { roomId, message } = payload;
        if (roomId && message) {
          setRooms((prev) =>
            prev.map((r) => {
              if (r.id !== roomId) return r;
              if (r.messages?.some((m) => m.id === message.id)) return r;
              return {
                ...r,
                messages: [...(r.messages || []), message],
              };
            })
          );
        } else {
          queryClient.invalidateQueries({ queryKey: ['bopoi', 'rooms'] });
        }
      } else if (type === 'ROOM_CREATED' && payload?.room) {
        const { room } = payload;
        setRooms((prev) => {
          if (prev.some((r) => r.id === room.id)) return prev;
          return [room, ...prev];
        });
      } else if (type === 'ROOM_PRESENCE_UPDATE' && payload?.roomId && payload?.member) {
        const { roomId, member, isActive } = payload;
        const now = Date.now();
        setRooms((prev) =>
          prev.map((r) => {
            if (r.id !== roomId) return r;
            const filtered = (r.activeMembers || []).filter(
              (m) => m.userId !== member.userId && now - m.lastSeenAt < 2.5 * 60 * 1000
            );
            const nextActive = isActive
              ? [{ ...member, lastSeenAt: now }, ...filtered]
              : filtered;
            return {
              ...r,
              activeMembers: nextActive,
              onlineCount: nextActive.length,
            };
          })
        );
      } else if (type === 'ROOM_JOINED' && payload?.roomId) {
        queryClient.invalidateQueries({ queryKey: ['bopoi', 'rooms'] });
      } else if (type === 'ROOM_PERSONA_ASSIGNED' && payload?.roomId && payload?.persona) {
        const { roomId, persona } = payload;
        setRooms((prev) =>
          prev.map((r) => {
            if (r.id !== roomId) return r;
            return {
              ...r,
              assignedPersonas: {
                ...(r.assignedPersonas || {}),
                [persona.userId]: persona,
              },
            };
          })
        );
      } else if (type === 'POSTS_UPDATED') {
        queryClient.invalidateQueries({ queryKey: ['bopoi', 'socialPosts'] });
      } else if (type === 'ROOMS_UPDATED') {
        queryClient.invalidateQueries({ queryKey: ['bopoi', 'rooms'] });
      } else if (type === 'MESSAGES_UPDATED') {
        queryClient.invalidateQueries({ queryKey: ['bopoi', 'messages'] });
      } else if (type === 'ANSWERS_UPDATED') {
        queryClient.invalidateQueries({ queryKey: ['bopoi', 'answers'] });
      } else if (type === 'FOLLOWS_UPDATED') {
        setFollowEdges(getLocalFollowEdges());
        queryClient.invalidateQueries({ queryKey: ['bopoi', 'profiles'] });
      }
    });
  }, [queryClient]);

  useEffect(() => {
    safeWriteJson('bopoi_creators', creators, { trimArrayMax: 150 });
  }, [creators]);

  useEffect(() => {
    const sanitizedAccounts = accounts.map((acc) =>
      sanitizeUserForLocalStorage({
        ...acc,
        email: acc.id === user.id ? acc.email : '',
      })
    );
    safeWriteJson('bopoi_accounts', sanitizedAccounts, { trimArrayMax: 100 });
  }, [accounts, user.id]);

  useEffect(() => {
    safeWriteJson('bopoi_authenticated', isAuthenticated);
  }, [isAuthenticated]);

  useEffect(() => {
    safeWriteJson('bopoi_sent_message_ids', sentMessageIds, { trimArrayMax: 200 });
  }, [sentMessageIds]);

  useEffect(() => {
    if (!isAuthenticated || !user.id || !user.username || user.username === 'student') return;
    safeWriteJson('bopoi_user', sanitizeUserForLocalStorage(user));
    syncCharacterToBackendStore({
      userId: user.id,
      username: user.username,
      avatarUrl: user.avatarUrl,
      moodId: characterMood,
    });
    setAccounts((prev) => {
      const exists = prev.some((a) => a.username.toLowerCase() === user.username.toLowerCase());
      if (exists) {
        return prev.map((a) =>
          a.username.toLowerCase() === user.username.toLowerCase() ? user : a
        );
      }
      return [user, ...prev];
    });
  }, [user, characterMood, isAuthenticated]);

  const syncCharacterConfig = (avatarUrl: string, moodId?: string) => {
    const nextMood = moodId || characterMood;
    const finalAvatar = applyMoodToAvatarUrl(avatarUrl, nextMood, user.username);
    syncCharacterToBackendStore({
      userId: user.id,
      username: user.username,
      avatarUrl: finalAvatar,
      moodId: nextMood,
    });
    updateProfile({ avatarUrl: finalAvatar });
  };

  const setCharacterMood = (moodId: string) => {
    const valid = CHARACTER_MOODS.find((m) => m.id === moodId || m.eyesId === moodId);
    if (!valid) return;
    setCharacterMoodState(valid.id);
    safeWriteString('bopoi_character_mood', valid.id);
    const updatedAvatar = applyMoodToAvatarUrl(user.avatarUrl, valid.id, user.username);
    syncCharacterToBackendStore({
      userId: user.id,
      username: user.username,
      avatarUrl: updatedAvatar,
      moodId: valid.id,
    });
    setUser((prev) => ({ ...prev, avatarUrl: updatedAvatar }));
    if (supabase && user.id && /^[0-9a-f-]{36}$/i.test(user.id)) {
      trackSupabaseMutation(
        'update_character_mood',
        supabase
          .from('profiles')
          .update({ avatar_url: updatedAvatar, character_mood: valid.id })
          .eq('id', user.id)
      );
    }
    realtimeManager.publish('CHARACTER_MOOD_UPDATED', {
      username: user.username,
      moodId: valid.id,
      avatarUrl: updatedAvatar,
    });
  };

  useEffect(() => {
    safeWriteJson('bopoi_messages', allMessages, { trimArrayMax: 150 });
  }, [allMessages]);

  useEffect(() => {
    safeWriteJson('bopoi_answers', answers);
  }, [answers]);

  useEffect(() => {
    safeWriteJson('bopoi_safety', safetySettings);
  }, [safetySettings]);

  const lastToastRef = useRef<Map<string, number>>(new Map());
  const lastStreamReconnectSyncRef = useRef(0);
  const mutationGuardRef = useRef(createMutationLockGuard(60));

  const acquireMutationLock = (key: string, windowMs: number = 1500): boolean => {
    return mutationGuardRef.current.acquire(key, windowMs);
  };

  const showToast = (message: string, type: 'success' | 'info' | 'error' = 'info') => {
    const cleanMsg = String(message || '').trim();
    if (!cleanMsg) return;
    const now = Date.now();
    const prevShownAt = lastToastRef.current.get(cleanMsg) || 0;
    if (now - prevShownAt < 2500) return;
    lastToastRef.current.set(cleanMsg, now);

    const id = Math.random().toString(36).substring(2, 9);
    setToasts((prev) => [...prev.slice(-2), { id, message: cleanMsg, type }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3200);
  };

  const isUserLoggedIn = Boolean(isAuthenticated && user.username && user.username !== 'student');

  // Active user's received messages
  const messages = isUserLoggedIn
    ? allMessages.filter(
        (m) => (m.recipientUsername || '').toLowerCase() === (user.username || '').toLowerCase()
      )
    : [];

  const visibleNotifications = isUserLoggedIn ? notifications : [];
  const unreadCount = messages.filter((m) => !m.isRead && !m.isReported).length;
  const userModerationReports = React.useMemo(() => {
    if (!isUserLoggedIn) return [];
    const uname = (user.username || '').toLowerCase();
    return moderationReports.filter((r) => {
      if (user.id && r.reporterUserId && r.reporterUserId === user.id) return true;
      if (uname && r.reporterUsername && r.reporterUsername.toLowerCase() === uname) return true;
      return false;
    });
  }, [moderationReports, isUserLoggedIn, user.id, user.username]);
  const unreadReportsCount = React.useMemo(
    () =>
      userModerationReports.reduce(
        (acc, rep) => acc + getUnreadReportCountForReporter(rep),
        0
      ),
    [userModerationReports]
  );
  const unreadNotificationsCount = visibleNotifications.filter((n) => !n.isRead).length;

  const markNotificationsRead = (notificationId?: string) => {
    setNotifications((prev) =>
      prev.map((n) =>
        !notificationId || n.id === notificationId ? { ...n, isRead: true } : n
      )
    );
    if (supabase && user.id && /^[0-9a-f-]{36}$/i.test(user.id)) {
      trackSupabaseMutation(
        'mark_notifications_read',
        supabase.rpc('mark_notifications_read', {
          p_notification_id: notificationId || null,
        })
      );
    }
  };

  const findBlockedWord = (rawText: string): string | null => {
    const lower = rawText.toLowerCase();
    const allBlocked = [
      ...(platformSettings.globalBlockedWords || []),
      ...(safetySettings.hiddenWords || []),
    ];
    for (const word of allBlocked) {
      const clean = word?.trim().toLowerCase();
      if (clean && lower.includes(clean)) {
        return clean;
      }
    }
    return null;
  };

  const canUserWrite = (actionLabel: string = 'perform this action'): boolean => {
    if (user.isSuspended) {
      showToast(
        `Your account is currently suspended (${user.suspensionReason || 'Community policy violation'}).`,
        'error'
      );
      return false;
    }
    if (platformSettings.maintenanceMode && !isAdminUnlocked) {
      showToast(
        `Platform is currently in Maintenance Mode (read-only). Cannot ${actionLabel} right now.`,
        'error'
      );
      return false;
    }
    return true;
  };

  const sendAnonymousMessage = (recipientUsername: string, text: string) => {
    const trimmed = text.trim();
    if (!trimmed) {
      return { success: false, error: 'Please enter a message before sending.' };
    }

    if (trimmed.length > 500) {
      return { success: false, error: 'Message cannot exceed 500 characters.' };
    }

    if (platformSettings.maintenanceMode && !isAdminUnlocked) {
      return {
        success: false,
        error: 'Platform is temporarily in Maintenance Mode (read-only). Please try again shortly.',
      };
    }

    if (user.isSuspended) {
      return {
        success: false,
        error: `Your account is suspended (${user.suspensionReason || 'Policy violation'}).`,
      };
    }

    const blockedWord = findBlockedWord(trimmed);
    if (blockedWord) {
      return {
        success: false,
        error: `This message contains a prohibited word ("${blockedWord}") and cannot be delivered.`,
      };
    }

    const cleanRecipient = recipientUsername.replace(/^@/, '').toLowerCase().trim();
    const recipientAcc = accounts.find((a) => a.username.toLowerCase() === cleanRecipient);

    if (!acquireMutationLock(`anon_msg:${cleanRecipient}:${trimmed.slice(0, 64)}`, 1500)) {
      return { success: false, error: 'Message already being delivered.' };
    }

    if (recipientAcc?.isSuspended) {
      return {
        success: false,
        error: 'This recipient account is currently suspended and cannot receive messages.',
      };
    }

    if (
      (recipientAcc && recipientAcc.linkActive === false) ||
      (!user.linkActive && cleanRecipient === user.username.toLowerCase())
    ) {
      return {
        success: false,
        error: 'This link is temporarily paused by the recipient.',
      };
    }

    const tempId = `msg_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const newMessage: AnonymousMessage = {
      id: tempId,
      recipientUsername,
      text: trimmed,
      createdAt: 'Just now',
      createdTimestamp: Date.now(),
      isRead: false,
      isAnswered: false,
      likes: 0,
      repliesCount: 0,
      comments: [],
    };

    setMessages((prev) => [newMessage, ...prev]);
    setSentMessageIds((prev) => [tempId, ...prev]);
    setLastSentMessageId(tempId);

    if (supabase) {
      const senderToken = getOrCreateAnonymousSenderToken();
      supabase
        .rpc('send_anonymous_message', {
          p_recipient_username: recipientUsername,
          p_text: trimmed,
          p_sender_token: senderToken,
        })
        .then(({ data: realId, error }) => {
          if (!error && realId) {
            const realIdStr = String(realId);
            setMessages((prev) =>
              prev.map((m) => (m.id === tempId ? { ...m, id: realIdStr } : m))
            );
            setSelectedMessage((prev) =>
              prev && prev.id === tempId ? { ...prev, id: realIdStr } : prev
            );
            setSentMessageIds((prev) =>
              prev.map((id) => (id === tempId ? realIdStr : id))
            );
            setLastSentMessageId((prev) => (prev === tempId ? realIdStr : prev));
            realtimeManager.publish('MESSAGES_UPDATED', { messageId: realIdStr });
            queryClient.invalidateQueries({ queryKey: ['bopoi', 'messages'] });
          }
        });
    }

    showToast('Anonymous message delivered!', 'success');
    return { success: true, messageId: tempId };
  };

  const markAsRead = (messageId: string) => {
    setMessages((prev) =>
      prev.map((m) =>
        m.id === messageId ? { ...m, isRead: true, readAt: m.readAt || 'Just now' } : m
      )
    );
    if (supabase && /^[0-9a-f-]{36}$/i.test(messageId)) {
      trackSupabaseMutation(
        'mark_message_read',
        supabase
          .from('anonymous_messages')
          .update({ is_read: true, read_at: new Date().toISOString() })
          .eq('id', messageId)
      );
    }
  };

  const resolveConvoViewerRole = (
    msg: AnonymousMessage,
    viewerRole?: 'recipient' | 'sender'
  ): 'recipient' | 'sender' => {
    if (viewerRole) return viewerRole;
    if (
      user.username &&
      msg.recipientUsername &&
      msg.recipientUsername.toLowerCase() === user.username.toLowerCase()
    ) {
      return 'recipient';
    }
    if (sentMessageIds.includes(msg.id)) {
      return 'sender';
    }
    return 'recipient';
  };

  const getUnreadConvoCount = (
    msg: AnonymousMessage,
    viewerRole?: 'recipient' | 'sender'
  ): number => {
    const comments = msg.comments || [];
    if (comments.length === 0) return 0;

    const role = resolveConvoViewerRole(msg, viewerRole);
    const viewerKey =
      role === 'recipient'
        ? `rec:${(user.username || msg.recipientUsername || 'owner').toLowerCase()}`
        : `snd:${msg.id}`;
    const lastReadTs =
      typeof readConvoMap[`${viewerKey}:ts:${msg.id}`] === 'number'
        ? (readConvoMap[`${viewerKey}:ts:${msg.id}`] as number)
        : 0;

    return comments.filter((comm) => {
      // Only count messages sent by the OTHER person in the 1-on-1 convo
      if (role === 'recipient') {
        const isSentByRecipient =
          comm.authorRole === 'recipient' ||
          (!comm.isAnonymous && comm.authorRole !== 'sender') ||
          Boolean(user.displayName && comm.authorName === user.displayName);
        if (isSentByRecipient) return false;
      } else {
        const isSentBySender =
          comm.authorRole === 'sender' ||
          (comm.isAnonymous && comm.authorRole !== 'recipient');
        if (isSentBySender) return false;
      }

      // Check if this incoming convo message has already been opened/read by the viewer
      if (comm.isRead) return false;
      if (readConvoMap[`${viewerKey}:c:${comm.id}`]) return false;
      if (lastReadTs > 0 && (comm.createdTimestamp || 0) <= lastReadTs) return false;

      return true;
    }).length;
  };

  const markConvoAsRead = (messageId: string, viewerRole?: 'recipient' | 'sender') => {
    const targetMsg =
      allMessages.find((m) => m.id === messageId) ||
      (selectedMessage?.id === messageId ? selectedMessage : undefined);
    const role = targetMsg
      ? resolveConvoViewerRole(targetMsg, viewerRole)
      : viewerRole || 'recipient';
    const viewerKey =
      role === 'recipient'
        ? `rec:${(user.username || targetMsg?.recipientUsername || 'owner').toLowerCase()}`
        : `snd:${messageId}`;

    setReadConvoMap((prev) => {
      const comments = targetMsg?.comments || [];
      const tsKey = `${viewerKey}:ts:${messageId}`;
      const prevTs = typeof prev[tsKey] === 'number' ? (prev[tsKey] as number) : 0;
      const maxCommentTs = comments.reduce(
        (acc, c) => Math.max(acc, c.createdTimestamp || 0),
        0
      );
      const allIdsMarked = comments.every((c) => Boolean(prev[`${viewerKey}:c:${c.id}`]));
      if (prevTs > 0 && prevTs >= maxCommentTs && allIdsMarked) {
        return prev;
      }
      const next: Record<string, number | boolean> = {
        ...prev,
        [tsKey]: Math.max(Date.now(), maxCommentTs),
      };
      comments.forEach((c) => {
        next[`${viewerKey}:c:${c.id}`] = true;
      });
      return next;
    });
  };

  const toggleLinkActive = () => {
    const willBeActive = !user.linkActive;
    requestConfirm({
      badge: 'Anonymous Link Status',
      title: willBeActive ? 'Reopen your anonymous link?' : 'Pause your anonymous link?',
      description: willBeActive
        ? `Reopening bopoi.com/@${user.username}/ask will allow anyone with your link to submit new anonymous questions again.`
        : `Pausing bopoi.com/@${user.username}/ask will temporarily stop visitors from sending you new anonymous questions until you turn it back on.`,
      confirmLabel: willBeActive ? 'Yes, Reopen Link' : 'Yes, Pause Link',
      variant: willBeActive ? 'primary' : 'warning',
      icon: willBeActive ? 'unlock' : 'lock',
      onConfirm: () => {
        setUser((prev) => {
          const nextState = !prev.linkActive;
          if (supabase && prev.id && /^[0-9a-f-]{36}$/i.test(prev.id)) {
            trackSupabaseMutation(
              'toggle_link_active',
              supabase
                .from('profiles')
                .update({ link_active: nextState })
                .eq('id', prev.id)
            );
          }
          showToast(
            nextState
              ? 'Your link is now active and receiving messages!'
              : 'Your link has been paused. Visitors cannot submit messages.',
            nextState ? 'success' : 'info'
          );
          return { ...prev, linkActive: nextState };
        });
      },
    });
  };

  const saveAnswer = (
    messageId: string,
    answerText: string,
    isPublic: boolean,
    isDraft: boolean = false
  ) => {
    const targetMsg = allMessages.find((m) => m.id === messageId) || selectedMessage;
    const existingAnswer =
      answers[messageId] ||
      (selectedAnswer?.messageId === messageId ? selectedAnswer : undefined);
    const questionText =
      targetMsg?.text || existingAnswer?.questionText || 'Anonymous Question';

    const answerRecord: MessageAnswer = {
      id: existingAnswer?.id || `ans_${Date.now()}`,
      messageId,
      questionText,
      answerText: answerText.trim(),
      createdAt: existingAnswer?.createdAt || 'Just now',
      isPublic,
      isDraft,
      likes: existingAnswer?.likes || 0,
      authorDisplayName: user.displayName,
      authorUsername: user.username,
    };

    const nextAnswersMap = { ...answers, [messageId]: answerRecord };
    setAnswers((prev) => ({ ...prev, [messageId]: answerRecord }));
    queryClient.setQueryData(['bopoi', 'answers'], nextAnswersMap);
    if (selectedAnswer?.messageId === messageId) {
      setSelectedAnswer(answerRecord);
    }
    setMessages((prev) =>
      prev.map((m) =>
        m.id === messageId ? { ...m, isRead: true, isAnswered: !isDraft } : m
      )
    );

    const sb = supabase;
    if (
      sb &&
      user.id &&
      /^[0-9a-f-]{36}$/i.test(user.id) &&
      /^[0-9a-f-]{36}$/i.test(messageId)
    ) {
      sb
        .from('message_answers')
        .upsert(
          {
            message_id: messageId,
            author_user_id: user.id,
            author_username: user.username,
            author_display_name: user.displayName,
            question_text: questionText,
            answer_text: answerText.trim(),
            is_public: isPublic,
            is_draft: isDraft,
          },
          { onConflict: 'message_id' }
        )
        .then(async ({ error }) => {
          if (error) {
            await sb
              .from('message_answers')
              .update({
                answer_text: answerText.trim(),
                is_public: isPublic,
                is_draft: isDraft,
              })
              .eq('message_id', messageId);
          }
          queryClient.invalidateQueries({ queryKey: ['bopoi', 'answers'] });
        });
    }

    showToast(
      isDraft
        ? 'Draft saved successfully.'
        : isPublic
        ? 'Response saved and shared on your profile!'
        : 'Q&A card removed from your public profile.',
      isDraft || isPublic ? 'success' : 'info'
    );
  };

  const executeDeleteMessage = (messageId: string, silentToast: boolean = false) => {
    setMessages((prev) => prev.filter((m) => m.id !== messageId));
    setAnswers((prev) => {
      const next = { ...prev };
      delete next[messageId];
      return next;
    });
    if (selectedMessage?.id === messageId) {
      setSelectedMessage(null);
      if (activeView === 'message-detail') {
        setActiveView('inbox');
      }
    }
    if (supabase && /^[0-9a-f-]{36}$/i.test(messageId)) {
      trackSupabaseMutation(
        'delete_anonymous_message',
        supabase
          .from('anonymous_messages')
          .delete()
          .eq('id', messageId)
      );
    }
    if (!silentToast) {
      showToast('Message removed from inbox', 'info');
    }
  };

  const deleteMessage = (messageId: string) => {
    const targetMsg =
      allMessages.find((m) => m.id === messageId) ||
      (selectedMessage?.id === messageId ? selectedMessage : undefined);
    const snippet = targetMsg?.text
      ? `"${targetMsg.text.slice(0, 70)}${targetMsg.text.length > 70 ? '...' : ''}"`
      : 'this anonymous message';

    requestConfirm({
      badge: 'Inbox Action',
      title: 'Delete this anonymous message?',
      description: `Are you sure you want to permanently remove ${snippet} from your inbox? Any private 1-on-1 replies on this message will also be removed.`,
      confirmLabel: 'Yes, Delete Message',
      variant: 'danger',
      icon: 'delete',
      onConfirm: () => {
        executeDeleteMessage(messageId);
      },
    });
  };

  const openReportModal = (target: ReportModalTarget) => {
    if (!requireAuth('submit a campus safety report')) return;
    setReportModalTarget(target);
  };

  const closeReportModal = () => {
    setReportModalTarget(null);
  };

  const openTicketInSettings = (reportId?: string) => {
    setReportModalTarget(null);
    setActiveReportTicketId(reportId || '__LIST__');
    setActiveView('profile');
  };

  const persistNewReportToBackends = (newReport: ModerationReport, skipSupabaseInsert = false) => {
    const envelope = serializeReportCaseEnvelope(newReport);

    if (typeof fetch !== 'undefined' && !isNavigatorOffline() && !isApiRouteUnavailable('/api/reports/create')) {
      getSupabaseAuthHeaders()
        .then((authHeaders) =>
          resilientFetch<any>(
            '/api/reports/create',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authHeaders },
              body: JSON.stringify({ report: newReport }),
            },
            { timeoutMs: 12000 }
          )
        )
        .then((res) => {
          markApiRouteUnavailable('/api/reports/create', res.status);
          if (res.status === 429) {
            showToast(res.error || 'Too many reports submitted. Please wait a moment.', 'error');
            return;
          }
          const data = res.data;
          if (res.ok && data?.id && data.id !== newReport.id) {
            setModerationReports((prev) =>
              prev.map((r) =>
                r.id === newReport.id
                  ? {
                      ...r,
                      id: data.id,
                      ticketMessages: (r.ticketMessages || []).map((m) => ({
                        ...m,
                        reportId: data.id,
                      })),
                    }
                  : r
              )
            );
            setActiveReportTicketId((curr) => (curr === newReport.id ? data.id : curr));
          }
          broadcastReportSync();
        })
        .catch((err) => {
          logClientWarn('create_report_api', err);
          broadcastReportSync();
        });
    } else {
      broadcastReportSync();
    }

    if (supabase && !skipSupabaseInsert) {
      supabase
        .from('moderation_reports')
        .insert({
          reporter_user_id: user.id && /^[0-9a-f-]{36}$/i.test(user.id) ? user.id : null,
          reporter_username: user.username || 'student',
          target_type: newReport.targetType,
          target_id: newReport.targetId,
          reason: newReport.reason,
          admin_notes: envelope,
        })
        .select('id')
        .limit(1)
        .then(
          ({ data }) => {
            const inserted = Array.isArray(data) ? data[0] : null;
            if (inserted?.id && inserted.id !== newReport.id) {
              setModerationReports((prev) =>
                prev.map((r) =>
                  r.id === newReport.id
                    ? {
                        ...r,
                        id: inserted.id,
                        ticketMessages: (r.ticketMessages || []).map((m) => ({
                          ...m,
                          reportId: inserted.id,
                        })),
                      }
                    : r
                )
              );
              setActiveReportTicketId((curr) => (curr === newReport.id ? inserted.id : curr));
            }
            syncAdminTablesFromSupabase();
          },
          (err) => logSupabaseWarn('persist_moderation_report', err)
        );
    }
  };

  const sendReportChatMessage = (
    reportId: string,
    text: string,
    senderRole: 'reporter' | 'moderator'
  ): boolean => {
    const cleanText = text.trim();
    if (!cleanText) return false;
    const targetReport = moderationReports.find((r) => r.id === reportId);
    if (!targetReport) return false;

    if (senderRole === 'reporter' && targetReport.status !== 'pending') {
      showToast('This ticket has already been closed. Open a new ticket if needed.', 'info');
      return false;
    }

    const now = Date.now();
    const newMsg: ReportChatMessage = {
      id: `rcm_${now}_${Math.random().toString(36).slice(2, 6)}`,
      reportId,
      senderRole,
      senderName:
        senderRole === 'moderator'
          ? user.displayName
            ? `${user.displayName} (Mod)`
            : 'Campus Moderator'
          : user.displayName || (user.username ? `@${user.username}` : 'Student'),
      senderUsername: user.username || undefined,
      text: cleanText,
      createdAt: 'Just now',
      createdTimestamp: now,
    };

    const existingMsgs = targetReport.ticketMessages && targetReport.ticketMessages.length > 0
      ? targetReport.ticketMessages
      : [
          {
            id: `init_${targetReport.id}`,
            reportId: targetReport.id,
            senderRole: 'reporter' as const,
            senderName: targetReport.reporterUsername
              ? `@${targetReport.reporterUsername}`
              : 'Student',
            senderUsername: targetReport.reporterUsername,
            text: targetReport.reason,
            createdAt: targetReport.createdAt || 'Just now',
            createdTimestamp: targetReport.createdTimestamp || now - 1000,
          },
        ];

    const updatedReport: ModerationReport = {
      ...targetReport,
      ticketMessages: [...existingMsgs, newMsg],
      ...(senderRole === 'reporter'
        ? { reporterLastReadAt: now }
        : { moderatorLastReadAt: now }),
    };

    setModerationReports((prev) =>
      prev.map((r) => (r.id === reportId ? updatedReport : r))
    );

    const envelope = serializeReportCaseEnvelope(updatedReport);

    if (typeof fetch !== 'undefined' && !isNavigatorOffline() && !isApiRouteUnavailable('/api/reports/message')) {
      getSupabaseAuthHeaders()
        .then((authHeaders) =>
          resilientFetch(
            '/api/reports/message',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authHeaders },
              body: JSON.stringify({
                reportId,
                message: newMsg,
                fullReport: updatedReport,
              }),
            },
            { timeoutMs: 12000 }
          )
        )
        .then((res) => {
          markApiRouteUnavailable('/api/reports/message', res.status);
          if (res.status === 429) {
            showToast(res.error || 'Sending messages too quickly. Please wait a moment.', 'error');
          }
          broadcastReportSync();
        })
        .catch((err) => {
          logClientWarn('send_report_message_api', err);
          broadcastReportSync();
        });
    } else {
      broadcastReportSync();
    }

    if (supabase && /^[0-9a-f-]{36}$/i.test(reportId)) {
      supabase
        .from('moderation_reports')
        .update({ admin_notes: envelope })
        .eq('id', reportId)
        .then(() => {
          syncAdminTablesFromSupabase();
        });

      if (
        senderRole === 'moderator' &&
        updatedReport.reporterUserId &&
        /^[0-9a-f-]{36}$/i.test(updatedReport.reporterUserId)
      ) {
        trackSupabaseMutation(
          'notify_report_reply',
          supabase.from('notifications').insert({
            recipient_user_id: updatedReport.reporterUserId,
            type: 'report_reply',
            title: 'Moderator replied to your ticket',
            body: cleanText.slice(0, 120),
            target_view: 'inbox',
            target_id: reportId,
            actor_name: 'Campus Moderation',
            actor_username: user.username || 'moderator',
            is_anonymous: false,
          })
        );
      }
    }

    if (senderRole === 'moderator') {
      recordAdminAudit(
        'reply_report_chat',
        targetReport.targetType || 'report',
        reportId,
        `Sent moderator reply on ticket ${reportId.slice(0, 10)}`
      );
      showToast('Reply sent to reporter inbox', 'success');
    }

    return true;
  };

  const markReportChatRead = (reportId: string, viewerRole: 'reporter' | 'moderator') => {
    const now = Date.now();
    setModerationReports((prev) =>
      prev.map((r) => {
        if (r.id !== reportId) return r;
        const currentRead =
          viewerRole === 'reporter' ? r.reporterLastReadAt || 0 : r.moderatorLastReadAt || 0;
        const latestMsgTs = Math.max(
          0,
          ...(r.ticketMessages || []).map((m) => m.createdTimestamp || 0)
        );
        if (currentRead >= latestMsgTs && currentRead > 0) return r;
        return viewerRole === 'reporter'
          ? { ...r, reporterLastReadAt: now }
          : { ...r, moderatorLastReadAt: now };
      })
    );
    if (typeof fetch !== 'undefined' && !isNavigatorOffline() && !isApiRouteUnavailable('/api/reports/read')) {
      getSupabaseAuthHeaders()
        .then((authHeaders) =>
          resilientFetch(
            '/api/reports/read',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authHeaders },
              body: JSON.stringify({ reportId, viewerRole, timestamp: now }),
            },
            { timeoutMs: 8000 }
          )
        )
        .then((res) => markApiRouteUnavailable('/api/reports/read', res.status))
        .catch((err) => logClientWarn('mark_report_read_api', err));
    }
  };

  const reportMessage = (messageId: string, reason: string, details?: string): ModerationReport => {
    const existingDuplicate = moderationReports.find(
      (r) => r.targetType === 'anonymous_message' && r.targetId === messageId
    );
    if (
      existingDuplicate &&
      !acquireMutationLock(`report_msg:${messageId}:${reason}`, 1500)
    ) {
      return existingDuplicate;
    }
    const targetMsg = allMessages.find((m) => m.id === messageId);
    const fullReason = details?.trim() ? `${reason} — ${details.trim()}` : reason;
    const now = Date.now();
    const reportId = `rep_${now}`;

    setMessages((prev) =>
      prev.map((m) => (m.id === messageId ? { ...m, isReported: true, reportReason: fullReason } : m))
    );

    const newReport: ModerationReport = {
      id: reportId,
      reporterUserId: user.id || undefined,
      reporterUsername: user.username || 'student',
      targetType: 'anonymous_message',
      targetId: messageId,
      targetPreview: targetMsg?.text ? targetMsg.text.slice(0, 140) : undefined,
      reason: fullReason,
      status: 'pending',
      reporterLastReadAt: now,
      ticketMessages: [
        {
          id: `rcm_init_${now}`,
          reportId,
          senderRole: 'reporter',
          senderName: user.displayName || (user.username ? `@${user.username}` : 'Student'),
          senderUsername: user.username || undefined,
          text: fullReason,
          createdAt: 'Just now',
          createdTimestamp: now,
        },
      ],
      createdAt: 'Just now',
      createdTimestamp: now,
    };

    setModerationReports((prev) => [newReport, ...prev]);

    const useRpc = Boolean(supabase && /^[0-9a-f-]{36}$/i.test(messageId));
    if (useRpc && supabase) {
      supabase
        .rpc('report_or_block_message', {
          p_message_id: messageId,
          p_reason: fullReason,
          p_block_sender: false,
        })
        .then(() => {
          syncAdminTablesFromSupabase();
        });
    }
    persistNewReportToBackends(newReport, useRpc);

    showToast('Report opened! You can chat with moderators in Settings.', 'success');
    return newReport;
  };

  const blockSender = (messageId: string) => {
    requestConfirm({
      badge: 'Safety Shield',
      title: 'Block this anonymous sender?',
      description:
        'Blocking this sender will permanently delete this message and prevent their device token from sending you future anonymous messages.',
      confirmLabel: 'Yes, Block Sender',
      variant: 'danger',
      icon: 'shield',
      onConfirm: () => {
        setSafetySettings((prev) => ({
          ...prev,
          blockedSenders: [...prev.blockedSenders, `sender_${messageId}`],
        }));
        if (supabase && /^[0-9a-f-]{36}$/i.test(messageId)) {
          trackSupabaseMutation(
            'block_anon_sender',
            supabase.rpc('report_or_block_message', {
              p_message_id: messageId,
              p_reason: 'Blocked by recipient',
              p_block_sender: true,
            })
          );
        }
        executeDeleteMessage(messageId, true);
        showToast('Sender blocked from submitting future messages.', 'info');
      },
    });
  };

  const unblockSender = (senderId: string) => {
    requestConfirm({
      badge: 'Safety Shield',
      title: 'Unblock this anonymous sender?',
      description:
        'Are you sure you want to unblock this sender? They will be able to send anonymous messages to your link again.',
      confirmLabel: 'Yes, Unblock',
      variant: 'warning',
      icon: 'unlock',
      onConfirm: () => {
        const nextBlocked = safetySettings.blockedSenders.filter((s) => s !== senderId);
        setSafetySettings((prev) => ({
          ...prev,
          blockedSenders: nextBlocked,
        }));
        if (supabase && user.id && /^[0-9a-f-]{36}$/i.test(user.id)) {
          trackSupabaseMutation(
            'unblock_anon_sender',
            supabase
              .from('user_safety_settings')
              .upsert({ user_id: user.id, blocked_senders: nextBlocked }, { onConflict: 'user_id' })
          );
        }
        showToast('Sender unblocked.', 'info');
      },
    });
  };

  const clearBlockedSenders = () => {
    requestConfirm({
      badge: 'Safety Shield',
      title: 'Unblock all blocked senders?',
      description: `Are you sure you want to unblock all ${safetySettings.blockedSenders.length} blocked sender(s)?`,
      confirmLabel: 'Yes, Unblock All',
      variant: 'warning',
      icon: 'unlock',
      onConfirm: () => {
        setSafetySettings((prev) => ({
          ...prev,
          blockedSenders: [],
        }));
        if (supabase && user.id && /^[0-9a-f-]{36}$/i.test(user.id)) {
          trackSupabaseMutation(
            'clear_blocked_senders',
            supabase
              .from('user_safety_settings')
              .upsert({ user_id: user.id, blocked_senders: [] }, { onConflict: 'user_id' })
          );
        }
        showToast('All blocked senders cleared.', 'info');
      },
    });
  };

  const submitSupportTicket = (subject: string, message: string): ModerationReport | null => {
    const cleanSubject = subject.trim() || 'General Question';
    const cleanMessage = message.trim();
    if (!cleanMessage) return null;
    if (!acquireMutationLock(`support:${cleanSubject}:${cleanMessage.slice(0, 48)}`, 1500)) {
      return null;
    }
    const now = Date.now();
    const ticketId = `support_${now}`;
    const fullReason = `[${cleanSubject}] ${cleanMessage}`;
    const newTicketReport: ModerationReport = {
      id: ticketId,
      reporterUserId: user.id || undefined,
      reporterUsername: user.username || 'student',
      targetType: 'support_ticket',
      targetId: ticketId,
      targetPreview: cleanSubject,
      reason: fullReason,
      status: 'pending',
      reporterLastReadAt: now,
      ticketMessages: [
        {
          id: `rcm_init_${now}`,
          reportId: ticketId,
          senderRole: 'reporter',
          senderName: user.displayName || (user.username ? `@${user.username}` : 'Student'),
          senderUsername: user.username || undefined,
          text: fullReason,
          createdAt: 'Just now',
          createdTimestamp: now,
        },
      ],
      createdAt: 'Just now',
      createdTimestamp: now,
    };
    setModerationReports((prev) => [newTicketReport, ...prev]);
    const existing = safeReadJsonArray<Record<string, any>>('bopoi_support_tickets', []);
    safeWriteJson(
      'bopoi_support_tickets',
      [
        {
          id: ticketId,
          username: user.username,
          subject: cleanSubject,
          message: cleanMessage,
          createdAt: new Date().toISOString(),
        },
        ...existing,
      ],
      { trimArrayMax: 50 }
    );
    persistNewReportToBackends(newTicketReport, false);
    showToast(`Ticket opened (${cleanSubject}). Chat with moderators in Settings!`, 'success');
    return newTicketReport;
  };

  const updateProfile = (updates: Partial<UserProfile>) => {
    const {
      isAdmin: _ignoreAdmin,
      role: _ignoreRole,
      isVerified: _ignoreVerified,
      isSuspended: _ignoreSuspended,
      suspensionReason: _ignoreReason,
      ...safeUpdates
    } = updates;

    setUser((prev) => {
      const next = { ...prev, ...safeUpdates };
      if (supabase && prev.id && /^[0-9a-f-]{36}$/i.test(prev.id)) {
        trackSupabaseMutation(
          'update_profile',
          supabase
            .from('profiles')
            .update({
              display_name: next.displayName,
              username: next.username,
              avatar_url: next.avatarUrl,
              bio: next.bio,
              campus: next.campus,
              link_active: next.linkActive,
              custom_prompt: next.customPrompt,
            })
            .eq('id', prev.id)
        );
      }
      if (safeUpdates.avatarUrl || safeUpdates.displayName || safeUpdates.username) {
        setSocialPosts((posts) =>
          posts.map((p) => {
            const isOwnPost =
              !p.isAnonymous &&
              (p.authorUserId === prev.id ||
                p.authorUsername.toLowerCase() === prev.username.toLowerCase());
            const updatedComments = p.comments?.map((c) =>
              !c.isAnonymous && c.authorUsername.toLowerCase() === prev.username.toLowerCase()
                ? {
                    ...c,
                    authorAvatar: next.avatarUrl,
                    authorName: next.displayName,
                    authorUsername: next.username,
                  }
                : c
            );
            if (!isOwnPost) {
              return updatedComments ? { ...p, comments: updatedComments } : p;
            }
            return {
              ...p,
              authorAvatar: next.avatarUrl,
              authorName: next.displayName,
              authorUsername: next.username,
              comments: updatedComments,
            };
          })
        );
      }
      return next;
    });
    showToast('Profile updated successfully!', 'success');
  };

  const addHiddenWord = (word: string) => {
    const trimmed = word.trim().toLowerCase();
    if (!trimmed || safetySettings.hiddenWords.includes(trimmed)) return;
    const nextWords = [...safetySettings.hiddenWords, trimmed];
    setSafetySettings((prev) => ({
      ...prev,
      hiddenWords: nextWords,
    }));
    if (supabase && user.id && /^[0-9a-f-]{36}$/i.test(user.id)) {
      trackSupabaseMutation(
        'add_hidden_word',
        supabase
          .from('user_safety_settings')
          .upsert({ user_id: user.id, hidden_words: nextWords }, { onConflict: 'user_id' })
      );
    }
    showToast(`Added "${trimmed}" to blocked words list.`, 'success');
  };

  const removeHiddenWord = (word: string) => {
    requestConfirm({
      badge: 'Safety Filter',
      title: `Remove "${word}" from filter?`,
      description: `Are you sure you want to remove "${word}" from your blocked words list? Messages containing this word will no longer be automatically blocked.`,
      confirmLabel: 'Remove Word',
      variant: 'warning',
      icon: 'delete',
      onConfirm: () => {
        const nextWords = safetySettings.hiddenWords.filter((w) => w !== word);
        setSafetySettings((prev) => ({
          ...prev,
          hiddenWords: nextWords,
        }));
        if (supabase && user.id && /^[0-9a-f-]{36}$/i.test(user.id)) {
          trackSupabaseMutation(
            'remove_hidden_word',
            supabase
              .from('user_safety_settings')
              .upsert({ user_id: user.id, hidden_words: nextWords }, { onConflict: 'user_id' })
          );
        }
        showToast(`Removed "${word}" from filter.`, 'info');
      },
    });
  };

  const copyUserLink = async (usernameOverride?: string): Promise<boolean> => {
    const targetUsername = usernameOverride || user.username;
    const linkUrl =
      typeof window !== 'undefined'
        ? `${window.location.origin}/?ask=${targetUsername}#public-ask`
        : `https://bopoi.com/@${targetUsername}/ask`;
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(linkUrl);
        showToast(`Link for @${targetUsername} copied! Share on WhatsApp or IG`, 'success');
        return true;
      }
    } catch (err) {
      logClientWarn('copy_user_link', err);
    }
    showToast(`Link: ${linkUrl}`, 'info');
    return true;
  };

  const openPublicAskFor = (recipient?: UserProfile | CreatorProfile | string | null) => {
    if (!recipient) {
      setAskingRecipient(user);
      setActiveView('public-ask');
      return;
    }
    if (typeof recipient === 'string') {
      const clean = recipient.replace(/^@/, '').trim().toLowerCase();
      const foundAcc = accounts.find((a) => a.username.toLowerCase() === clean);
      const foundCreator = creators.find((c) => c.username.toLowerCase() === clean);
      setAskingRecipient(
        foundAcc ||
          foundCreator || {
            id: `usr_${clean}`,
            username: clean,
            displayName: clean.split('_')[0].replace(/^\w/, (c) => c.toUpperCase()),
            email: '',
            avatarUrl: serializeCharacterConfig(generateDeterministicCharacter(clean)),
            bio: 'Send me an anonymous message on Bopoi!',
            linkActive: true,
            followersCount: 0,
            followingCount: 0,
            campus: 'Chrisland University',
          }
      );
      setActiveView('public-ask');
      return;
    }
    setAskingRecipient(recipient);
    setActiveView('public-ask');
  };


  const requireAuth = (actionDescription: string = 'use this feature'): boolean => {
    if (isUserLoggedIn) return true;
    showToast(`Please sign in to ${actionDescription}.`, 'info');
    setActiveView('profile');
    return false;
  };

  const toggleAnswerLike = (messageId: string) => {
    if (!requireAuth('like answers')) return;
    const existing = answers[messageId];
    if (!existing) return;
    setAnswers((prev) => ({
      ...prev,
      [messageId]: {
        ...existing,
        likes: existing.likes + 1,
      },
    }));
    if (supabase && /^[0-9a-f-]{36}$/i.test(existing.id)) {
      trackSupabaseMutation(
        'toggle_answer_like',
        supabase.rpc('toggle_answer_like', { p_answer_id: existing.id })
      );
    }
  };

  const loginAccount = async (
    usernameOrEmail: string,
    password?: string,
    options?: { deferCommit?: boolean }
  ): Promise<{
    success: boolean;
    error?: string;
    user?: UserProfile;
    commit?: () => void;
  }> => {
    const query = usernameOrEmail.replace(/^@/, '').trim().toLowerCase();
    if (!query) {
      return { success: false, error: 'Please enter your username or email.' };
    }

    const found = accounts.find(
      (a) =>
        (a.username || '').toLowerCase() === query ||
        (a.email || '').toLowerCase() === query
    );

    const sb = supabase;
    if (sb) {
      if (!password || !password.trim()) {
        return { success: false, error: 'Please enter your account password to sign in.' };
      }

      if (options?.deferCommit) {
        pendingAuthTransitionRef.current = true;
        pendingAuthTransitionSinceRef.current = Date.now();
      }

      try {
        let targetEmail = query.includes('@') ? query : (found?.email || '').trim().toLowerCase();
        let preloadedProfile: any = null;
        let resolvedFromProfile = false;
        let data: { user: any; session: any } = { user: null, session: null };
        let error: any = null;
        let handledByServerLogin = false;

        try {
          const serverRes = await withAuthTimeout(
            fetch('/api/auth/login', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ identifier: query, password }),
            }),
            12000,
            'Request timed out — please check your connection and try again.'
          );

          if (serverRes.ok) {
            const payload = (await serverRes.json()) as {
              ok?: boolean;
              session?: { access_token?: string; refresh_token?: string };
              user?: any;
              profile?: any;
            };
            if (payload?.ok && payload.session?.access_token && payload.session?.refresh_token) {
              const setRes = await sb.auth.setSession({
                access_token: payload.session.access_token,
                refresh_token: payload.session.refresh_token,
              });
              data = {
                user: setRes.data?.user || payload.user,
                session: setRes.data?.session || payload.session,
              };
              preloadedProfile = payload.profile || null;
              if (payload.user?.email) targetEmail = String(payload.user.email).toLowerCase();
              handledByServerLogin = Boolean(data.user && data.session);
            }
          } else if (serverRes.status !== 404 && serverRes.status !== 405) {
            const errPayload = (await serverRes.json().catch(() => ({}))) as {
              fallbackToClient?: boolean;
              error?: string;
            };
            if (!errPayload?.fallbackToClient) {
              pendingAuthTransitionRef.current = false;
              pendingAuthTransitionSinceRef.current = 0;
              return {
                success: false,
                error:
                  errPayload?.error ||
                  (serverRes.status === 503
                    ? 'Authentication server is temporarily busy. Please try again shortly.'
                    : 'Incorrect username/email or password. Please try again.'),
              };
            }
          }
        } catch (err) {
          logSupabaseWarn('server_login_endpoint', err);
          if (isSupabaseConnectivityError(err)) {
            pendingAuthTransitionRef.current = false;
            pendingAuthTransitionSinceRef.current = 0;
            return {
              success: false,
              error: formatFriendlyAuthError(err, 'login'),
            };
          }
        }

        if (!handledByServerLogin) {
          if (!targetEmail) {
            try {
              const rpcRes = await withAuthTimeout(
                sb.rpc('resolve_login_email', { p_username: query }),
                6000,
                'Request timed out — please check your connection and try again.'
              );
              if (!rpcRes.error && typeof rpcRes.data === 'string' && rpcRes.data.includes('@')) {
                targetEmail = rpcRes.data.trim().toLowerCase();
                resolvedFromProfile = true;
              } else if (rpcRes.error && isSupabaseConnectivityError(rpcRes.error)) {
                pendingAuthTransitionRef.current = false;
                pendingAuthTransitionSinceRef.current = 0;
                logSupabaseWarn('resolve_login_email_rpc', rpcRes.error);
                return {
                  success: false,
                  error: formatFriendlyAuthError(rpcRes.error, 'login'),
                };
              }
            } catch (err) {
              logSupabaseWarn('resolve_login_email_rpc', err);
              if (isSupabaseConnectivityError(err)) {
                pendingAuthTransitionRef.current = false;
                pendingAuthTransitionSinceRef.current = 0;
                return {
                  success: false,
                  error: formatFriendlyAuthError(err, 'login'),
                };
              }
            }

            if (!targetEmail) {
              const { data: lookupRows, error: lookupError } = await withAuthTimeout(
                sb.from('profiles').select('id, username, email').ilike('username', query).limit(1),
                10000,
                'Request timed out — please check your connection and try again.'
              );
              if (lookupError && isSupabaseConnectivityError(lookupError)) {
                pendingAuthTransitionRef.current = false;
                pendingAuthTransitionSinceRef.current = 0;
                logSupabaseWarn('login_profile_lookup', lookupError);
                return {
                  success: false,
                  error: formatFriendlyAuthError(lookupError, 'login'),
                };
              }
              const lookupRow = Array.isArray(lookupRows) ? lookupRows[0] : null;
              if (lookupRow) {
                preloadedProfile = lookupRow;
                if (lookupRow.email) {
                  targetEmail = String(lookupRow.email).trim().toLowerCase();
                  resolvedFromProfile = true;
                }
              }
            }
          }

          if (!targetEmail) {
            targetEmail = `${query}@anon.bopoi.app`;
          }

          const signInRes = await withAuthTimeout(
            sb.auth.signInWithPassword({
              email: targetEmail,
              password,
            }),
            15000,
            'Request timed out — please check your connection and try again.'
          );
          data = signInRes.data;
          error = signInRes.error;
        }

        // If profiles lookup was empty and user had a legacy @bopoi.edu.ng alias, try that once
        if (
          (error || !data?.user || !data?.session) &&
          !query.includes('@') &&
          !resolvedFromProfile &&
          targetEmail === `${query}@anon.bopoi.app` &&
          (error?.message || '').toLowerCase().includes('invalid login credentials')
        ) {
          const legacyEmail = `${query}@bopoi.edu.ng`;
          const legacyRes = await withAuthTimeout(
            sb.auth.signInWithPassword({
              email: legacyEmail,
              password,
            }),
            10000,
            'Request timed out — please check your connection and try again.'
          );
          if (!legacyRes.error && legacyRes.data?.user && legacyRes.data?.session) {
            data = legacyRes.data;
            error = null;
            targetEmail = legacyEmail;
          }
        }

        if (error || !data?.user || !data?.session) {
          pendingAuthTransitionRef.current = false;
          pendingAuthTransitionSinceRef.current = 0;
          return {
            success: false,
            error: formatFriendlyAuthError(error, 'login'),
          };
        }

        if (data.session?.access_token) {
          lastRealtimeTokenRef.current = data.session.access_token;
          try {
            sb.realtime.setAuth(data.session.access_token);
          } catch (err) {
            logSupabaseWarn('login_realtime_set_auth', err);
          }
        }

        let profileRow =
          preloadedProfile && preloadedProfile.id === data.user.id && preloadedProfile.display_name
            ? preloadedProfile
            : null;
        if (!profileRow) {
          try {
            let profileRes: { data: Record<string, any>[] | null; error: any } = await withAuthTimeout(
              sb.from('profiles').select(SELF_PROFILE_COLUMNS).eq('id', data.user.id).limit(1),
              8000,
              'Profile fetch timed out'
            );
            if (profileRes.error && isMissingColumnError(profileRes.error)) {
              profileRes = await withAuthTimeout(
                sb.from('profiles').select(SELF_PROFILE_CORE_COLUMNS).eq('id', data.user.id).limit(1),
                8000,
                'Profile fetch timed out'
              );
            }
            profileRow = Array.isArray(profileRes.data) ? profileRes.data[0] ?? null : null;
          } catch (err) {
            logSupabaseWarn('login_profile_fetch', err);
            profileRow = null;
          }
        }

        const meta = data.user.user_metadata || {};
        const resolvedUsername =
          profileRow?.username ||
          meta.username ||
          (query.includes('@') ? query.split('@')[0] : query);
        const resolvedDisplayName =
          profileRow?.display_name || meta.display_name || resolvedUsername;

        const loadedUser: UserProfile = {
          id: profileRow?.id || data.user.id,
          username: resolvedUsername,
          displayName: resolvedDisplayName,
          email: profileRow?.email || data.user.email || targetEmail,
          avatarUrl:
            profileRow?.avatar_url ||
            meta.avatar_url ||
            found?.avatarUrl ||
            user.avatarUrl ||
            DEFAULT_GUEST_USER.avatarUrl,
          bio: profileRow?.bio || meta.bio || '',
          linkActive: profileRow?.link_active ?? true,
          followersCount: profileRow?.followers_count ?? 0,
          followingCount: profileRow?.following_count ?? 0,
          campus: profileRow?.campus || meta.campus || 'Chrisland University',
          customPrompt:
            profileRow?.custom_prompt || "There's something you've been wanting to ask...",
          isAdmin: Boolean(profileRow?.is_admin || profileRow?.role === 'admin'),
          isVerified: Boolean(profileRow?.is_verified || profileRow?.is_creator),
          isSuspended: Boolean(profileRow?.is_suspended),
          suspensionReason: profileRow?.suspension_reason || undefined,
          role:
            profileRow?.role ||
            (profileRow?.is_admin ? 'admin' : profileRow?.is_creator ? 'creator' : 'student'),
          onboardingCompleted: Boolean(
            profileRow?.onboarding_completed ?? meta.onboarding_completed ?? true
          ),
        };

        if (!profileRow) {
          trackSupabaseMutation(
            'login_heal_missing_profile',
            sb.from('profiles').upsert(
              {
                id: loadedUser.id,
                username: loadedUser.username,
                display_name: loadedUser.displayName,
                email: loadedUser.email,
                avatar_url: loadedUser.avatarUrl,
                bio: loadedUser.bio,
                campus: loadedUser.campus,
                custom_prompt: loadedUser.customPrompt,
                link_active: true,
                onboarding_completed: loadedUser.onboardingCompleted,
              },
              { onConflict: 'id' }
            )
          );
        }

        const commitLogin = () => {
          pendingAuthTransitionRef.current = false;
          pendingAuthTransitionSinceRef.current = 0;
          const hasPendingPreLogin = isValidStartupNavView(
            safeReadString('bopoi_default_login_view_pending')
          );
          const startupTarget = getSavedStartupNavView(
            loadedUser.id,
            data.user?.user_metadata?.default_login_view
          );
          setDefaultLoginViewState(startupTarget);
          safeWriteString('bopoi_default_login_view', startupTarget);
          safeWriteString(`bopoi_default_login_view_${loadedUser.id}`, startupTarget);
          safeRemoveItem('bopoi_default_login_view_pending');
          if (hasPendingPreLogin && sb) {
            sb.auth
              .updateUser({ data: { default_login_view: startupTarget } })
              .catch((err) => logSupabaseWarn('sync_pending_login_view', err));
          }
          if (userRef.current.id && userRef.current.id !== loadedUser.id) {
            queryClient.cancelQueries({ queryKey: ['bopoi'] });
            queryClient.removeQueries({ queryKey: ['bopoi'] });
          }
          setUser(loadedUser);
          setIsAuthenticated(true);
          setSelectedMessage(null);
          setAccounts((prev) => [
            loadedUser,
            ...prev.filter(
              (a) => (a.username || '').toLowerCase() !== loadedUser.username.toLowerCase()
            ),
          ]);
          setActiveView(startupTarget);
          showToast(
            `Welcome back, ${loadedUser.displayName} (@${loadedUser.username})!`,
            'success'
          );
        };

        if (!options?.deferCommit) {
          commitLogin();
        }

        return {
          success: true,
          user: loadedUser,
          commit: commitLogin,
        };
      } catch (err: any) {
        pendingAuthTransitionRef.current = false;
        pendingAuthTransitionSinceRef.current = 0;
        return {
          success: false,
          error: formatFriendlyAuthError(err, 'login'),
        };
      }
    }

    if (found && !found.isAdmin && found.role !== 'admin') {
      const commitLocalLogin = () => {
        pendingAuthTransitionRef.current = false;
        pendingAuthTransitionSinceRef.current = 0;
        const startupTarget = getSavedStartupNavView(found.id);
        setDefaultLoginViewState(startupTarget);
        safeWriteString('bopoi_default_login_view', startupTarget);
        safeWriteString(`bopoi_default_login_view_${found.id}`, startupTarget);
        safeRemoveItem('bopoi_default_login_view_pending');
        setUser(found);
        setIsAuthenticated(true);
        setSelectedMessage(null);
        setActiveView(startupTarget);
        showToast(`Welcome back, ${found.displayName} (@${found.username})!`, 'success');
      };

      if (!options?.deferCommit) {
        commitLocalLogin();
      }

      return {
        success: true,
        user: found,
        commit: commitLocalLogin,
      };
    }

    return {
      success: false,
      error: `No student account found for "${usernameOrEmail}". Please create your account first.`,
    };
  };

  const registerAccount = async (
    params: {
      displayName: string;
      username: string;
      email: string;
      password?: string;
      campus?: string;
      bio?: string;
      avatarUrl: string;
      selectedTags?: string[];
      facultyId?: string;
    },
    options?: { deferCommit?: boolean }
  ): Promise<{
    success: boolean;
    error?: string;
    requiresEmailConfirmation?: boolean;
    user?: UserProfile;
    commit?: () => void;
  }> => {
    const cleanUsername = params.username
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '');
    if (!cleanUsername || !params.displayName.trim()) {
      return { success: false, error: 'Display name and username are required.' };
    }
    if (cleanUsername.length < 3) {
      return { success: false, error: 'Username must be at least 3 characters long.' };
    }
    if (['student', 'anonymous', 'admin', 'bopoi', 'support'].includes(cleanUsername)) {
      return { success: false, error: 'This username is reserved. Please pick another one.' };
    }
    if (accounts.some((a) => (a.username || '').toLowerCase() === cleanUsername)) {
      return {
        success: false,
        error: `@${cleanUsername} is already taken. Please choose another username.`,
      };
    }
    if (!params.password || params.password.length < 8) {
      return { success: false, error: 'Password must be at least 8 characters long.' };
    }
    const rawEmail = (params.email || '').trim().toLowerCase();
    const isEmailFreeSignup = !rawEmail;
    if (!isEmailFreeSignup && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
      return {
        success: false,
        error: 'Please enter a valid email address or leave email blank.',
      };
    }
    const cleanEmail = rawEmail || `${cleanUsername}@anon.bopoi.app`;
    const fallbackId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `usr_${cleanUsername}_${Date.now().toString(36)}`;

    const newAccount: UserProfile = {
      id: fallbackId,
      username: cleanUsername,
      displayName: params.displayName.trim(),
      email: rawEmail,
      avatarUrl: params.avatarUrl,
      bio: params.bio?.trim() || `Campus student at ${params.campus || 'Chrisland University'}`,
      linkActive: true,
      followersCount: 0,
      followingCount: 0,
      campus: params.campus || 'Chrisland University',
      customPrompt: "There's something you've been wanting to ask...",
      role: 'student',
      isAdmin: false,
      isVerified: false,
      isCreator: false,
      isSuspended: false,
      onboardingCompleted: false,
    };

    const runColdStartActivation = (targetUserId: string) => {
      executeActivationPipeline(
        supabase,
        targetUserId,
        cleanUsername,
        {
          selectedTags:
            params.selectedTags && params.selectedTags.length > 0
              ? params.selectedTags
              : ['Campus Life', 'Relationships', 'Tech & Coding'],
          facultyId: params.facultyId || 'General',
          avatarArchetype: params.avatarUrl || 'default',
          campusId: params.campus || 'Chrisland University',
        },
        creators,
        rooms
      ).then((activation) => {
        if (!activation.success) return;
        if (activation.seededIcebreakers.length > 0) {
          setMessages((prev) => [...activation.seededIcebreakers, ...prev]);
        }
        if (activation.joinedRoomIds.length > 0) {
          const joinedSet = new Set(activation.joinedRoomIds);
          const activationUserKey = targetUserId || cleanUsername || 'guest';
          activation.joinedRoomIds.forEach((rid) => {
            saveLocalRoomMembership(activationUserKey, rid, true);
          });
          setRooms((prev) =>
            prev.map((r) => (joinedSet.has(r.id) ? { ...r, isJoined: true } : r))
          );
        }
      });
    };

    const sb = supabase;
    if (sb) {
      try {
        pendingAuthTransitionRef.current = true;
        pendingAuthTransitionSinceRef.current = Date.now();

        let data: { user: any; session: any } | null = null;
        let error: { message?: string } | null = null;
        let handledByServerSignup = false;

        // For email-free signups, prefer server-side admin provisioning so zero
        // confirmation or bounce emails are ever sent and login works immediately.
        if (
          isEmailFreeSignup &&
          typeof fetch !== 'undefined' &&
          !isNavigatorOffline() &&
          !isApiRouteUnavailable('/api/auth/signup')
        ) {
          try {
            const apiRes = await resilientFetch<any>(
              '/api/auth/signup',
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  displayName: params.displayName.trim(),
                  username: cleanUsername,
                  password: params.password,
                  campus: params.campus || 'Chrisland University',
                  bio: newAccount.bio,
                  avatarUrl: params.avatarUrl,
                }),
              },
              { timeoutMs: 15000 }
            );
            markApiRouteUnavailable('/api/auth/signup', apiRes.status);
            if (apiRes.status === 429) {
              pendingAuthTransitionRef.current = false;
              pendingAuthTransitionSinceRef.current = 0;
              return {
                success: false,
                error:
                  apiRes.error ||
                  'Too many signup attempts. Please wait a minute before trying again.',
              };
            }
            const json = apiRes.data;
            if (json) {
              if (apiRes.ok && json?.ok && json?.authEmail) {
                handledByServerSignup = true;
                const signInRes = await withAuthTimeout(
                  sb.auth.signInWithPassword({
                    email: String(json.authEmail),
                    password: params.password,
                  }),
                  15000,
                  'Request timed out — please check your connection and try again.'
                );
                data = signInRes.data;
                error = signInRes.error;
              } else if (
                json?.unreachable ||
                (!json?.fallbackToClient && apiRes.status >= 400 && apiRes.status < 600)
              ) {
                pendingAuthTransitionRef.current = false;
                pendingAuthTransitionSinceRef.current = 0;
                return {
                  success: false,
                  error:
                    typeof json?.error === 'string' && json.error
                      ? json.error
                      : formatFriendlyAuthError(
                          { status: apiRes.status, message: apiRes.error || '' },
                          'signup',
                          { isEmailFreeSignup, cleanUsername }
                        ),
                };
              }
            }
          } catch (err) {
            logClientWarn('server_signup_fallback', err);
          }
        }

        if (!handledByServerSignup) {
          const signUpRes = await withAuthTimeout(
            sb.auth.signUp({
              email: cleanEmail,
              password: params.password,
              options: {
                data: {
                  username: cleanUsername,
                  display_name: params.displayName.trim(),
                  avatar_url: params.avatarUrl,
                  campus: params.campus || 'Chrisland University',
                  bio: newAccount.bio,
                  onboarding_completed: false,
                  email_optional: isEmailFreeSignup,
                },
              },
            }),
            15000,
            'Request timed out — please check your connection and try again.'
          );
          data = signUpRes.data;
          error = signUpRes.error;
        }

        if (error) {
          pendingAuthTransitionRef.current = false;
          pendingAuthTransitionSinceRef.current = 0;
          return {
            success: false,
            error: formatFriendlyAuthError(error, 'signup', {
              isEmailFreeSignup,
              cleanUsername,
            }),
          };
        }

        if (!data?.user?.id) {
          pendingAuthTransitionRef.current = false;
          pendingAuthTransitionSinceRef.current = 0;
          return {
            success: false,
            error: 'Signup did not return a user account. Please try again.',
          };
        }

        // If Supabase "Confirm email" is ON and no service-role route auto-confirmed it:
        if (!data.session) {
          pendingAuthTransitionRef.current = false;
          pendingAuthTransitionSinceRef.current = 0;
          return {
            success: false,
            requiresEmailConfirmation: !isEmailFreeSignup,
            error: isEmailFreeSignup
              ? 'Email-free signup needs Confirm Email turned off in Supabase Auth (or SUPABASE_SERVICE_ROLE_KEY set on the server). You can add an optional recovery email below to join right now.'
              : `Confirmation link sent to ${cleanEmail}. Verify your email first, then log in!`,
          };
        }

        if (data.session.access_token) {
          lastRealtimeTokenRef.current = data.session.access_token;
          try {
            sb.realtime.setAuth(data.session.access_token);
          } catch (err) {
            logSupabaseWarn('signup_realtime_set_auth', err);
          }
        }

        const resolvedId = data.user.id;
        const realUser: UserProfile = { ...newAccount, id: resolvedId };

        try {
          await withAuthTimeout(
            sb.from('profiles').upsert(
              {
                id: resolvedId,
                username: cleanUsername,
                display_name: realUser.displayName,
                email: cleanEmail,
                avatar_url: realUser.avatarUrl,
                bio: realUser.bio,
                campus: realUser.campus,
                custom_prompt: realUser.customPrompt,
                link_active: true,
                onboarding_completed: false,
              },
              { onConflict: 'id' }
            ),
            8000,
            'Profile creation timed out'
          );
        } catch (err) {
          logSupabaseWarn('signup_profile_upsert', err);
        }

        const commitRegistration = () => {
          pendingAuthTransitionRef.current = false;
          pendingAuthTransitionSinceRef.current = 0;
          safeRemoveItem('bopoi_onboarding_completed');
          queryClient.cancelQueries({ queryKey: ['bopoi'] });
          queryClient.removeQueries({ queryKey: ['bopoi'] });
          setUser(realUser);
          setIsAuthenticated(true);
          setAccounts((prev) => {
            const filtered = prev.filter(
              (a) => (a.username || '').toLowerCase() !== cleanUsername
            );
            return [realUser, ...filtered];
          });
          runColdStartActivation(resolvedId);
          setActiveView('onboarding');
          showToast(`Account @${cleanUsername} created! Welcome to your campus guide.`, 'success');
        };

        if (!options?.deferCommit) {
          commitRegistration();
        }

        return {
          success: true,
          user: realUser,
          commit: commitRegistration,
        };
      } catch (err: any) {
        pendingAuthTransitionRef.current = false;
        pendingAuthTransitionSinceRef.current = 0;
        return {
          success: false,
          error: formatFriendlyAuthError(err, 'signup', {
            isEmailFreeSignup,
            cleanUsername,
          }),
        };
      }
    }

    const commitLocalRegistration = () => {
      pendingAuthTransitionRef.current = false;
      pendingAuthTransitionSinceRef.current = 0;
      safeRemoveItem('bopoi_onboarding_completed');
      setAccounts((prev) => {
        const filtered = prev.filter((a) => (a.username || '').toLowerCase() !== cleanUsername);
        return [newAccount, ...filtered];
      });
      setUser(newAccount);
      setIsAuthenticated(true);
      runColdStartActivation(fallbackId);
      setActiveView('onboarding');
      showToast(`Account @${cleanUsername} created!`, 'success');
    };

    if (!options?.deferCommit) {
      commitLocalRegistration();
    }

    return {
      success: true,
      user: newAccount,
      commit: commitLocalRegistration,
    };
  };

  const completeOnboarding = (destination: ActiveAppView = 'home') => {
    const targetUserId = user.id;
    const targetUsername = user.username;

    setUser((prev) => ({
      ...prev,
      onboardingCompleted: true,
    }));

    setAccounts((prev) =>
      prev.map((acc) =>
        acc.id === targetUserId ||
        acc.username.toLowerCase() === (targetUsername || '').toLowerCase()
          ? { ...acc, onboardingCompleted: true }
          : acc
      )
    );

    saveAdminUserOverride([targetUserId, targetUsername].filter(Boolean), {
      onboardingCompleted: true,
    });

    safeWriteString('bopoi_onboarding_completed', 'true');
    if (targetUserId) {
      safeWriteString(`bopoi_onboarding_completed_${targetUserId}`, 'true');
    }
    if (targetUsername) {
      safeWriteString(
        `bopoi_onboarding_completed_${targetUsername.toLowerCase()}`,
        'true'
      );
    }

    if (supabase) {
      supabase.auth
        .updateUser({
          data: { onboarding_completed: true },
        })
        .catch((err) => logSupabaseWarn('complete_onboarding_auth_meta', err));

      if (targetUserId && /^[0-9a-f-]{36}$/i.test(targetUserId)) {
        trackSupabaseMutation(
          'complete_onboarding_flag',
          supabase
            .from('profiles')
            .update({ onboarding_completed: true })
            .eq('id', targetUserId)
        );
      }
    }

    setActiveView(destination);
  };

  const switchAccount = (username: string) => {
    const clean = username.replace(/^@/, '').trim().toLowerCase();
    const found = accounts.find((a) => a.username.toLowerCase() === clean);
    if (!found) return;
    if (isSupabaseConfigured || found.isAdmin || found.role === 'admin' || found.id !== user.id) {
      showToast('Please sign in with your account password to switch accounts.', 'error');
      return;
    }
    setUser(found);
    setIsAuthenticated(true);
    setSelectedMessage(null);
    showToast(`Switched account to ${found.displayName} (@${found.username})`, 'success');
  };

  const logoutAccount = () => {
    requestConfirm({
      badge: 'Account Session',
      title: `Sign out of @${user.username || 'account'}?`,
      description:
        'Are you sure you want to sign out of your current campus session? You can sign back in anytime with your username and password.',
      confirmLabel: 'Yes, Sign Out',
      variant: 'danger',
      icon: 'logout',
      onConfirm: () => {
        clearCachedSupabaseSession();
        if (supabase) {
          supabase.auth.signOut().catch((err) => logSupabaseWarn('auth_sign_out', err));
        }
        safeRemoveItem('bopoi_user');
        safeRemoveItem('bopoi_notifications');
        safeWriteString('bopoi_authenticated', 'false');
        queryClient.cancelQueries({ queryKey: ['bopoi'] });
        queryClient.removeQueries({ queryKey: ['bopoi'] });
        setNotifications([]);
        setUser(DEFAULT_GUEST_USER);
        setIsAuthenticated(false);
        setSelectedMessage(null);
        setActiveView('profile');
        showToast('Signed out.', 'info');
      },
    });
  };

  const addReaction = (messageId: string, emoji: string) => {
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== messageId) return m;
        const currentReactions = { ...(m.reactions || {}) };
        const prevReaction = m.userReaction;

        if (prevReaction === emoji) {
          currentReactions[emoji] = Math.max(0, (currentReactions[emoji] || 1) - 1);
          if (currentReactions[emoji] === 0) delete currentReactions[emoji];
          return {
            ...m,
            reactions: currentReactions,
            userReaction: undefined,
          };
        }

        if (prevReaction && currentReactions[prevReaction]) {
          currentReactions[prevReaction] = Math.max(0, currentReactions[prevReaction] - 1);
          if (currentReactions[prevReaction] === 0) delete currentReactions[prevReaction];
        }

        currentReactions[emoji] = (currentReactions[emoji] || 0) + 1;
        return {
          ...m,
          reactions: currentReactions,
          userReaction: emoji,
        };
      })
    );

    if (supabase && /^[0-9a-f-]{36}$/i.test(messageId)) {
      trackSupabaseMutation(
        'add_anonymous_message_reaction',
        supabase.rpc('add_anonymous_message_reaction', {
          p_message_id: messageId,
          p_emoji: emoji,
        })
      );
    }
  };

  const toggleLike = (messageId: string) => {
    addReaction(messageId, '❤️');
  };

  const addComment = (
    messageId: string,
    text: string,
    roleOrIsAnon?: 'recipient' | 'sender' | boolean,
    media?: { mediaUrl: string; mediaType: 'image' | 'video' | 'gif' }
  ) => {
    const trimmed = text.trim();
    const hasMedia = Boolean(media?.mediaUrl);
    if (!trimmed && !hasMedia) return;

    const isSender = roleOrIsAnon === 'sender' || roleOrIsAnon === true;
    const authorRole: 'recipient' | 'sender' = isSender ? 'sender' : 'recipient';
    const isAnonymous = isSender;
    const authorName = isSender ? 'Original Sender' : user.displayName;
    const authorAvatar = isSender ? undefined : user.avatarUrl;
    const serializedText = encodeRoomMessageWithMedia(
      trimmed,
      media?.mediaUrl,
      media?.mediaType
    );

    const newComment = {
      id: `c_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      messageId,
      authorName,
      authorRole,
      authorAvatar,
      isAnonymous,
      text: trimmed,
      mediaUrl: media?.mediaUrl,
      mediaType: media?.mediaType,
      createdAt: 'Just now',
      createdTimestamp: Date.now(),
      likes: 0,
    };

    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== messageId) return m;
        const currentComments = m.comments || [];
        const nextComments = [...currentComments, newComment];
        return {
          ...m,
          comments: nextComments,
          repliesCount: nextComments.length,
        };
      })
    );

    if (supabase && /^[0-9a-f-]{36}$/i.test(messageId)) {
      supabase
        .rpc('post_private_convo_reply', {
          p_message_id: messageId,
          p_text: serializedText,
          p_sender_token: getOrCreateAnonymousSenderToken(),
        })
        .then(({ error }) => {
          if (error) {
            logSupabaseWarn('post_private_convo_reply', error);
          }
          realtimeManager.publish('MESSAGES_UPDATED', { messageId });
          queryClient.invalidateQueries({ queryKey: ['bopoi', 'messages'] });
        });
    }

    showToast(isSender ? 'Anonymous reply sent!' : 'Reply sent to original sender!', 'success');
  };

  const togglePostLike = (postId: string) => {
    if (!requireAuth('like posts')) return;
    if (!acquireMutationLock(`post_like:${postId}`, 250)) return;
    recordPostBanditInteraction(supabase, postId, true, 1500);
    setSocialPosts((prev) =>
      prev.map((post) => {
        if (post.id !== postId) return post;
        const willLike = !post.hasLiked;
        return {
          ...post,
          hasLiked: willLike,
          likes: willLike ? post.likes + 1 : Math.max(0, post.likes - 1),
        };
      })
    );
    if (supabase && /^[0-9a-f-]{36}$/i.test(postId)) {
      trackSupabaseMutation(
        'toggle_post_like',
        supabase.rpc('toggle_post_like', { p_post_id: postId })
      );
    }
  };

  const togglePostBookmark = (postId: string) => {
    if (!requireAuth('bookmark posts')) return;
    if (!acquireMutationLock(`post_bookmark:${postId}`, 250)) return;
    setSocialPosts((prev) =>
      prev.map((post) => {
        if (post.id !== postId) return post;
        const isBookmarked = !post.isBookmarked;
        showToast(isBookmarked ? 'Post saved to bookmarks!' : 'Post removed from bookmarks', 'info');
        return { ...post, isBookmarked };
      })
    );
    if (supabase && /^[0-9a-f-]{36}$/i.test(postId)) {
      trackSupabaseMutation(
        'toggle_post_bookmark',
        supabase.rpc('toggle_post_bookmark', { p_post_id: postId })
      );
    }
  };

  const votePoll = (postId: string, optionId: string) => {
    if (!requireAuth('vote on polls')) return;

    const applyVoteUpdate = (post: SocialPost): SocialPost => {
      if (post.id !== postId || !post.pollOptions) return post;
      if (post.userVotedOptionId === optionId) return post;
      const targetExists = post.pollOptions.some((opt) => opt.id === optionId);
      if (!targetExists) return post;

      const prevVoted = post.userVotedOptionId;
      const updatedOptions = post.pollOptions.map((opt) => {
        if (opt.id === optionId) return { ...opt, votes: Math.max(0, opt.votes || 0) + 1 };
        if (prevVoted && opt.id === prevVoted) {
          return { ...opt, votes: Math.max(0, (opt.votes || 0) - 1) };
        }
        return opt;
      });

      const newTotal = updatedOptions.reduce(
        (sum, opt) => sum + Math.max(0, opt.votes || 0),
        0
      );

      return {
        ...post,
        pollOptions: updatedOptions,
        pollTotalVotes: newTotal,
        userVotedOptionId: optionId,
      };
    };

    let didVoteChange = false;
    setSocialPosts((prev) =>
      prev.map((post) => {
        if (post.id !== postId || !post.pollOptions) return post;
        if (post.userVotedOptionId === optionId) return post;
        const next = applyVoteUpdate(post);
        if (next !== post) didVoteChange = true;
        return next;
      })
    );

    setSelectedPost((prev) => {
      if (!prev || prev.id !== postId) return prev;
      return applyVoteUpdate(prev);
    });

    if (didVoteChange) {
      showToast('Vote recorded!', 'success');
    }

    if (
      supabase &&
      /^[0-9a-f-]{36}$/i.test(postId) &&
      /^[0-9a-f-]{36}$/i.test(optionId)
    ) {
      const client = supabase;
      pendingPollVotesRef.current[postId] = { optionId, ts: Date.now() };
      const previousJob = pollVoteQueueRef.current[postId] || Promise.resolve();
      const nextJob = previousJob
        .catch((err) => {
          logSupabaseWarn('poll_vote_queue_prev', err);
        })
        .then(async () => {
          const latestPending = pendingPollVotesRef.current[postId];
          // If the user already tapped another option while queued, skip the superseded RPC
          if (latestPending && latestPending.optionId !== optionId) {
            return;
          }
          const { error } = await client.rpc('cast_poll_vote', {
            p_post_id: postId,
            p_option_id: optionId,
          });
          if (error) {
            if (pendingPollVotesRef.current[postId]?.optionId === optionId) {
              delete pendingPollVotesRef.current[postId];
            }
            queryClient.invalidateQueries({ queryKey: ['bopoi', 'socialPosts'] });
            return;
          }
          if (pendingPollVotesRef.current[postId]?.optionId === optionId) {
            delete pendingPollVotesRef.current[postId];
          }
          queryClient.invalidateQueries({ queryKey: ['bopoi', 'socialPosts'] });
        });
      pollVoteQueueRef.current[postId] = nextJob;
    }
  };

  const addPostComment = (
    postId: string,
    text: string,
    parentId?: string,
    replyToAuthor?: string,
    isAnonymous: boolean = false,
    moodOverride?: string,
    media?: { mediaUrl: string; mediaType: 'image' | 'video' | 'gif' }
  ) => {
    if (!requireAuth('comment or reply')) return;
    if (!canUserWrite('post comments')) return;
    const trimmed = text.trim();
    if (!trimmed && !media?.mediaUrl) return;
    if (!acquireMutationLock(`post_comment:${postId}:${trimmed.slice(0, 64)}:${media?.mediaUrl || ''}`, 1500)) {
      return;
    }
    if (trimmed) {
      const blocked = findBlockedWord(trimmed);
      if (blocked) {
        showToast(`Comment blocked: contains prohibited word ("${blocked}").`, 'error');
        return;
      }
    }
    const effectiveMood = moodOverride || characterMood;
    const commentAvatar = isAnonymous
      ? undefined
      : applyMoodToAvatarUrl(user.avatarUrl, effectiveMood, user.username);

    const serializedText = encodeRoomMessageWithMedia(
      trimmed,
      media?.mediaUrl,
      media?.mediaType
    );

    const newComment: SocialComment = {
      id: `comm_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      postId,
      authorName: isAnonymous ? 'Anonymous Student' : user.displayName,
      authorUsername: isAnonymous ? 'anonymous' : user.username,
      authorAvatar: commentAvatar,
      authorCampus: user.campus || 'Chrisland University',
      isAnonymous,
      text: trimmed,
      mediaUrl: media?.mediaUrl,
      mediaType: media?.mediaType,
      createdAt: 'Just now',
      createdTimestamp: Date.now(),
      likes: 0,
      hasLiked: false,
      parentId: parentId || undefined,
      replyToAuthor: replyToAuthor || undefined,
    };

    const tempCommentId = newComment.id;
    const appendCommentToPost = (post: SocialPost): SocialPost => {
      if (post.id !== postId) return post;
      const currentComments = post.comments || [];
      return {
        ...post,
        comments: [...currentComments, newComment],
        commentsCount: post.commentsCount + 1,
      };
    };

    setSocialPosts((prev) => prev.map(appendCommentToPost));
    setSelectedPost((prev) => (prev && prev.id === postId ? appendCommentToPost(prev) : prev));

    if (supabase && /^[0-9a-f-]{36}$/i.test(postId)) {
      supabase
        .from('post_comments')
        .insert({
          post_id: postId,
          parent_id: parentId && /^[0-9a-f-]{36}$/i.test(parentId) ? parentId : null,
          author_user_id: user.id && /^[0-9a-f-]{36}$/i.test(user.id) ? user.id : null,
          author_name: newComment.authorName,
          author_username: newComment.authorUsername,
          author_avatar: commentAvatar || null,
          author_campus: user.campus || 'Chrisland University',
          is_anonymous: isAnonymous,
          reply_to_author: replyToAuthor || null,
          text: serializedText,
        })
        .select('id')
        .maybeSingle()
        .then(
          ({ data: inserted, error }) => {
            if (error) {
              logSupabaseWarn('insert_post_comment', error);
            }
            if (inserted?.id) {
            const realId = String(inserted.id);
            const swapCommentId = (post: SocialPost): SocialPost => {
              if (post.id !== postId || !post.comments) return post;
              const alreadyHasReal = post.comments.some((c) => c.id === realId);
              if (alreadyHasReal) {
                return {
                  ...post,
                  comments: post.comments.filter((c) => c.id !== tempCommentId),
                };
              }
              return {
                ...post,
                comments: post.comments.map((c) =>
                  c.id === tempCommentId ? { ...c, id: realId } : c
                ),
              };
            };
            setSocialPosts((prev) => prev.map(swapCommentId));
            setSelectedPost((prev) => (prev && prev.id === postId ? swapCommentId(prev) : prev));
          }
          queryClient.invalidateQueries({ queryKey: ['bopoi', 'socialPosts'] });
        });
    }

    showToast(
      media?.mediaType === 'gif'
        ? 'GIF comment published!'
        : parentId
        ? 'Reply added to thread!'
        : 'Comment published!',
      'success'
    );
  };

  const shareCommentLink = (postId: string, commentId: string, authorName?: string) => {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'https://bopoi.com';
    const url = `${origin}/?post=${postId}&comment=${commentId}#post-${postId}`;
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(url).catch((err) => {
        logClientWarn('share_comment_clipboard', err);
      });
    }
    showToast(
      `Comment link${authorName ? ` by ${authorName}` : ''} copied to clipboard!`,
      'success'
    );
  };

  const toggleCommentLike = (postId: string, commentId: string) => {
    if (!requireAuth('like comments')) return;
    setSocialPosts((prev) =>
      prev.map((post) => {
        if (post.id !== postId) return post;
        const currentComments = post.comments || [];
        return {
          ...post,
          comments: currentComments.map((comm) => {
            if (comm.id !== commentId) return comm;
            const nextLiked = !comm.hasLiked;
            return {
              ...comm,
              hasLiked: nextLiked,
              likes: nextLiked ? comm.likes + 1 : Math.max(0, comm.likes - 1),
            };
          }),
        };
      })
    );
    if (supabase && /^[0-9a-f-]{36}$/i.test(commentId)) {
      trackSupabaseMutation(
        'toggle_comment_like',
        supabase.rpc('toggle_comment_like', { p_comment_id: commentId })
      );
    }
  };

  const incrementPostShare = (postId: string) => {
    setSocialPosts((prev) =>
      prev.map((post) => {
        if (post.id !== postId) return post;
        return {
          ...post,
          sharesCount: (post.sharesCount || 0) + 1,
        };
      })
    );
    if (supabase && /^[0-9a-f-]{36}$/i.test(postId)) {
      trackSupabaseMutation(
        'increment_post_share',
        supabase.rpc('increment_post_share', { p_post_id: postId })
      );
    }
  };

  const openPostShare = (post: SocialPost) => {
    setSharingPost(post);
  };

  const toggleJoinRoom = (roomId: string) => {
    if (!requireAuth('join rooms')) return;
    const targetRoom = rooms.find((r) => r.id === roomId);
    const roomName = targetRoom?.name || 'Room';
    const isCurrentlyJoined = Boolean(targetRoom?.isJoined);

    requestConfirm({
      badge: isCurrentlyJoined ? 'Room Membership' : 'Join Confirmation',
      title: isCurrentlyJoined
        ? `Leave #${roomName}?`
        : 'Are you sure you want to join this campus group?',
      description: isCurrentlyJoined
        ? `Are you sure you want to leave #${roomName}? You can rejoin the room anytime from the Campus Rooms directory.`
        : `You are about to join #${roomName}. You'll chat behind an anonymous campus persona mask alongside ${
            targetRoom?.membersCount || 1
          } other student(s).`,
      confirmLabel: isCurrentlyJoined ? 'Yes, Leave Room' : 'Yes, Join Group',
      cancelLabel: 'Cancel',
      variant: isCurrentlyJoined ? 'warning' : 'primary',
      icon: isCurrentlyJoined ? 'leave' : 'join',
      roomPreview: targetRoom
        ? {
            name: targetRoom.name,
            category: targetRoom.category,
            description: targetRoom.description,
            iconEmoji: targetRoom.iconEmoji,
            iconBg: targetRoom.iconBg,
            membersCount: targetRoom.membersCount,
            onlineCount: targetRoom.onlineCount ?? 0,
            isAnonymousOnly: targetRoom.isAnonymousOnly,
            isJoined: targetRoom.isJoined,
          }
        : undefined,
      onConfirm: () => {
        const userKey = user.id || user.username || 'guest';
        const latestRoom = roomsRef.current.find((r) => r.id === roomId) || targetRoom;
        const nextState = !Boolean(latestRoom?.isJoined);
        saveLocalRoomMembership(userKey, roomId, nextState);

        setRooms((prev) =>
          prev.map((room) => {
            if (room.id !== roomId) return room;
            const alreadyCountedAsMember =
              Boolean(user.id) &&
              (room.creatorUserId === user.id || Boolean(room.assignedPersonas?.[user.id]));
            const nextMembersCount = nextState
              ? alreadyCountedAsMember
                ? Math.max(1, room.membersCount)
                : room.membersCount + 1
              : Math.max(1, room.membersCount - 1);

            return {
              ...room,
              isJoined: nextState,
              membersCount: nextMembersCount,
            };
          })
        );

        showToast(
          nextState ? `Joined #${latestRoom?.name || roomName}!` : `Left #${latestRoom?.name || roomName}`,
          nextState ? 'success' : 'info'
        );

        if (supabase && /^[0-9a-f-]{36}$/i.test(roomId)) {
          const sb = supabase;
          trackSupabaseMutation(
            nextState ? 'join_room' : 'leave_room',
            (async () => {
              const membershipRes = await ensureRoomMembershipInSupabase(roomId, nextState, user.id);
              if (nextState) {
                const hbRes = await sb.rpc('room_presence_heartbeat', { p_room_id: roomId });
                if (hbRes.error) return hbRes;
              }
              return membershipRes;
            })()
          );
        }
      },
    });
  };

  // ============================================================================
  // REAL-TIME FOLLOW GRAPH HELPERS (FOLLOWERS / FOLLOWING LISTS & COUNTS)
  // ============================================================================
  const buildPeopleDirectory = (): Map<string, CreatorProfile> => {
    const dir = new Map<string, CreatorProfile>();
    const myUsernameLower = (user.username || '').toLowerCase();
    const tombstones = getLocalUnfollowTombstones();

    const myFollowedSet = new Set<string>();
    followEdges.forEach((e) => {
      if (
        (user.id && e.followerId === user.id) ||
        (myUsernameLower && (e.followerUsername || '').toLowerCase() === myUsernameLower)
      ) {
        if (e.followingUsername) myFollowedSet.add(e.followingUsername.toLowerCase());
        if (e.followingId) myFollowedSet.add(String(e.followingId).toLowerCase());
      }
    });
    creators.forEach((c) => {
      if (c.isFollowing && c.username) {
        const cLower = c.username.toLowerCase();
        const pairKey = `${myUsernameLower}->${cLower}`;
        if (!tombstones.has(pairKey)) {
          myFollowedSet.add(cLower);
          if (c.id) myFollowedSet.add(String(c.id).toLowerCase());
        }
      }
    });

    creators.forEach((c) => {
      if (!c.username) return;
      const uLower = c.username.toLowerCase();
      dir.set(uLower, {
        ...c,
        isFollowing: myFollowedSet.has(uLower) || (c.id ? myFollowedSet.has(String(c.id).toLowerCase()) : false),
      });
    });

    accounts.forEach((a) => {
      if (!a.username) return;
      const uLower = a.username.toLowerCase();
      if (!dir.has(uLower)) {
        dir.set(uLower, {
          id: a.id,
          name: a.displayName || a.username,
          username: a.username,
          avatarUrl: a.avatarUrl,
          campus: a.campus || 'Chrisland University',
          bio: a.bio || '',
          followersCount: a.followersCount ?? 0,
          followingCount: a.followingCount ?? 0,
          isFollowing: myFollowedSet.has(uLower) || (a.id ? myFollowedSet.has(String(a.id).toLowerCase()) : false),
          isVerified: Boolean(a.isVerified || a.isCreator),
          isAdmin: Boolean(a.isAdmin || a.role === 'admin'),
        });
      }
    });

    if (user.username && user.username !== 'student') {
      const uLower = user.username.toLowerCase();
      dir.set(uLower, {
        id: user.id || `usr_${uLower}`,
        name: user.displayName || user.username,
        username: user.username,
        avatarUrl: user.avatarUrl,
        campus: user.campus || 'Chrisland University',
        bio: user.bio || '',
        followersCount: user.followersCount ?? 0,
        followingCount: user.followingCount ?? 0,
        isFollowing: false,
        isVerified: Boolean(user.isVerified || user.isCreator),
        isAdmin: Boolean(user.isAdmin || user.role === 'admin'),
      });
    }

    socialPosts.forEach((p) => {
      if (!p.isAnonymous && p.authorUsername) {
        const uLower = p.authorUsername.toLowerCase();
        if (!dir.has(uLower)) {
          dir.set(uLower, {
            id: p.authorUserId || `usr_${uLower}`,
            name: p.authorName || p.authorUsername,
            username: p.authorUsername,
            avatarUrl:
              p.authorAvatar ||
              serializeCharacterConfig(generateDeterministicCharacter(p.authorUsername)),
            campus: p.authorCampus || 'Chrisland University',
            bio: 'Active campus student on Bopoi',
            followersCount: 0,
            followingCount: 0,
            isFollowing: myFollowedSet.has(uLower),
            isVerified: Boolean(p.authorIsVerified),
            isAdmin: false,
          });
        }
      }
    });

    return dir;
  };

  const isFollowingUser = (usernameOrId?: string): boolean => {
    if (!usernameOrId) return false;
    const key = usernameOrId.replace(/^@/, '').toLowerCase().trim();
    const myUsernameLower = (user.username || '').toLowerCase();
    if (!key || key === myUsernameLower || key === (user.id || '').toLowerCase()) return false;

    const tombstones = getLocalUnfollowTombstones();
    const matchedCreator = creators.find(
      (c) => c.id.toLowerCase() === key || c.username.toLowerCase() === key
    );
    const targetUsernameLower = (matchedCreator?.username || key).toLowerCase();
    if (tombstones.has(`${myUsernameLower}->${targetUsernameLower}`)) return false;

    const inEdges = followEdges.some(
      (e) =>
        ((user.id && e.followerId === user.id) ||
          e.followerUsername.toLowerCase() === myUsernameLower) &&
        (e.followingUsername.toLowerCase() === key ||
          e.followingId.toLowerCase() === key ||
          e.followingUsername.toLowerCase() === targetUsernameLower)
    );
    if (inEdges) return true;
    return Boolean(matchedCreator?.isFollowing);
  };

  const getFollowingForUser = (usernameOrId?: string): CreatorProfile[] => {
    const dir = buildPeopleDirectory();
    const rawTarget = (usernameOrId || user.username || '').replace(/^@/, '').trim();
    const targetLower = rawTarget.toLowerCase();
    const myUsernameLower = (user.username || '').toLowerCase();
    const tombstones = getLocalUnfollowTombstones();

    let targetProfile = dir.get(targetLower);
    if (!targetProfile) {
      for (const p of dir.values()) {
        if (p.id.toLowerCase() === targetLower) {
          targetProfile = p;
          break;
        }
      }
    }
    const resolvedUsernameLower = (targetProfile?.username || rawTarget).toLowerCase();
    const resolvedIdLower = (targetProfile?.id || '').toLowerCase();
    const isTargetMe = resolvedUsernameLower === myUsernameLower;

    const resultsMap = new Map<string, CreatorProfile>();

    followEdges.forEach((e) => {
      const fUser = e.followerUsername.toLowerCase();
      const fId = (e.followerId || '').toLowerCase();
      if (fUser === resolvedUsernameLower || (resolvedIdLower && fId === resolvedIdLower)) {
        const tKey = e.followingUsername.toLowerCase();
        if (tombstones.has(`${resolvedUsernameLower}->${tKey}`)) return;
        let found = dir.get(tKey);
        if (!found && e.followingId) {
          for (const p of dir.values()) {
            if (p.id === e.followingId) {
              found = p;
              break;
            }
          }
        }
        if (found && found.username.toLowerCase() !== resolvedUsernameLower) {
          resultsMap.set(found.username.toLowerCase(), found);
        }
      }
    });

    return Array.from(resultsMap.values());
  };

  const getFollowersForUser = (usernameOrId?: string): CreatorProfile[] => {
    const dir = buildPeopleDirectory();
    const rawTarget = (usernameOrId || user.username || '').replace(/^@/, '').trim();
    const targetLower = rawTarget.toLowerCase();
    const myUsernameLower = (user.username || '').toLowerCase();
    const tombstones = getLocalUnfollowTombstones();

    let targetProfile = dir.get(targetLower);
    if (!targetProfile) {
      for (const p of dir.values()) {
        if (p.id.toLowerCase() === targetLower) {
          targetProfile = p;
          break;
        }
      }
    }
    const resolvedUsernameLower = (targetProfile?.username || rawTarget).toLowerCase();
    const resolvedIdLower = (targetProfile?.id || '').toLowerCase();
    const isTargetMe = resolvedUsernameLower === myUsernameLower;

    const resultsMap = new Map<string, CreatorProfile>();

    // If viewing another student's followers and the active logged-in user follows them, include active user first
    if (!isTargetMe && isFollowingUser(resolvedUsernameLower) && user.username && user.username !== 'student') {
      const meProfile = dir.get(myUsernameLower);
      if (meProfile) {
        resultsMap.set(myUsernameLower, meProfile);
      }
    }

    followEdges.forEach((e) => {
      const tUser = e.followingUsername.toLowerCase();
      const tId = (e.followingId || '').toLowerCase();
      if (tUser === resolvedUsernameLower || (resolvedIdLower && tId === resolvedIdLower)) {
        const fKey = e.followerUsername.toLowerCase();
        if (tombstones.has(`${fKey}->${resolvedUsernameLower}`)) return;
        let found = dir.get(fKey);
        if (!found && e.followerId) {
          for (const p of dir.values()) {
            if (p.id === e.followerId) {
              found = p;
              break;
            }
          }
        }
        if (found && found.username.toLowerCase() !== resolvedUsernameLower) {
          resultsMap.set(found.username.toLowerCase(), found);
        }
      }
    });

    return Array.from(resultsMap.values());
  };

  // Keep current user's followingCount and followersCount synchronized in real time with the live follow graph
  useEffect(() => {
    if (!isAuthenticated || !user.username || user.username === 'student') return;
    const liveFollowingCount = getFollowingForUser(user.username).length;
    const nextFollowersCount = getFollowersForUser(user.username).length;

    if (
      user.followingCount !== liveFollowingCount ||
      user.followersCount !== nextFollowersCount
    ) {
      setUser((prev) => ({
        ...prev,
        followingCount: liveFollowingCount,
        followersCount: nextFollowersCount,
      }));
      setAccounts((prev) =>
        prev.map((a) =>
          a.username.toLowerCase() === user.username.toLowerCase()
            ? {
                ...a,
                followingCount: liveFollowingCount,
                followersCount: nextFollowersCount,
              }
            : a
        )
      );
    }
  }, [followEdges, creators, accounts, isAuthenticated, user.username, user.id]);

  const toggleFollowCreator = (creatorIdOrUsername: string) => {
    if (!requireAuth('follow students')) return;
    if (!canUserWrite('follow students')) return;

    const rawKey = String(creatorIdOrUsername || '').replace(/^@/, '').trim();
    if (!rawKey) return;
    const keyLower = rawKey.toLowerCase();

    if (
      keyLower === (user.username || '').toLowerCase() ||
      (user.id && keyLower === user.id.toLowerCase())
    ) {
      showToast('You cannot follow your own account.', 'info');
      return;
    }

    const dir = buildPeopleDirectory();
    let targetPerson = dir.get(keyLower);
    if (!targetPerson) {
      for (const p of dir.values()) {
        if (p.id.toLowerCase() === keyLower) {
          targetPerson = p;
          break;
        }
      }
    }

    const targetId = targetPerson?.id || rawKey;
    const targetUsername = targetPerson?.username || rawKey;
    const targetName = targetPerson?.name || targetUsername;
    const targetLower = targetUsername.toLowerCase();

    const currentlyFollowing = isFollowingUser(targetUsername);
    const nextFollow = !currentlyFollowing;

    const executeToggleFollow = () => {
      const edge: FollowEdge = {
        followerId: user.id || `usr_${user.username.toLowerCase()}`,
        followerUsername: user.username,
        followingId: targetId,
        followingUsername: targetUsername,
        createdAt: Date.now(),
      };

    const nextEdges = markLocalFollowEdge(edge, nextFollow);
    setFollowEdges(nextEdges);

    const prevTargetFollowers = targetPerson?.followersCount ?? 0;
    const nextTargetFollowers = nextFollow
      ? prevTargetFollowers + 1
      : Math.max(0, prevTargetFollowers - 1);

    setCreators((prev) => {
      const exists = prev.some(
        (c) => c.id === targetId || c.username.toLowerCase() === targetLower
      );
      if (exists) {
        return prev.map((creator) => {
          if (creator.id !== targetId && creator.username.toLowerCase() !== targetLower) {
            return creator;
          }
          return {
            ...creator,
            isFollowing: nextFollow,
            followersCount: nextTargetFollowers,
          };
        });
      }
      if (!targetPerson) return prev;
      return [
        {
          ...targetPerson,
          isFollowing: nextFollow,
          followersCount: nextTargetFollowers,
        },
        ...prev,
      ];
    });

    const currentFollowingCount = getFollowingForUser(user.username).length;
    const nextMyFollowingCount = nextFollow
      ? currentFollowingCount + (currentlyFollowing ? 0 : 1)
      : Math.max(0, currentFollowingCount - (currentlyFollowing ? 1 : 0));

    setUser((prev) => ({
      ...prev,
      followingCount: nextMyFollowingCount,
    }));

    setAccounts((prev) =>
      prev.map((acc) => {
        if (acc.id === targetId || acc.username.toLowerCase() === targetLower) {
          return { ...acc, followersCount: nextTargetFollowers };
        }
        if (
          acc.id === user.id ||
          acc.username.toLowerCase() === (user.username || '').toLowerCase()
        ) {
          return { ...acc, followingCount: nextMyFollowingCount };
        }
        return acc;
      })
    );

    setSelectedPublicUser((prevPub) => {
      if (!prevPub) return null;
      if (prevPub.id === targetId || prevPub.username.toLowerCase() === targetLower) {
        return {
          ...prevPub,
          followersCount: nextTargetFollowers,
          ...('isFollowing' in prevPub ? { isFollowing: nextFollow } : {}),
        };
      }
      if (
        prevPub.id === user.id ||
        prevPub.username.toLowerCase() === (user.username || '').toLowerCase()
      ) {
        return {
          ...prevPub,
          followingCount: nextMyFollowingCount,
        };
      }
      return prevPub;
    });

    realtimeManager.publish('FOLLOWS_UPDATED', {
      followerUsername: user.username,
      followingUsername: targetUsername,
      isFollowing: nextFollow,
    });

    // Invalidate Redis Adamic-Adar 2-hop graph cache so PYMK updates immediately
    invalidateGraphCacheForUser(user.id, user.username);

    showToast(
      nextFollow ? `Following ${targetName}` : `Unfollowed ${targetName}`,
      nextFollow ? 'success' : 'info'
    );

    // Sync with Supabase RPC + direct table fallback
    if (supabase && /^[0-9a-f-]{36}$/i.test(targetId) && user.id && /^[0-9a-f-]{36}$/i.test(user.id)) {
      const sb = supabase;
      const myId = user.id;
      (async () => {
        const { error: rpcError } = await sb.rpc('toggle_follow_user', {
          p_target_user_id: targetId,
        });
        if (rpcError) {
          // Direct fallback to user_follows and profiles if RPC is unavailable
          if (nextFollow) {
            await sb
              .from('user_follows')
              .upsert(
                { follower_id: myId, following_id: targetId },
                { onConflict: 'follower_id,following_id' }
              );
          } else {
            await sb
              .from('user_follows')
              .delete()
              .eq('follower_id', myId)
              .eq('following_id', targetId);
          }
          await sb
            .from('profiles')
            .update({ followers_count: nextTargetFollowers })
            .eq('id', targetId);
          await sb
            .from('profiles')
            .update({ following_count: nextMyFollowingCount })
            .eq('id', myId);
        }
        queryClient.invalidateQueries({ queryKey: ['bopoi', 'profiles'] });
      })();
    }
    };

    requestConfirm({
      badge: nextFollow ? 'Campus Connection' : 'Following List',
      title: nextFollow ? `Follow ${targetName} (@${targetUsername})?` : `Unfollow ${targetName} (@${targetUsername})?`,
      description: nextFollow
        ? `Would you like to follow @${targetUsername}? Their public campus posts, polls, and story answers will be prioritized in your feed.`
        : `Are you sure you want to unfollow @${targetUsername}? You can follow them again anytime from their profile.`,
      confirmLabel: nextFollow ? `Follow @${targetUsername}` : `Unfollow @${targetUsername}`,
      variant: nextFollow ? 'primary' : 'warning',
      icon: nextFollow ? 'follow' : 'unfollow',
      onConfirm: executeToggleFollow,
    });
  };

  const createRoom = (params: {
    name: string;
    description: string;
    category: string;
    iconEmoji: string;
    iconBg: string;
    starterMessage?: string;
    isAnonymousOnly?: boolean;
    creatorAlias?: string;
    tags?: string[];
  }): CommunityRoom => {
    if (!requireAuth('create an anonymous room')) return rooms[0];
    if (!canUserWrite('create rooms')) return rooms[0];
    if (!acquireMutationLock(`create_room:${params.name.trim().toLowerCase()}`, 1500)) {
      return rooms[0];
    }
    if (!platformSettings.allowNewRooms && !isAdminUnlocked) {
      showToast('Room creation is temporarily disabled by Campus Moderators.', 'error');
      return rooms[0];
    }
    const blocked = findBlockedWord(`${params.name} ${params.description} ${params.starterMessage || ''}`);
    if (blocked) {
      showToast(`Room blocked: contains prohibited word ("${blocked}").`, 'error');
      return rooms[0];
    }
    const tempRoomId = `room_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const starterText =
      params.starterMessage?.trim() ||
      `Welcome to #${params.name.trim()}! Anyone can join and have anonymous conversations here. Say hello!`;

    const rawIconEmoji = (params.iconEmoji || '').trim();
    const founderMaskEmoji =
      rawIconEmoji.startsWith('emoji:')
        ? rawIconEmoji.slice(6) || '🎭'
        : rawIconEmoji.startsWith('img:') ||
          rawIconEmoji.startsWith('svg:') ||
          rawIconEmoji.startsWith('mono:') ||
          rawIconEmoji.startsWith('data:image/') ||
          rawIconEmoji.length > 8
        ? '🎭'
        : rawIconEmoji || '🎭';

    const initialMsg: RoomMessage = {
      id: `rm_${Date.now()}_init`,
      roomId: tempRoomId,
      authorName: params.creatorAlias || 'Anonymous Founder',
      authorUsername: 'anon_host',
      authorCampus: user.campus || 'Campus Student',
      authorMaskEmoji: founderMaskEmoji,
      authorAlias: params.creatorAlias || 'Anonymous Founder',
      isAnonymous: true,
      text: starterText,
      createdAt: 'Just now',
      createdTimestamp: Date.now(),
      likes: 0,
      hasLiked: false,
    };

    const creatorCleanAlias =
      params.creatorAlias
        ?.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|\uFE0F|\u200D/g, '')
        .trim() || 'Masked Student';
    const creatorPersona: RoomAssignedPersona = {
      userId: user.id || 'guest',
      alias: creatorCleanAlias,
      maskId: 'masked-student',
      maskEmoji: founderMaskEmoji,
      isCustom: false,
      assignedAt: Date.now(),
    };
    persistRoomPersona(tempRoomId, creatorPersona);

    const newRoom: CommunityRoom = {
      id: tempRoomId,
      name: params.name.trim(),
      description: params.description.trim(),
      category: params.category || 'Campus',
      membersCount: 1,
      onlineCount: 1,
      activeMembers: [
        {
          userId: user.id || 'guest',
          alias: creatorCleanAlias,
          maskId: 'masked-student',
          maskEmoji: founderMaskEmoji,
          lastSeenAt: Date.now(),
        },
      ],
      isJoined: true,
      iconEmoji: params.iconEmoji || '💬',
      iconBg: params.iconBg || '#5420F5',
      messages: [initialMsg],
      creatorUserId: user.id || undefined,
      creatorName: user.displayName,
      creatorAlias: params.creatorAlias || 'Anonymous Founder',
      isCustomRoom: true,
      isAnonymousOnly: params.isAnonymousOnly ?? true,
      tags: params.tags && params.tags.length > 0 ? params.tags : [params.category || 'Campus'],
      createdAt: 'Just now',
      createdTimestamp: Date.now(),
      assignedPersonas: {
        [user.id || 'guest']: creatorPersona,
      },
    };

    const userKey = user.id || user.username || 'guest';
    saveLocalRoomMembership(userKey, tempRoomId, true);
    saveAdminRoomOverride(
      tempRoomId,
      { iconEmoji: newRoom.iconEmoji, iconBg: newRoom.iconBg },
      newRoom.name
    );
    setRooms((prev) => [newRoom, ...prev]);
    setSelectedRoomId(tempRoomId);
    setActiveView('room-detail');

    if (supabase) {
      (async () => {
        try {
          const finalIconEmoji = await uploadRoomIconToSupabaseStorage(
            newRoom.iconEmoji,
            tempRoomId
          );
          if (finalIconEmoji !== newRoom.iconEmoji) {
            saveAdminRoomOverride(
              tempRoomId,
              { iconEmoji: finalIconEmoji, iconBg: newRoom.iconBg },
              newRoom.name
            );
            setRooms((prev) =>
              prev.map((r) =>
                r.id === tempRoomId ? { ...r, iconEmoji: finalIconEmoji } : r
              )
            );
          }

          let authUid: string | null = null;
          try {
            const { data: sessionData } = await supabase.auth.getSession();
            authUid = sessionData?.session?.user?.id || null;
          } catch (err) {
            logSupabaseWarn('create_room_get_session', err);
          }

          const candidateCreatorId =
            authUid ||
            (user.id && /^[0-9a-f-]{36}$/i.test(user.id) ? user.id : null);

          const basePayload = {
            name: newRoom.name,
            description: newRoom.description,
            category: newRoom.category,
            icon_emoji: finalIconEmoji,
            icon_bg: newRoom.iconBg,
            creator_name: user.displayName,
            creator_alias: newRoom.creatorAlias,
            is_custom_room: true,
            is_anonymous_only: newRoom.isAnonymousOnly,
            tags: newRoom.tags,
            members_count: 1,
            online_count: 1,
          };

          let { data: insertedRoom, error } = await supabase
            .from('community_rooms')
            .insert({
              ...basePayload,
              creator_user_id: candidateCreatorId,
            })
            .select('id')
            .maybeSingle();

          // Fallback: if candidateCreatorId failed FK or RLS check, retry with creator_user_id: null
          if ((error || !insertedRoom?.id) && candidateCreatorId !== null) {
            const retryRes = await supabase
              .from('community_rooms')
              .insert({
                ...basePayload,
                creator_user_id: null,
              })
              .select('id')
              .maybeSingle();
            insertedRoom = retryRes.data;
            error = retryRes.error;
          }

          if (!error && insertedRoom?.id && supabase) {
            const realRoomId = insertedRoom.id;
            saveLocalRoomMembership(userKey, realRoomId, true);
            persistRoomPersona(realRoomId, creatorPersona);
            saveAdminRoomOverride(
              realRoomId,
              { iconEmoji: finalIconEmoji, iconBg: newRoom.iconBg },
              newRoom.name
            );

            if (authUid) {
              await supabase.from('room_assigned_personas').upsert(
                {
                  room_id: realRoomId,
                  user_id: authUid,
                  alias: creatorPersona.alias,
                  mask_id: creatorPersona.maskId,
                  mask_emoji: creatorPersona.maskEmoji,
                  is_custom: creatorPersona.isCustom,
                },
                { onConflict: 'room_id,user_id' }
              );
              await supabase.from('room_memberships').upsert(
                {
                  room_id: realRoomId,
                  user_id: authUid,
                },
                { onConflict: 'room_id,user_id' }
              );
              await supabase
                .from('community_rooms')
                .update({ members_count: 1 })
                .eq('id', realRoomId);
            }

            await supabase.from('room_messages').insert({
              room_id: realRoomId,
              author_user_id: authUid,
              author_name: initialMsg.authorName,
              author_username: initialMsg.authorUsername,
              author_campus: initialMsg.authorCampus,
              author_mask_emoji: initialMsg.authorMaskEmoji,
              author_alias: initialMsg.authorAlias,
              is_anonymous: true,
              text: starterText,
            });

            setRooms((prev) =>
              prev.map((r) =>
                r.id === tempRoomId
                  ? {
                      ...r,
                      id: realRoomId,
                      iconEmoji: finalIconEmoji,
                      membersCount: 1,
                      isJoined: true,
                    }
                  : r
              )
            );
            setSelectedRoomId((prevId) => (prevId === tempRoomId ? realRoomId : prevId));
            queryClient.invalidateQueries({ queryKey: ['bopoi', 'rooms'] });
          }
        } catch (err) {
          logSupabaseWarn('create_room_supabase', err);
        }
      })();
    }

    showToast(`Anonymous room #${newRoom.name} created!`, 'success');
    return newRoom;
  };

  const deleteRoom = (roomId: string) => {
    const targetRoom = rooms.find((r) => r.id === roomId);
    const roomLabel = targetRoom?.name || roomId.slice(0, 8);
    requestConfirm({
      badge: 'Delete Anonymous Room',
      title: `Delete #${roomLabel} permanently?`,
      description: `Are you sure you want to permanently delete the #${roomLabel} room and all of its chat history? This action cannot be undone.`,
      confirmLabel: 'Yes, Delete Room',
      variant: 'danger',
      icon: 'delete',
      onConfirm: () => {
        markAdminDeletedRoom(roomId);
        removeRoomPersona(roomId);
        setRooms((prev) => prev.filter((r) => r.id !== roomId));
        if (selectedRoomId === roomId) {
          setSelectedRoomId(rooms.find((r) => r.id !== roomId)?.id || null);
          setActiveView('rooms');
        }
        if (supabase && /^[0-9a-f-]{36}$/i.test(roomId)) {
          const sb = supabase;
          trackSupabaseMutation(
            'delete_community_room',
            (async () => {
              const { error } = await sb
                .from('community_rooms')
                .delete()
                .eq('id', roomId);
              if (error) {
                unmarkAdminDeletedRoom(roomId);
                queryClient.invalidateQueries({ queryKey: ['bopoi', 'rooms'], refetchType: 'active' });
                showToast(`Could not delete #${roomLabel}. Please try again.`, 'error');
              }
              return { error };
            })()
          );
        }
        if (isAdminUnlockedRef.current) {
          recordAdminAudit(
            'delete_room',
            'community_room',
            roomId,
            `Deleted room #${roomLabel}`
          );
        }
        showToast(`Room #${roomLabel} deleted`, 'info');
      },
    });
  };

  const updateRoomIcon = (roomId: string, iconEmoji: string, iconBg: string) => {
    const targetRoom = rooms.find((r) => r.id === roomId);
    if (!targetRoom) return;

    const isCreator = Boolean(
      user.id && targetRoom.creatorUserId && targetRoom.creatorUserId === user.id
    );
    if (!isCreator && !isAdminUnlocked) {
      showToast('Only the room creator or an admin can customize this room icon', 'error');
      return;
    }

    saveAdminRoomOverride(roomId, { iconEmoji, iconBg }, targetRoom.name);
    setRooms((prev) =>
      prev.map((r) => (r.id === roomId ? { ...r, iconEmoji, iconBg } : r))
    );

    persistRoomIconToDatabase({
      roomId,
      roomName: targetRoom.name,
      iconEmoji,
      iconBg,
    }).then(({ finalIconEmoji }) => {
      if (finalIconEmoji && finalIconEmoji !== iconEmoji) {
        setRooms((prev) =>
          prev.map((r) =>
            r.id === roomId ? { ...r, iconEmoji: finalIconEmoji, iconBg } : r
          )
        );
      }
      queryClient.invalidateQueries({ queryKey: ['bopoi', 'rooms'] });
    });

    showToast('Room profile icon updated!', 'success');
  };

  const assignPersonaToRoom = (roomId: string, persona: RoomAssignedPersona) => {
    if (!isUserLoggedIn) return;
    persistRoomPersona(roomId, persona);
    setRooms((prev) =>
      prev.map((r) => {
        if (r.id !== roomId) return r;
        return {
          ...r,
          assignedPersonas: {
            ...(r.assignedPersonas || {}),
            [persona.userId]: persona,
          },
        };
      })
    );

    if (
      supabase &&
      user.id &&
      /^[0-9a-f-]{36}$/i.test(user.id) &&
      /^[0-9a-f-]{36}$/i.test(roomId)
    ) {
      const sb = supabase;
      const uid = user.id;
      trackSupabaseMutation(
        'assign_room_persona',
        (async () => {
          const upsertRes = await sb.from('room_assigned_personas').upsert(
            {
              room_id: roomId,
              user_id: uid,
              alias: persona.alias,
              mask_id: persona.maskId,
              mask_emoji: persona.maskEmoji,
              is_custom: persona.isCustom,
            },
            { onConflict: 'room_id,user_id' }
          );

          if (!upsertRes.error) return upsertRes;

          // Recover cleanly from unique_alias_per_room (23505) races by locking an unclaimed or suffixed alias
          if (upsertRes.error.code === '23505') {
            const { data: existingOwn } = await sb
              .from('room_assigned_personas')
              .select('room_id, user_id, alias, mask_id, mask_emoji, is_custom, assigned_at')
              .eq('room_id', roomId)
              .eq('user_id', uid)
              .maybeSingle();

            if (existingOwn) {
              const synced: RoomAssignedPersona = {
                userId: uid,
                alias: existingOwn.alias,
                maskId: existingOwn.mask_id,
                maskEmoji: existingOwn.mask_emoji,
                isCustom: Boolean(existingOwn.is_custom),
                assignedAt: new Date(existingOwn.assigned_at).getTime() || Date.now(),
              };
              persistRoomPersona(roomId, synced);
              setRooms((prev) =>
                prev.map((r) =>
                  r.id === roomId
                    ? { ...r, assignedPersonas: { ...(r.assignedPersonas || {}), [uid]: synced } }
                    : r
                )
              );
              return { error: null };
            }

            const disambiguatedAlias = `${persona.alias.slice(0, 22)} #${Math.floor(10 + Math.random() * 89)}`;
            const retryRes = await sb
              .from('room_assigned_personas')
              .upsert(
                {
                  room_id: roomId,
                  user_id: uid,
                  alias: disambiguatedAlias,
                  mask_id: persona.maskId,
                  mask_emoji: persona.maskEmoji,
                  is_custom: true,
                },
                { onConflict: 'room_id,user_id' }
              );
            if (!retryRes.error) {
              const fallbackPersona: RoomAssignedPersona = {
                ...persona,
                alias: disambiguatedAlias,
                isCustom: true,
              };
              persistRoomPersona(roomId, fallbackPersona);
              setRooms((prev) =>
                prev.map((r) =>
                  r.id === roomId
                    ? {
                        ...r,
                        assignedPersonas: {
                          ...(r.assignedPersonas || {}),
                          [uid]: fallbackPersona,
                        },
                      }
                    : r
                )
              );
              return { error: null };
            }
            return retryRes;
          }

          return upsertRes;
        })()
      );
    }
  };

  const getRoomPersona = (roomId: string): RoomAssignedPersona | null => {
    const r = rooms.find((room) => room.id === roomId);
    return getSavedRoomPersona(roomId, user.id || 'guest', r?.assignedPersonas);
  };

  const sendRoomMessage = (
    roomId: string,
    text: string,
    isAnonymous: boolean = true,
    authorAlias?: string,
    replyTo?: RoomMessage['replyTo'],
    authorMaskEmoji?: string,
    media?: { mediaUrl: string; mediaType: 'image' | 'video' | 'gif' }
  ) => {
    if (!requireAuth('chat in rooms')) return;
    if (!canUserWrite('send room messages')) return;
    const trimmed = text.trim();
    if (!trimmed && !media?.mediaUrl) return;
    if (
      !acquireMutationLock(
        `room_msg:${roomId}:${trimmed.slice(0, 64)}:${media?.mediaUrl || ''}`,
        1200
      )
    ) {
      return;
    }

    const targetRoom = rooms.find((r) => r.id === roomId);
    if (targetRoom?.isLocked && !isAdminUnlocked) {
      showToast('This room is currently locked by Campus Moderators.', 'error');
      return;
    }

    if (trimmed) {
      const blocked = findBlockedWord(trimmed);
      if (blocked) {
        showToast(`Message blocked: contains prohibited word ("${blocked}").`, 'error');
        return;
      }
    }

    const isAnon = targetRoom?.isAnonymousOnly ? true : (isAnonymous ?? true);
    const chosenName = isAnon ? authorAlias || 'Anonymous Student' : user.displayName;

    const newMsg: RoomMessage = {
      id: `rm_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      roomId,
      authorName: chosenName,
      authorUsername: isAnon ? 'anon_student' : user.username,
      authorAvatar: isAnon ? undefined : user.avatarUrl,
      authorCampus: user.campus || 'Campus',
      authorMaskEmoji: authorMaskEmoji || (isAnon ? '🎭' : undefined),
      authorAlias: isAnon ? chosenName : undefined,
      isAnonymous: isAnon,
      text: trimmed,
      mediaUrl: media?.mediaUrl,
      mediaType: media?.mediaType,
      createdAt: 'Just now',
      createdTimestamp: Date.now(),
      likes: 0,
      hasLiked: false,
      replyTo,
      reactions: {},
      userReactions: {},
    };

    setRooms((prev) =>
      prev.map((r) => {
        if (r.id !== roomId) return r;
        const currentMsgs = r.messages || [];
        return {
          ...r,
          isJoined: true,
          messages: [...currentMsgs, newMsg],
        };
      })
    );

    const tempMsgId = newMsg.id;
    saveLocalRoomMessageBackup(roomId, newMsg);
    realtimeManager.publish('ROOM_MESSAGE_NEW', { roomId, message: newMsg });

    const serializedText = encodeRoomMessageWithMedia(
      trimmed,
      media?.mediaUrl,
      media?.mediaType
    );

    const reconcileRealMsgId = (realId: string) => {
      if (!realId) return;
      removeLocalRoomMessageBackup(tempMsgId, roomId);
      saveLocalRoomMessageBackup(roomId, { ...newMsg, id: realId });
      setRooms((prev) =>
        prev.map((r) => {
          if (r.id !== roomId || !r.messages) return r;
          const alreadyHasReal = r.messages.some((m) => m.id === realId);
          if (alreadyHasReal) {
            return {
              ...r,
              messages: r.messages.filter((m) => m.id !== tempMsgId),
            };
          }
          return {
            ...r,
            messages: r.messages.map((m) =>
              m.id === tempMsgId ? { ...m, id: realId } : m
            ),
          };
        })
      );
      queryClient.invalidateQueries({ queryKey: ['bopoi', 'rooms'] });
    };

    if (supabase && /^[0-9a-f-]{36}$/i.test(roomId)) {
      (async () => {
        const sb = supabase;
        if (!sb) return;

        let sessionUserId: string | null = null;
        try {
          const session = await getCoalescedSession();
          if (session?.user?.id) {
            sessionUserId = session.user.id;
          }
        } catch (err) {
          logSupabaseWarn('room_msg_get_session', err);
        }

        const primaryAuthorUserId =
          sessionUserId || (user.id && /^[0-9a-f-]{36}$/i.test(user.id) ? user.id : null);
        const validReplyToId =
          replyTo?.id && /^[0-9a-f-]{36}$/i.test(replyTo.id) ? replyTo.id : null;

        const basePayload = {
          room_id: roomId,
          author_name: newMsg.authorName,
          author_username: newMsg.authorUsername,
          author_avatar: newMsg.authorAvatar || null,
          author_campus: newMsg.authorCampus || null,
          author_mask_emoji: newMsg.authorMaskEmoji || null,
          author_alias: newMsg.authorAlias || null,
          is_anonymous: isAnon,
          text: serializedText,
          reply_to_id: validReplyToId,
          reply_to_author_name: replyTo?.authorName || null,
          reply_to_text: replyTo?.text || null,
        };

        let { data: inserted, error } = await sb
          .from('room_messages')
          .insert({
            ...basePayload,
            author_user_id: primaryAuthorUserId,
          })
          .select('id')
          .maybeSingle();

        if (!error && inserted?.id) {
          reconcileRealMsgId(String(inserted.id));
          return;
        }
        if (error) {
          logSupabaseWarn('room_message_direct_insert', error);
        }

        // Fallback to server-side persistence if available and client insert was blocked by RLS
        if (!isNavigatorOffline() && !isApiRouteUnavailable('/api/rooms/send-message')) {
          try {
            const authHeaders = await getSupabaseAuthHeaders();
            const res = await resilientFetch<any>(
              '/api/rooms/send-message',
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...authHeaders },
                body: JSON.stringify({
                  roomId,
                  authorUserId: primaryAuthorUserId,
                  authorName: newMsg.authorName,
                  authorUsername: newMsg.authorUsername,
                  authorAvatar: newMsg.authorAvatar || null,
                  authorCampus: newMsg.authorCampus || null,
                  authorMaskEmoji: newMsg.authorMaskEmoji || null,
                  authorAlias: newMsg.authorAlias || null,
                  isAnonymous: isAnon,
                  text: serializedText,
                  replyToId: validReplyToId,
                  replyToAuthorName: replyTo?.authorName || null,
                  replyToText: replyTo?.text || null,
                }),
              },
              { timeoutMs: 12000 }
            );
            markApiRouteUnavailable('/api/rooms/send-message', res.status);
            if (res.status === 429) {
              showToast(res.error || 'Sending messages too fast. Please wait a moment.', 'error');
            }
            if (res.ok && res.data?.id) {
              reconcileRealMsgId(String(res.data.id));
            }
          } catch (err) {
            logSupabaseWarn('room_message_api_fallback', err);
          }
        }
      })();
    }

    showToast(
      media?.mediaType === 'video'
        ? 'Video sent to room!'
        : media?.mediaType === 'gif'
        ? 'GIF sent to room!'
        : media?.mediaUrl
        ? 'Photo sent to room!'
        : 'Message sent to room!',
      'success'
    );
  };

  const toggleRoomMessageLike = (roomId: string, messageId: string) => {
    if (!requireAuth('like room messages')) return;
    if (!acquireMutationLock(`room_msg_like:${roomId}:${messageId}`, 250)) return;
    setRooms((prev) =>
      prev.map((r) => {
        if (r.id !== roomId || !r.messages) return r;
        const updatedMsgs = r.messages.map((m) => {
          if (m.id !== messageId) return m;
          const hasLiked = !m.hasLiked;
          return {
            ...m,
            hasLiked,
            likes: hasLiked ? m.likes + 1 : Math.max(0, m.likes - 1),
          };
        });
        return { ...r, messages: updatedMsgs };
      })
    );
    if (supabase && /^[0-9a-f-]{36}$/i.test(messageId)) {
      trackSupabaseMutation(
        'toggle_room_message_like',
        supabase.rpc('toggle_room_message_like', { p_message_id: messageId })
      );
    }
  };

  const addRoomMessageReaction = (roomId: string, messageId: string, emoji: string) => {
    if (!requireAuth('react to room messages')) return;
    setRooms((prev) =>
      prev.map((r) => {
        if (r.id !== roomId || !r.messages) return r;
        const updatedMsgs = r.messages.map((m) => {
          if (m.id !== messageId) return m;
          const currentReactions = { ...(m.reactions || {}) };
          const userReactions = { ...(m.userReactions || {}) };
          if (userReactions[emoji]) {
            userReactions[emoji] = false;
            currentReactions[emoji] = Math.max(0, (currentReactions[emoji] || 1) - 1);
            if (currentReactions[emoji] === 0) delete currentReactions[emoji];
          } else {
            userReactions[emoji] = true;
            currentReactions[emoji] = (currentReactions[emoji] || 0) + 1;
          }
          return {
            ...m,
            reactions: currentReactions,
            userReactions,
          };
        });
        return { ...r, messages: updatedMsgs };
      })
    );
    if (supabase && /^[0-9a-f-]{36}$/i.test(messageId)) {
      trackSupabaseMutation(
        'toggle_room_message_reaction',
        supabase.rpc('toggle_room_message_reaction', { p_message_id: messageId, p_emoji: emoji })
      );
    }
  };

  const executeEnterRoom = (roomId: string) => {
    const targetRoom = rooms.find((r) => r.id === roomId);
    const wasJoined = Boolean(targetRoom?.isJoined);
    const userKey = user.id || user.username || 'guest';
    saveLocalRoomMembership(userKey, roomId, true);

    if (activeView !== 'room-detail' || selectedRoomId !== roomId) {
      pushNavHistory({
        view: activeView,
        roomId: selectedRoomId,
        post: selectedPost,
        publicUser: selectedPublicUser,
      });
    }
    setSelectedRoomId(roomId);
    setRooms((prev) =>
      prev.map((r) => {
        if (r.id !== roomId) return r;
        const alreadyCountedAsMember =
          Boolean(user.id) &&
          (r.creatorUserId === user.id || Boolean(r.assignedPersonas?.[user.id]));
        const nextMembersCount = r.isJoined
          ? r.membersCount
          : alreadyCountedAsMember
          ? Math.max(1, r.membersCount)
          : r.membersCount + 1;
        return {
          ...r,
          isJoined: true,
          membersCount: nextMembersCount,
        };
      })
    );
    setActiveViewState('room-detail');

    if (!targetRoom && isSupabaseConfigured) {
      queryClient.invalidateQueries({ queryKey: ['bopoi', 'rooms'], refetchType: 'active' });
    }

    if (supabase && /^[0-9a-f-]{36}$/i.test(roomId)) {
      const sb = supabase;
      trackSupabaseMutation(
        'enter_room_sync',
        (async () => {
          if (!wasJoined) {
            await ensureRoomMembershipInSupabase(roomId, true, user.id);
          }
          return sb.rpc('room_presence_heartbeat', { p_room_id: roomId });
        })()
      );
    }

    try {
      if (typeof window !== 'undefined') {
        isInternalNavRef.current = true;
        safeWriteString('bopoi_selected_room', roomId);
        safeWriteString('bopoi_active_view', 'room-detail');
        window.history.pushState(
          { view: 'room-detail', roomId },
          '',
          `${window.location.pathname}#room-${roomId}`
        );
        window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
        setTimeout(() => {
          isInternalNavRef.current = false;
        }, 60);
      }
    } catch (err) {
      isInternalNavRef.current = false;
      logClientWarn('enter_room_history', err);
    }
  };

  const enterRoom = (roomId: string) => {
    if (activeView === 'room-detail' && selectedRoomId === roomId) {
      return;
    }
    const targetRoom = rooms.find((r) => r.id === roomId);
    if (!targetRoom && isSupabaseConfigured) {
      queryClient.invalidateQueries({ queryKey: ['bopoi', 'rooms'], refetchType: 'active' });
    }
    const userKey = user.id || user.username || 'guest';
    const localMemberships = getLocalRoomMemberships(userKey);
    const isAlreadyMember =
      localMemberships[roomId] !== undefined
        ? localMemberships[roomId]
        : Boolean(
            targetRoom?.isJoined ||
              (user.id && targetRoom?.creatorUserId === user.id)
          );

    // Skip confirmation dialog if the user is already a member of this campus group
    if (isAlreadyMember) {
      executeEnterRoom(roomId);
      return;
    }

    const roomName = targetRoom?.name || 'Campus Room';

    requestConfirm({
      badge: 'Join Confirmation',
      title: 'Are you sure you want to join this campus group?',
      description: `You are about to join #${roomName}. Your identity stays protected behind an anonymous campus persona mask.`,
      confirmLabel: 'Yes, Join & Enter Room',
      cancelLabel: 'Cancel',
      variant: 'primary',
      icon: 'join',
      roomPreview: targetRoom
        ? {
            name: targetRoom.name,
            category: targetRoom.category,
            description: targetRoom.description,
            iconEmoji: targetRoom.iconEmoji,
            iconBg: targetRoom.iconBg,
            membersCount: targetRoom.membersCount,
            onlineCount: targetRoom.onlineCount ?? 0,
            isAnonymousOnly: targetRoom.isAnonymousOnly,
            isJoined: targetRoom.isJoined,
          }
        : undefined,
      onConfirm: () => {
        executeEnterRoom(roomId);
      },
    });
  };

  const viewUserProfile = (
    userOrUsername: string | UserProfile | CreatorProfile,
    isAnonymousContext?: boolean,
    campusContext?: string
  ) => {
    if (typeof userOrUsername === 'object' && userOrUsername !== null) {
      setSelectedPublicUser(userOrUsername);
      setActiveView('public-profile');
      return;
    }

    const rawStr = String(userOrUsername || '').trim();
    const cleanUsername = rawStr.replace(/^@/, '').toLowerCase().trim();

    if (
      isAnonymousContext ||
      cleanUsername === 'anon_student' ||
      cleanUsername === 'anonymous' ||
      cleanUsername === 'anon' ||
      cleanUsername === 'masked'
    ) {
      const anonCampus = campusContext || 'Nigerian University';
      const anonSeed = `anon_${anonCampus.toLowerCase().replace(/[^a-z0-9]/g, '') || 'campus'}`;
      setSelectedPublicUser({
        id: `anon_${Date.now()}`,
        name: 'Anonymous Student',
        username: anonSeed,
        avatarUrl: serializeCharacterConfig(generateDeterministicCharacter(anonSeed)),
        campus: anonCampus,
        bio: `Masked student from ${anonCampus}.`,
        followersCount: 0,
        followingCount: 0,
        isFollowing: false,
      });
      setActiveView('public-profile');
      return;
    }

    if (cleanUsername === user.username.toLowerCase()) {
      setSelectedPublicUser(user);
      setActiveView('public-profile');
      return;
    }

    const foundCreator = creators.find(
      (c) =>
        c.username.toLowerCase() === cleanUsername ||
        c.name.toLowerCase() === cleanUsername ||
        c.id.toLowerCase() === cleanUsername
    );
    if (foundCreator) {
      setSelectedPublicUser(foundCreator);
      setActiveView('public-profile');
      return;
    }

    const foundAccount = accounts.find((a) => a.username.toLowerCase() === cleanUsername);
    if (foundAccount) {
      setSelectedPublicUser(foundAccount);
      setActiveView('public-profile');
      return;
    }

    const foundPost = socialPosts.find(
      (p) =>
        (p.authorUsername && p.authorUsername.toLowerCase() === cleanUsername) ||
        (p.authorName && p.authorName.toLowerCase() === cleanUsername)
    );
    if (foundPost) {
      const targetUser = foundPost.authorUsername || cleanUsername;
      setSelectedPublicUser({
        id: foundPost.authorUserId || `usr_${cleanUsername}`,
        name: foundPost.authorName,
        username: targetUser,
        avatarUrl:
          foundPost.authorAvatar ||
          serializeCharacterConfig(generateDeterministicCharacter(targetUser)),
        campus: foundPost.authorCampus || campusContext || 'Chrisland University',
        bio: '',
        followersCount: 0,
        followingCount: 0,
        isFollowing: false,
        isVerified: Boolean(foundPost.authorIsVerified),
      });
      setActiveView('public-profile');
      return;
    }

    const fallbackUsername = cleanUsername || 'student';
    setSelectedPublicUser({
      id: `usr_${fallbackUsername}`,
      name: rawStr.replace(/^@/, '') || 'Campus Student',
      username: fallbackUsername,
      avatarUrl: serializeCharacterConfig(generateDeterministicCharacter(fallbackUsername)),
      campus: campusContext || 'Chrisland University',
      bio: '',
      followersCount: 0,
      followingCount: 0,
      isFollowing: false,
    });
    setActiveView('public-profile');
  };

  const openHashtag = (rawTag: string) => {
    const normalized = normalizeHashtag(rawTag);
    if (!normalized) return;
    setGlobalSearchQuery('');
    setActiveHashtag(normalized);
    if (activeView !== 'discover') {
      setActiveView('discover');
    } else if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const openCreateWithHashtag = (rawTag?: string, defaultType?: SocialPostType) => {
    if (!requireAuth('create posts, polls, or confessions')) return;
    const normalized = rawTag ? normalizeHashtag(rawTag) : '';
    setDraftHashtag(normalized || null);
    setDraftPostType(defaultType || null);
    setDraftQuotedPost(null);
    setIsCreateModalOpen(true);
  };

  const toQuotedPreview = (source: SocialPost): QuotedPostPreview => {
    const unwrapTarget =
      !source.content?.trim() && !source.mediaUrl && source.quotedPostSnapshot
        ? source.quotedPostSnapshot
        : null;
    if (unwrapTarget) {
      return {
        id: unwrapTarget.id,
        type: unwrapTarget.type,
        authorName: unwrapTarget.isAnonymous ? 'Anonymous Student' : unwrapTarget.authorName,
        authorUsername: unwrapTarget.isAnonymous ? 'anon_student' : unwrapTarget.authorUsername,
        authorAvatar: unwrapTarget.isAnonymous ? undefined : unwrapTarget.authorAvatar,
        authorCampus: unwrapTarget.authorCampus,
        isAnonymous: Boolean(unwrapTarget.isAnonymous),
        title: unwrapTarget.title,
        content: unwrapTarget.content,
        mediaUrl: unwrapTarget.mediaUrl,
        mediaType: unwrapTarget.mediaType,
        createdAt: unwrapTarget.createdAt,
      };
    }
    return {
      id: source.id,
      type: source.type,
      authorName: source.isAnonymous ? 'Anonymous Student' : source.authorName,
      authorUsername: source.isAnonymous ? 'anon_student' : source.authorUsername,
      authorAvatar: source.isAnonymous ? undefined : source.authorAvatar,
      authorCampus: source.authorCampus,
      isAnonymous: Boolean(source.isAnonymous),
      title: source.title,
      content: source.content,
      mediaUrl: source.mediaUrl,
      mediaType: source.mediaType,
      createdAt: source.createdAt,
    };
  };

  const openQuoteComposer = (sourcePost: SocialPost) => {
    if (!requireAuth('quote or repost campus posts')) return;
    const unwrapTarget =
      !sourcePost.content?.trim() && !sourcePost.mediaUrl && sourcePost.quotedPostSnapshot
        ? sourcePost.quotedPostSnapshot
        : null;
    const effectivePost: SocialPost = unwrapTarget
      ? {
          ...sourcePost,
          id: unwrapTarget.id,
          type: unwrapTarget.type,
          authorName: unwrapTarget.authorName,
          authorUsername: unwrapTarget.authorUsername,
          authorAvatar: unwrapTarget.authorAvatar,
          authorCampus: unwrapTarget.authorCampus,
          isAnonymous: unwrapTarget.isAnonymous,
          title: unwrapTarget.title,
          content: unwrapTarget.content,
          mediaUrl: unwrapTarget.mediaUrl,
          mediaType: unwrapTarget.mediaType,
          createdAt: unwrapTarget.createdAt,
          quotedPostSnapshot: undefined,
        }
      : sourcePost;
    setDraftHashtag(null);
    setDraftPostType('post');
    setDraftQuotedPost(effectivePost);
    setIsCreateModalOpen(true);
  };

  const createSocialPost = (params: {
    type: SocialPostType;
    content: string;
    title?: string;
    category?: string;
    hashtags?: string[];
    isAnonymous?: boolean;
    pollOptions?: { text: string }[];
    characterMood?: string;
    media?: { mediaUrl: string; mediaType: 'image' | 'video' | 'gif' };
    quotedPost?: QuotedPostPreview;
  }): SocialPost => {
    if (!requireAuth('create posts, polls, or confessions')) return socialPosts[0];
    if (!canUserWrite('create posts')) return socialPosts[0];
    if (
      !acquireMutationLock(
        `create_post:${params.type}:${(params.title || '').trim().slice(0, 40)}:${params.content.trim().slice(0, 64)}:${params.media?.mediaUrl || ''}`,
        1500
      )
    ) {
      return socialPosts[0];
    }
    if (params.type === 'confession' && !platformSettings.allowAnonymousConfessions && !isAdminUnlocked) {
      showToast('Anonymous confessions are temporarily disabled by Campus Moderators.', 'error');
      return socialPosts[0];
    }
    const blocked = findBlockedWord(
      `${params.title || ''} ${params.content} ${(params.pollOptions || []).map((o) => o.text).join(' ')}`
    );
    if (blocked) {
      showToast(`Post blocked: contains prohibited word ("${blocked}").`, 'error');
      return socialPosts[0];
    }
    const isAnon = params.isAnonymous ?? (params.type === 'confession');
    const chosenMood = params.characterMood || characterMood;
    const postAvatar = isAnon
      ? undefined
      : applyMoodToAvatarUrl(user.avatarUrl, chosenMood, user.username);

    const resolvedCategory = inferCanonicalPostCategory({
      category: params.category || (params.type === 'confession' ? 'School' : 'Campus Life'),
      title: params.title,
      content: params.content,
      hashtags: params.hashtags,
      pollOptions: params.pollOptions,
    });
    const defaultHashtag =
      normalizeHashtag(resolvedCategory.replace(/[^a-zA-Z0-9]/g, '')) || '#CampusLife';
    const mergedHashtags = mergePostHashtags(
      params.hashtags || [],
      params.title,
      params.content
    );
    const finalHashtags = mergedHashtags.length > 0 ? mergedHashtags : [defaultHashtag];

    const cleanBodyText = params.content.trim();
    const encodedBodyForDb = encodeSocialPostEnvelope(cleanBodyText, {
      mediaUrl: params.media?.mediaUrl,
      mediaType: params.media?.mediaType,
      quotedPostSnapshot: params.quotedPost,
    });

    const tempPostId = `post_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const newPost: SocialPost = {
      id: tempPostId,
      type: params.type,
      authorName: isAnon ? 'Anonymous' : user.displayName,
      authorUsername: isAnon ? 'anon_student' : user.username,
      authorAvatar: postAvatar,
      authorCampus: user.campus || 'Chrisland University',
      authorUserId: user.id || undefined,
      authorIsVerified: Boolean(!isAnon && (user.isVerified || user.isCreator)),
      isAnonymous: isAnon,
      category: resolvedCategory,
      title: params.title,
      content: cleanBodyText,
      mediaUrl: params.media?.mediaUrl,
      mediaType: params.media?.mediaType,
      quotedPostId: params.quotedPost?.id,
      quotedPostSnapshot: params.quotedPost,
      hashtags: finalHashtags,
      createdAt: 'Just now',
      createdTimestamp: Date.now(),
      likes: 0,
      hasLiked: false,
      commentsCount: 0,
      sharesCount: 0,
      isBookmarked: false,
      pollOptions: params.pollOptions
        ? params.pollOptions.map((opt, i) => ({
            id: `opt_${Date.now()}_${i}`,
            text: opt.text.trim(),
            votes: 0,
          }))
        : undefined,
      pollTotalVotes: params.pollOptions ? 0 : undefined,
      pollExpiresIn: params.pollOptions ? '24h left' : undefined,
      comments: [],
    };

    setSocialPosts((prev) => [newPost, ...prev]);

    // Trigger Vector Generation Edge Listener immediately for local/optimistic post
    triggerPostVectorGeneration({
      postId: tempPostId,
      type: newPost.type,
      category: newPost.category,
      title: newPost.title,
      content: newPost.content,
      hashtags: newPost.hashtags,
      authorCampus: newPost.authorCampus,
    });

    if (supabase) {
      supabase
        .from('social_posts')
        .insert({
          type: newPost.type,
          author_user_id: user.id && /^[0-9a-f-]{36}$/i.test(user.id) ? user.id : null,
          author_name: newPost.authorName,
          author_username: newPost.authorUsername,
          author_avatar: postAvatar || null,
          author_campus: newPost.authorCampus || 'Chrisland University',
          is_anonymous: isAnon,
          category: newPost.category || 'Campus Life',
          title: newPost.title || null,
          content: encodedBodyForDb,
          hashtags: newPost.hashtags || [],
          poll_expires_in: newPost.pollExpiresIn || null,
        })
        .select('id')
        .maybeSingle()
        .then(async ({ data: inserted, error }) => {
          if (!error && inserted?.id && supabase) {
            const realPostId = String(inserted.id);
            setSocialPosts((prev) =>
              prev.map((p) => (p.id === tempPostId ? { ...p, id: realPostId } : p))
            );
            setSelectedPost((prev) =>
              prev && prev.id === tempPostId ? { ...prev, id: realPostId } : prev
            );
            // Trigger Vector Generation Edge Listener with persisted Supabase UUID
            triggerPostVectorGeneration({
              postId: realPostId,
              type: newPost.type,
              category: newPost.category,
              title: newPost.title,
              content: newPost.content,
              hashtags: newPost.hashtags,
              authorCampus: newPost.authorCampus,
            });
            if (params.pollOptions && params.pollOptions.length > 0) {
              const { data: insertedOptions } = await supabase
                .from('poll_options')
                .insert(
                  params.pollOptions.map((opt, idx) => ({
                    post_id: realPostId,
                    text: opt.text.trim(),
                    sort_order: idx,
                  }))
                )
                .select('id, text, votes, sort_order');

              if (insertedOptions && insertedOptions.length > 0) {
                const sortedDbOptions = [...insertedOptions]
                  .sort((a: any, b: any) => (a.sort_order ?? 0) - (b.sort_order ?? 0));

                let pendingVotedRealOptionId: string | undefined;
                const syncRealOptions = (p: SocialPost): SocialPost => {
                  const localOpts = p.pollOptions || [];
                  const mappedOptions = sortedDbOptions.map((dbOpt: any, idx: number) => {
                    const localOpt = localOpts[idx];
                    const wasLocalVoted = Boolean(localOpt && p.userVotedOptionId === localOpt.id);
                    if (wasLocalVoted) {
                      pendingVotedRealOptionId = dbOpt.id;
                    }
                    return {
                      id: dbOpt.id,
                      text: dbOpt.text,
                      votes: wasLocalVoted ? Math.max(1, dbOpt.votes ?? 0) : dbOpt.votes ?? 0,
                    };
                  });
                  return {
                    ...p,
                    pollOptions: mappedOptions,
                    userVotedOptionId: pendingVotedRealOptionId || p.userVotedOptionId,
                    pollTotalVotes: mappedOptions.reduce((sum, o) => sum + (o.votes || 0), 0),
                  };
                };

                setSocialPosts((prev) =>
                  prev.map((p) => (p.id === realPostId ? syncRealOptions(p) : p))
                );
                setSelectedPost((prev) =>
                  prev && prev.id === realPostId ? syncRealOptions(prev) : prev
                );

                if (pendingVotedRealOptionId && supabase) {
                  pendingPollVotesRef.current[realPostId] = {
                    optionId: pendingVotedRealOptionId,
                    ts: Date.now(),
                  };
                  await supabase.rpc('cast_poll_vote', {
                    p_post_id: realPostId,
                    p_option_id: pendingVotedRealOptionId,
                  });
                }
              }
            }
            queryClient.invalidateQueries({ queryKey: ['bopoi', 'socialPosts'] });
          }
        });
    }

    showToast(
      params.quotedPost
        ? params.content.trim()
          ? 'Quote posted to campus feed!'
          : 'Reposted to your campus feed!'
        : `${
            params.type === 'confession'
              ? 'Confession'
              : params.type === 'poll'
              ? 'Poll'
              : params.type === 'discussion'
              ? 'Discussion'
              : 'Post'
          } published!`,
      'success'
    );
    return newPost;
  };

  const repostSocialPost = (sourcePost: SocialPost) => {
    if (!requireAuth('repost campus posts')) return;
    if (!canUserWrite('repost posts')) return;
    const quotedPreview = toQuotedPreview(sourcePost);
    incrementPostShare(sourcePost.id);
    createSocialPost({
      type: 'post',
      content: '',
      category: sourcePost.category || 'Campus Life',
      hashtags: sourcePost.hashtags,
      isAnonymous: false,
      characterMood,
      quotedPost: quotedPreview,
    });
  };

  const executeDeleteSocialPost = (postId: string) => {
    markAdminDeletedPost(postId);
    setSocialPosts((prev) => prev.filter((p) => p.id !== postId));
    if (selectedPost?.id === postId) {
      setSelectedPost(null);
      goBack('home');
    }
    if (supabase && /^[0-9a-f-]{36}$/i.test(postId)) {
      trackSupabaseMutation(
        'delete_social_post',
        supabase
          .from('social_posts')
          .delete()
          .eq('id', postId)
      );
    }
    if (isAdminUnlockedRef.current) {
      recordAdminAudit('delete_post', 'social_post', postId, `Deleted post ${postId.slice(0, 8)}`);
    }
    showToast('Post removed from feed', 'info');
  };

  const deleteSocialPost = (postId: string) => {
    const targetPost = socialPosts.find((p) => p.id === postId);
    const postTypeLabel =
      targetPost?.type === 'confession'
        ? 'confession'
        : targetPost?.type === 'poll'
        ? 'poll'
        : targetPost?.type === 'discussion'
        ? 'discussion'
        : 'post';
    const preview = targetPost?.title || targetPost?.content || '';
    const snippet = preview
      ? `"${preview.slice(0, 65)}${preview.length > 65 ? '...' : ''}"`
      : `this ${postTypeLabel}`;

    requestConfirm({
      badge: `Delete ${postTypeLabel}`,
      title: `Delete this ${postTypeLabel}?`,
      description: `Are you sure you want to permanently remove ${snippet} and all of its comments from the campus feed? This cannot be undone.`,
      confirmLabel: `Yes, Delete ${postTypeLabel.charAt(0).toUpperCase() + postTypeLabel.slice(1)}`,
      variant: 'danger',
      icon: 'delete',
      onConfirm: () => {
        executeDeleteSocialPost(postId);
      },
    });
  };

  const reportPost = (
    postId: string,
    reason: string = 'Community guidelines violation',
    details?: string
  ): ModerationReport => {
    const existingDuplicate = moderationReports.find(
      (r) => r.targetType === 'social_post' && r.targetId === postId
    );
    if (
      existingDuplicate &&
      !acquireMutationLock(`report_post:${postId}:${reason}`, 1500)
    ) {
      return existingDuplicate;
    }
    const targetPost = socialPosts.find((p) => p.id === postId);
    const fullReason = details?.trim() ? `${reason} — ${details.trim()}` : reason;
    const now = Date.now();
    const reportId = `rep_${now}`;
    const preview = targetPost
      ? [targetPost.title, targetPost.content].filter(Boolean).join(': ').slice(0, 140)
      : undefined;

    const newReport: ModerationReport = {
      id: reportId,
      reporterUserId: user.id || undefined,
      reporterUsername: user.username || 'student',
      targetType: 'social_post',
      targetId: postId,
      targetPreview: preview,
      reason: fullReason,
      status: 'pending',
      reporterLastReadAt: now,
      ticketMessages: [
        {
          id: `rcm_init_${now}`,
          reportId,
          senderRole: 'reporter',
          senderName: user.displayName || (user.username ? `@${user.username}` : 'Student'),
          senderUsername: user.username || undefined,
          text: fullReason,
          createdAt: 'Just now',
          createdTimestamp: now,
        },
      ],
      createdAt: 'Just now',
      createdTimestamp: now,
    };

    setModerationReports((prev) => [newReport, ...prev]);
    const existing = safeReadJsonArray<string>('bopoi_reported_posts', []);
    if (!existing.includes(postId)) {
      safeWriteJson('bopoi_reported_posts', [...existing, postId], { trimArrayMax: 150 });
    }

    persistNewReportToBackends(newReport, false);
    showToast('Report opened! Chat with campus moderators in Settings.', 'success');
    return newReport;
  };

  // ============================================================================
  // ADMIN CONSOLE ACTIONS (FULL CRUD + REAL-TIME MODERATION ACROSS ALL 27 TABLES)
  // ============================================================================
  const recordAdminAudit = (actionType: string, targetType: string, targetId: string, summary: string) => {
    if (!isAdminUnlockedRef.current) return;
    const adminName = user.username || 'admin';
    const newLog: AdminAuditLog = {
      id: `audit_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      adminUsername: adminName,
      actionType,
      targetType,
      targetId,
      summary,
      createdAt: 'Just now',
      createdTimestamp: Date.now(),
    };
    setAdminAuditLogs((prev) => [newLog, ...prev.slice(0, 99)]);
    if (supabase) {
      trackSupabaseMutation(
        'record_admin_audit',
        supabase.from('admin_audit_logs').insert({
          admin_user_id: user.id && /^[0-9a-f-]{36}$/i.test(user.id) ? user.id : null,
          admin_username: adminName,
          action_type: actionType,
          target_type: targetType,
          target_id: targetId,
          summary,
        })
      );
    }
  };

  const adminUpdateUser = (targetUserId: string, updates: Partial<UserProfile>) => {
    if (!isAdminUnlockedRef.current) return;

    const existingAcc = accounts.find(
      (acc) => acc.id === targetUserId || acc.username.toLowerCase() === targetUserId.toLowerCase()
    );
    const existingCreator = creators.find(
      (cr) => cr.id === targetUserId || cr.username.toLowerCase() === targetUserId.toLowerCase()
    );
    const matchingPost = socialPosts.find(
      (p) =>
        p.authorUserId === targetUserId ||
        p.authorUsername.toLowerCase() === targetUserId.toLowerCase()
    );

    const targetUsername =
      updates.username ||
      existingAcc?.username ||
      existingCreator?.username ||
      matchingPost?.authorUsername ||
      targetUserId.replace(/^usr_/, '');

    // Prevent an admin from accidentally locking themselves out of the admin console
    if (
      (user.id === targetUserId || user.username.toLowerCase() === targetUsername.toLowerCase()) &&
      updates.isAdmin === false
    ) {
      showToast('Cannot revoke admin privileges from your own active session.', 'error');
      return;
    }

    const executeAdminUpdateUser = () => {
      // If suspending a user, automatically pause their anonymous link
      const normalizedUpdates: Partial<UserProfile> = {
        ...updates,
        ...(updates.isSuspended === true ? { linkActive: false } : {}),
        ...(updates.isSuspended === false && existingAcc?.linkActive === false
          ? { linkActive: true }
          : {}),
      };

    saveAdminUserOverride([targetUserId, targetUsername], normalizedUpdates);

    setAccounts((prev) => {
      const found = prev.some(
        (acc) =>
          acc.id === targetUserId || acc.username.toLowerCase() === targetUsername.toLowerCase()
      );
      if (found) {
        return prev.map((acc) => {
          if (
            acc.id !== targetUserId &&
            acc.username.toLowerCase() !== targetUsername.toLowerCase()
          ) {
            return acc;
          }
          return { ...acc, ...normalizedUpdates };
        });
      }
      // Synthesize a full account entry if the user was only a post author
      const synthesized: UserProfile = {
        id: targetUserId,
        username: targetUsername,
        displayName:
          normalizedUpdates.displayName ||
          existingCreator?.name ||
          matchingPost?.authorName ||
          targetUsername,
        email: `${targetUsername}@bopoi.edu.ng`,
        avatarUrl:
          existingCreator?.avatarUrl ||
          matchingPost?.authorAvatar ||
          serializeCharacterConfig(generateDeterministicCharacter(targetUsername)),
        bio: normalizedUpdates.bio || existingCreator?.bio || 'Campus student on Bopoi',
        linkActive: normalizedUpdates.linkActive ?? true,
        followersCount: existingCreator?.followersCount ?? 0,
        followingCount: existingCreator?.followingCount ?? 0,
        campus:
          normalizedUpdates.campus ||
          existingCreator?.campus ||
          matchingPost?.authorCampus ||
          'Chrisland University',
        customPrompt:
          normalizedUpdates.customPrompt || "There's something you've been wanting to ask...",
        role: normalizedUpdates.role || 'student',
        isAdmin: Boolean(normalizedUpdates.isAdmin || normalizedUpdates.role === 'admin'),
        isVerified: Boolean(normalizedUpdates.isVerified || normalizedUpdates.isCreator),
        isCreator: Boolean(normalizedUpdates.isCreator ?? normalizedUpdates.isVerified),
        isSuspended: Boolean(normalizedUpdates.isSuspended),
        suspensionReason: normalizedUpdates.suspensionReason,
        createdAt: 'Active',
      };
      saveAdminCreatedUser(synthesized);
      return [synthesized, ...prev];
    });

    setCreators((prev) =>
      prev.map((cr) => {
        if (
          cr.id !== targetUserId &&
          cr.username.toLowerCase() !== targetUsername.toLowerCase()
        ) {
          return cr;
        }
        return {
          ...cr,
          name: normalizedUpdates.displayName ?? cr.name,
          username: normalizedUpdates.username ?? cr.username,
          campus: normalizedUpdates.campus ?? cr.campus,
          bio: normalizedUpdates.bio ?? cr.bio,
          isVerified:
            normalizedUpdates.isVerified !== undefined
              ? normalizedUpdates.isVerified
              : normalizedUpdates.isCreator !== undefined
              ? normalizedUpdates.isCreator
              : cr.isVerified,
          isAdmin: normalizedUpdates.isAdmin ?? cr.isAdmin,
        };
      })
    );

    // Update socialPosts immediately so verified badge or display name changes reflect across all feeds
    setSocialPosts((prev) =>
      prev.map((p) => {
        if (
          p.authorUserId !== targetUserId &&
          p.authorUsername.toLowerCase() !== targetUsername.toLowerCase()
        ) {
          return p;
        }
        return {
          ...p,
          authorName: normalizedUpdates.displayName ?? p.authorName,
          authorCampus: normalizedUpdates.campus ?? p.authorCampus,
          authorIsVerified:
            normalizedUpdates.isVerified !== undefined
              ? normalizedUpdates.isVerified
              : normalizedUpdates.isCreator !== undefined
              ? normalizedUpdates.isCreator
              : p.authorIsVerified,
        };
      })
    );

    if (user.id === targetUserId || user.username.toLowerCase() === targetUsername.toLowerCase()) {
      setUser((prev) => ({ ...prev, ...normalizedUpdates }));
    }

    setSelectedPublicUser((prevPub) => {
      if (!prevPub) return prevPub;
      if (
        prevPub.id !== targetUserId &&
        prevPub.username.toLowerCase() !== targetUsername.toLowerCase()
      ) {
        return prevPub;
      }
      return {
        ...prevPub,
        ...normalizedUpdates,
        ...(normalizedUpdates.displayName ? { name: normalizedUpdates.displayName } : {}),
      } as any;
    });

    if (supabase) {
      const fullPatch: Record<string, any> = {};
      const corePatch: Record<string, any> = {};
      if (normalizedUpdates.displayName !== undefined) {
        fullPatch.display_name = normalizedUpdates.displayName;
        corePatch.display_name = normalizedUpdates.displayName;
      }
      if (normalizedUpdates.username !== undefined) {
        fullPatch.username = normalizedUpdates.username;
        corePatch.username = normalizedUpdates.username;
      }
      if (normalizedUpdates.campus !== undefined) {
        fullPatch.campus = normalizedUpdates.campus;
        corePatch.campus = normalizedUpdates.campus;
      }
      if (normalizedUpdates.bio !== undefined) {
        fullPatch.bio = normalizedUpdates.bio;
        corePatch.bio = normalizedUpdates.bio;
      }
      if (normalizedUpdates.customPrompt !== undefined) {
        fullPatch.custom_prompt = normalizedUpdates.customPrompt;
        corePatch.custom_prompt = normalizedUpdates.customPrompt;
      }
      if (normalizedUpdates.linkActive !== undefined) {
        fullPatch.link_active = normalizedUpdates.linkActive;
        corePatch.link_active = normalizedUpdates.linkActive;
      }
      if (normalizedUpdates.role !== undefined) fullPatch.role = normalizedUpdates.role;
      if (normalizedUpdates.isAdmin !== undefined) {
        fullPatch.is_admin = normalizedUpdates.isAdmin;
        corePatch.is_admin = normalizedUpdates.isAdmin;
      }
      if (normalizedUpdates.isVerified !== undefined) {
        fullPatch.is_verified = normalizedUpdates.isVerified;
        corePatch.is_creator = normalizedUpdates.isVerified;
      }
      if (normalizedUpdates.isCreator !== undefined) {
        fullPatch.is_creator = normalizedUpdates.isCreator;
        corePatch.is_creator = normalizedUpdates.isCreator;
      }
      if (normalizedUpdates.isSuspended !== undefined) {
        fullPatch.is_suspended = normalizedUpdates.isSuspended;
      }
      if (normalizedUpdates.suspensionReason !== undefined) {
        fullPatch.suspension_reason = normalizedUpdates.suspensionReason;
      }

      const sb = supabase;
      const isUuid = /^[0-9a-f-]{36}$/i.test(targetUserId);
      const runUpdate = async () => {
        try {
          const query = isUuid
            ? sb.from('profiles').update(fullPatch).eq('id', targetUserId)
            : sb.from('profiles').update(fullPatch).ilike('username', targetUsername);
          const { error } = await query;
          if (error) {
            logSupabaseWarn('admin_update_profile_full', error, { targetUsername });
            if (Object.keys(corePatch).length > 0 && isMissingColumnError(error)) {
              const fallbackRes = isUuid
                ? await sb.from('profiles').update(corePatch).eq('id', targetUserId)
                : await sb.from('profiles').update(corePatch).ilike('username', targetUsername);
              if (fallbackRes.error) {
                logSupabaseWarn('admin_update_profile_core', fallbackRes.error, { targetUsername });
              }
            }
          }
          queryClient.invalidateQueries({ queryKey: ['bopoi', 'profiles'] });
        } catch (err) {
          logSupabaseWarn('admin_update_profile', err, { targetUsername });
        }
      };
      void runUpdate();
    }

    const actionSummary =
      updates.isVerified !== undefined
        ? `${updates.isVerified ? 'Verified' : 'Unverified'} @${targetUsername}`
        : updates.isSuspended !== undefined
        ? `${updates.isSuspended ? 'Suspended' : 'Restored'} @${targetUsername}`
        : updates.isAdmin !== undefined
        ? `${updates.isAdmin ? 'Granted Admin to' : 'Revoked Admin from'} @${targetUsername}`
        : `Updated @${targetUsername} (${Object.keys(updates).join(', ')})`;

    recordAdminAudit('update_user', 'profile', targetUserId, actionSummary);
    showToast(actionSummary, 'success');
    };

    const isSingleToggle =
      Object.keys(updates).length <= 2 &&
      (updates.isVerified !== undefined ||
        updates.isSuspended !== undefined ||
        updates.isAdmin !== undefined ||
        updates.linkActive !== undefined);

    if (isSingleToggle) {
      const title =
        updates.isSuspended !== undefined
          ? `${updates.isSuspended ? 'Suspend / Ban' : 'Restore'} @${targetUsername}?`
          : updates.isAdmin !== undefined
          ? `${updates.isAdmin ? 'Grant Admin Role to' : 'Revoke Admin Role from'} @${targetUsername}?`
          : updates.isVerified !== undefined
          ? `${updates.isVerified ? 'Verify' : 'Remove Verification from'} @${targetUsername}?`
          : `${updates.linkActive ? 'Reopen' : 'Pause'} @${targetUsername}'s Q&A Link?`;

      const description =
        updates.isSuspended !== undefined
          ? updates.isSuspended
            ? `Suspending @${targetUsername} will immediately block them from posting, commenting, or receiving anonymous messages.`
            : `Restoring @${targetUsername} will lift their suspension and re-enable their account across Bopoi.`
          : updates.isAdmin !== undefined
          ? updates.isAdmin
            ? `Granting Admin privileges to @${targetUsername} gives them full access to the Bopoi Admin Console and moderation controls.`
            : `Revoking Admin privileges from @${targetUsername} will return their account to a standard student role.`
          : updates.isVerified !== undefined
          ? updates.isVerified
            ? `Awarding the Bopoi Verified Creator badge to @${targetUsername} will display their official seal across profiles, feeds, comments, and search.`
            : `Removing verification from @${targetUsername} will hide their Verified Creator badge across Bopoi.`
          : `Are you sure you want to ${updates.linkActive ? 'reopen' : 'pause'} @${targetUsername}'s anonymous Q&A link?`;

      requestConfirm({
        badge: 'Admin User Action',
        title,
        description,
        confirmLabel: 'Confirm Action',
        variant:
          updates.isSuspended === true || updates.isAdmin === false ? 'danger' : 'primary',
        icon:
          updates.isSuspended !== undefined
            ? 'shield'
            : updates.isVerified !== undefined
            ? 'verify'
            : 'sparkle',
        onConfirm: executeAdminUpdateUser,
      });
      return;
    }

    executeAdminUpdateUser();
  };

  const adminDeleteUser = (targetUserId: string) => {
    if (!isAdminUnlockedRef.current) return;
    const targetAcc = accounts.find(
      (a) => a.id === targetUserId || a.username.toLowerCase() === targetUserId.toLowerCase()
    );
    const uname = targetAcc?.username || targetUserId.replace(/^usr_/, '');

    if (user.id === targetUserId || user.username.toLowerCase() === uname.toLowerCase()) {
      showToast('Cannot delete your own active admin account.', 'error');
      return;
    }

    requestConfirm({
      badge: 'Admin Account Deletion',
      title: `Permanently delete @${uname}?`,
      description: `Are you sure you want to permanently delete @${uname}'s student profile and remove all of their posts from Bopoi? This action cannot be undone.`,
      confirmLabel: `Delete @${uname}`,
      variant: 'danger',
      icon: 'delete',
      onConfirm: () => {
        markAdminDeletedUser([targetUserId, uname]);

        setAccounts((prev) =>
          prev.filter((a) => a.id !== targetUserId && a.username.toLowerCase() !== uname.toLowerCase())
        );
        setCreators((prev) =>
          prev.filter((c) => c.id !== targetUserId && c.username.toLowerCase() !== uname.toLowerCase())
        );
        setSocialPosts((prev) =>
          prev.filter(
            (p) =>
              p.authorUserId !== targetUserId &&
              p.authorUsername.toLowerCase() !== uname.toLowerCase()
          )
        );

        if (supabase) {
          const isUuid = /^[0-9a-f-]{36}$/i.test(targetUserId);
          const delQuery = isUuid
            ? supabase.from('profiles').delete().eq('id', targetUserId)
            : supabase.from('profiles').delete().ilike('username', uname);
          trackSupabaseMutation(
            'admin_delete_user',
            Promise.resolve(delQuery).then((res) => {
              if (!res.error) {
                queryClient.invalidateQueries({ queryKey: ['bopoi', 'profiles'] });
              }
              return res;
            })
          );
        }

        recordAdminAudit('delete_user', 'profile', targetUserId, `Deleted user account @${uname}`);
        showToast(`Deleted account @${uname}`, 'info');
      },
    });
  };

  const adminCreateUser = (params: {
    displayName: string;
    username: string;
    email: string;
    campus: string;
    role: 'student' | 'creator' | 'moderator' | 'admin';
    isVerified?: boolean;
  }) => {
    if (!isAdminUnlockedRef.current) return;
    const cleanUsername = params.username.trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (!cleanUsername || !params.displayName.trim()) {
      showToast('Please enter both a display name and username.', 'error');
      return;
    }

    const generatedId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `usr_${cleanUsername}_${Date.now().toString(36)}`;

    const verifiedFlag = Boolean(
      params.isVerified !== undefined
        ? params.isVerified
        : params.role === 'creator' || params.role === 'admin'
    );

    const newProfile: UserProfile = {
      id: generatedId,
      username: cleanUsername,
      displayName: params.displayName.trim(),
      email: params.email.trim() || `${cleanUsername}@bopoi.edu.ng`,
      avatarUrl: serializeCharacterConfig(generateDeterministicCharacter(cleanUsername)),
      bio: `Campus ${params.role} at ${params.campus}`,
      linkActive: true,
      followersCount: 0,
      followingCount: 0,
      campus: params.campus || 'University of Lagos',
      customPrompt: "There's something you've been wanting to ask...",
      role: params.role,
      isAdmin: params.role === 'admin',
      isVerified: verifiedFlag,
      isCreator: verifiedFlag || params.role === 'creator',
      isSuspended: false,
      createdAt: 'Just now',
    };

    saveAdminCreatedUser(newProfile);
    saveAdminUserOverride([newProfile.id, cleanUsername], newProfile);

    setAccounts((prev) => [newProfile, ...prev.filter((a) => a.username.toLowerCase() !== cleanUsername)]);
    setCreators((prev) => [
      {
        id: newProfile.id,
        name: newProfile.displayName,
        username: newProfile.username,
        avatarUrl: newProfile.avatarUrl,
        campus: newProfile.campus || 'University of Lagos',
        bio: newProfile.bio,
        followersCount: 0,
        followingCount: 0,
        isFollowing: false,
        isVerified: newProfile.isVerified,
        isAdmin: newProfile.isAdmin,
      },
      ...prev.filter((c) => c.username.toLowerCase() !== cleanUsername),
    ]);

    if (supabase && /^[0-9a-f-]{36}$/i.test(generatedId)) {
      trackSupabaseMutation(
        'admin_create_user',
        Promise.resolve(
          supabase
            .from('profiles')
            .upsert(
              {
                id: generatedId,
                username: newProfile.username,
                display_name: newProfile.displayName,
                email: newProfile.email,
                avatar_url: newProfile.avatarUrl,
                bio: newProfile.bio,
                campus: newProfile.campus,
                link_active: true,
                is_admin: newProfile.isAdmin,
                is_creator: newProfile.isCreator,
              },
              { onConflict: 'username' }
            )
        ).then((res) => {
          if (!res.error) {
            queryClient.invalidateQueries({ queryKey: ['bopoi', 'profiles'] });
          }
          return res;
        })
      );
    }

    recordAdminAudit(
      'create_user',
      'profile',
      newProfile.id,
      `Created ${params.role} profile @${cleanUsername}`
    );
    showToast(`Added @${cleanUsername} as ${params.role.toUpperCase()}`, 'success');
  };

  const adminUpdatePost = (postId: string, updates: Partial<SocialPost>) => {
    if (!isAdminUnlockedRef.current) return;
    saveAdminPostOverride(postId, updates);
    setSocialPosts((prev) =>
      prev.map((post) => (post.id === postId ? { ...post, ...updates } : post))
    );
    setSelectedPost((prev) => (prev && prev.id === postId ? { ...prev, ...updates } : prev));

    if (supabase && /^[0-9a-f-]{36}$/i.test(postId)) {
      const dbPatch: Record<string, any> = {};
      if (updates.title !== undefined) dbPatch.title = updates.title;
      if (updates.content !== undefined) dbPatch.content = updates.content;
      if (updates.category !== undefined) dbPatch.category = updates.category;
      if (updates.hashtags !== undefined) dbPatch.hashtags = updates.hashtags;
      if (updates.isPinned !== undefined) dbPatch.is_pinned = updates.isPinned;
      if (updates.isFeatured !== undefined) dbPatch.is_featured = updates.isFeatured;
      if (updates.isAnonymous !== undefined) dbPatch.is_anonymous = updates.isAnonymous;

      trackSupabaseMutation(
        'admin_update_post',
        Promise.resolve(
          supabase.from('social_posts').update(dbPatch).eq('id', postId)
        ).then((res) => {
          if (!res.error) {
            queryClient.invalidateQueries({ queryKey: ['bopoi', 'socialPosts'] });
          }
          return res;
        })
      );
    }

    const summary =
      updates.isPinned !== undefined
        ? `${updates.isPinned ? 'Pinned' : 'Unpinned'} post ${postId.slice(0, 8)}`
        : updates.isFeatured !== undefined
        ? `${updates.isFeatured ? 'Featured' : 'Unfeatured'} post ${postId.slice(0, 8)}`
        : `Updated post ${postId.slice(0, 8)} (${Object.keys(updates).join(', ')})`;

    recordAdminAudit('update_post', 'social_post', postId, summary);
    showToast(summary, 'success');
  };

  const executeAdminDeleteComment = (postId: string, commentId: string) => {
    if (!isAdminUnlockedRef.current) return;
    markAdminDeletedComment(commentId);
    const removeFromPost = (post: SocialPost): SocialPost => {
      if (post.id !== postId || !post.comments) return post;
      const nextComments = post.comments.filter(
        (c) => c.id !== commentId && c.parentId !== commentId
      );
      return {
        ...post,
        comments: nextComments,
        commentsCount: nextComments.length,
      };
    };

    setSocialPosts((prev) => prev.map(removeFromPost));
    setSelectedPost((prev) => (prev && prev.id === postId ? removeFromPost(prev) : prev));

    if (supabase && /^[0-9a-f-]{36}$/i.test(commentId)) {
      trackSupabaseMutation(
        'admin_delete_comment',
        Promise.resolve(
          supabase.from('post_comments').delete().eq('id', commentId)
        ).then((res) => {
          if (!res.error) {
            queryClient.invalidateQueries({ queryKey: ['bopoi', 'socialPosts'] });
          }
          return res;
        })
      );
    }

    recordAdminAudit(
      'delete_comment',
      'post_comment',
      commentId,
      `Deleted comment ${commentId.slice(0, 8)} on post ${postId.slice(0, 8)}`
    );
    showToast('Comment removed from thread', 'info');
  };

  const adminDeleteComment = (postId: string, commentId: string) => {
    if (!isAdminUnlockedRef.current) return;
    requestConfirm({
      badge: 'Admin Moderation',
      title: 'Delete this student comment?',
      description:
        'Are you sure you want to permanently remove this comment and any nested replies from the thread?',
      confirmLabel: 'Yes, Delete Comment',
      variant: 'danger',
      icon: 'delete',
      onConfirm: () => {
        executeAdminDeleteComment(postId, commentId);
      },
    });
  };

  const adminUpdateRoom = (roomId: string, updates: Partial<CommunityRoom>) => {
    if (!isAdminUnlockedRef.current) return;
    const targetRoom = rooms.find((r) => r.id === roomId);
    const roomLabel = updates.name || targetRoom?.name || roomId.slice(0, 8);

    const executeRoomUpdate = () => {
      saveAdminRoomOverride(roomId, updates, roomLabel);
      setRooms((prev) =>
        prev.map((r) => (r.id === roomId ? { ...r, ...updates } : r))
      );

      if (updates.iconEmoji !== undefined || updates.iconBg !== undefined) {
        persistRoomIconToDatabase({
          roomId,
          roomName: roomLabel,
          iconEmoji: updates.iconEmoji ?? targetRoom?.iconEmoji ?? '💬',
          iconBg: updates.iconBg ?? targetRoom?.iconBg ?? '#5420F5',
        }).then(({ finalIconEmoji }) => {
          if (finalIconEmoji && updates.iconEmoji && finalIconEmoji !== updates.iconEmoji) {
            setRooms((prev) =>
              prev.map((r) =>
                r.id === roomId ? { ...r, iconEmoji: finalIconEmoji } : r
              )
            );
          }
          queryClient.invalidateQueries({ queryKey: ['bopoi', 'rooms'] });
        });
      }

      if (supabase && /^[0-9a-f-]{36}$/i.test(roomId)) {
        const dbPatch: Record<string, any> = {};
        if (updates.name !== undefined) dbPatch.name = updates.name;
        if (updates.description !== undefined) dbPatch.description = updates.description;
        if (updates.category !== undefined) dbPatch.category = updates.category;
        if (updates.iconEmoji !== undefined) dbPatch.icon_emoji = updates.iconEmoji;
        if (updates.iconBg !== undefined) dbPatch.icon_bg = updates.iconBg;
        if (updates.isAnonymousOnly !== undefined) dbPatch.is_anonymous_only = updates.isAnonymousOnly;
        if (updates.isLocked !== undefined) dbPatch.is_locked = updates.isLocked;
        if (updates.isFeatured !== undefined) dbPatch.is_featured = updates.isFeatured;
        if (updates.tags !== undefined) dbPatch.tags = updates.tags;

        trackSupabaseMutation(
          'admin_update_room',
          Promise.resolve(
            supabase.from('community_rooms').update(dbPatch).eq('id', roomId)
          ).then((res) => {
            if (!res.error) {
              queryClient.invalidateQueries({ queryKey: ['bopoi', 'rooms'] });
            }
            return res;
          })
        );
      }

      const summary =
        updates.isLocked !== undefined
          ? `${updates.isLocked ? 'Locked' : 'Unlocked'} room #${roomLabel}`
          : updates.isAnonymousOnly !== undefined
          ? `Set #${roomLabel} to ${updates.isAnonymousOnly ? 'Anonymous-Only' : 'Public & Anonymous'}`
          : updates.isFeatured !== undefined
          ? `${updates.isFeatured ? 'Featured' : 'Unfeatured'} room #${roomLabel}`
          : `Updated room #${roomLabel}`;

      recordAdminAudit('update_room', 'community_room', roomId, summary);
      showToast(summary, 'success');
    };

    if (
      Object.keys(updates).length === 1 &&
      (updates.isLocked !== undefined ||
        updates.isFeatured !== undefined ||
        updates.isAnonymousOnly !== undefined)
    ) {
      const title =
        updates.isLocked !== undefined
          ? `${updates.isLocked ? 'Lock' : 'Unlock'} #${roomLabel}?`
          : updates.isFeatured !== undefined
          ? `${updates.isFeatured ? 'Feature' : 'Unfeature'} #${roomLabel}?`
          : `Change anonymity mode for #${roomLabel}?`;
      const description =
        updates.isLocked !== undefined
          ? updates.isLocked
            ? `Locking #${roomLabel} will prevent students from sending new messages in this room until an admin unlocks it.`
            : `Unlocking #${roomLabel} will allow students to resume chatting in this room.`
          : updates.isFeatured !== undefined
          ? `Are you sure you want to ${updates.isFeatured ? 'feature' : 'unfeature'} #${roomLabel} on the Campus Home carousel?`
          : `Switch #${roomLabel} to ${
              updates.isAnonymousOnly ? 'Anonymous Masks Only' : 'Allow Public & Anonymous Chat'
            }?`;

      requestConfirm({
        badge: 'Admin Room Control',
        title,
        description,
        confirmLabel: 'Confirm Change',
        variant: updates.isLocked ? 'warning' : 'primary',
        icon: updates.isLocked !== undefined ? (updates.isLocked ? 'lock' : 'unlock') : 'sparkle',
        onConfirm: executeRoomUpdate,
      });
      return;
    }

    executeRoomUpdate();
  };

  const executeAdminDeleteRoomMessage = (roomId: string, messageId: string) => {
    if (!isAdminUnlockedRef.current) return;
    markAdminDeletedRoomMessage(messageId);
    setRooms((prev) =>
      prev.map((room) => {
        if (room.id !== roomId || !room.messages) return room;
        return {
          ...room,
          messages: room.messages.filter((m) => m.id !== messageId),
        };
      })
    );

    if (supabase && /^[0-9a-f-]{36}$/i.test(messageId)) {
      trackSupabaseMutation(
        'admin_delete_room_message',
        Promise.resolve(
          supabase.from('room_messages').delete().eq('id', messageId)
        ).then((res) => {
          if (!res.error) {
            queryClient.invalidateQueries({ queryKey: ['bopoi', 'rooms'] });
          }
          return res;
        })
      );
    }

    recordAdminAudit(
      'delete_room_message',
      'room_message',
      messageId,
      `Deleted chat message in room ${roomId.slice(0, 8)}`
    );
    showToast('Room chat message deleted', 'info');
  };

  const adminDeleteRoomMessage = (roomId: string, messageId: string) => {
    if (!isAdminUnlockedRef.current) return;
    requestConfirm({
      badge: 'Admin Room Moderation',
      title: 'Delete this room chat message?',
      description:
        'Are you sure you want to permanently remove this message from the live room chat?',
      confirmLabel: 'Yes, Delete Message',
      variant: 'danger',
      icon: 'delete',
      onConfirm: () => {
        executeAdminDeleteRoomMessage(roomId, messageId);
      },
    });
  };

  const executeAdminDeleteAnonymousMessage = (messageId: string) => {
    if (!isAdminUnlockedRef.current) return;
    markAdminDeletedAnonMessage(messageId);
    setMessages((prev) => prev.filter((m) => m.id !== messageId));
    setAdminExtraMessages((prev) => prev.filter((m) => m.id !== messageId));
    setAnswers((prev) => {
      const next = { ...prev };
      delete next[messageId];
      return next;
    });

    if (supabase && /^[0-9a-f-]{36}$/i.test(messageId)) {
      trackSupabaseMutation(
        'admin_delete_anonymous_message',
        Promise.resolve(
          supabase.from('anonymous_messages').delete().eq('id', messageId)
        ).then((res) => {
          if (!res.error) {
            queryClient.invalidateQueries({ queryKey: ['bopoi', 'messages'] });
            syncAdminTablesFromSupabase();
          }
          return res;
        })
      );
    }

    recordAdminAudit(
      'delete_anon_message',
      'anonymous_message',
      messageId,
      `Deleted anonymous Q&A message ${messageId.slice(0, 8)}`
    );
    showToast('Anonymous message deleted', 'info');
  };

  const adminDeleteAnonymousMessage = (messageId: string) => {
    if (!isAdminUnlockedRef.current) return;
    requestConfirm({
      badge: 'Admin Q&A Moderation',
      title: 'Delete this anonymous Q&A message?',
      description:
        'Are you sure you want to permanently delete this anonymous inbox question and its associated thread?',
      confirmLabel: 'Yes, Delete Question',
      variant: 'danger',
      icon: 'delete',
      onConfirm: () => {
        executeAdminDeleteAnonymousMessage(messageId);
      },
    });
  };

  const adminDeleteMessageComment = (messageId: string, commentId: string) => {
    if (!isAdminUnlockedRef.current) return;
    requestConfirm({
      badge: 'Admin Convo Moderation',
      title: 'Delete this 1-on-1 convo reply?',
      description:
        'Are you sure you want to permanently delete this reply from the private 2-party conversation?',
      confirmLabel: 'Yes, Delete Reply',
      variant: 'danger',
      icon: 'delete',
      onConfirm: () => {
        const stripComment = (m: AnonymousMessage): AnonymousMessage => {
          if (m.id !== messageId || !m.comments) return m;
          const next = m.comments.filter((c) => c.id !== commentId);
          return { ...m, comments: next, repliesCount: next.length };
        };
        setMessages((prev) => prev.map(stripComment));
        setAdminExtraMessages((prev) => prev.map(stripComment));

        if (supabase && /^[0-9a-f-]{36}$/i.test(commentId)) {
          trackSupabaseMutation(
            'admin_delete_message_comment',
            Promise.resolve(
              supabase.from('message_comments').delete().eq('id', commentId)
            ).then((res) => {
              if (!res.error) {
                queryClient.invalidateQueries({ queryKey: ['bopoi', 'messages'] });
                syncAdminTablesFromSupabase();
              }
              return res;
            })
          );
        }

        recordAdminAudit(
          'delete_convo_reply',
          'message_comment',
          commentId,
          `Deleted private convo reply ${commentId.slice(0, 8)}`
        );
        showToast('Private convo reply removed', 'info');
      },
    });
  };

  const adminDeleteAnswer = (messageId: string) => {
    if (!isAdminUnlockedRef.current) return;
    requestConfirm({
      badge: 'Admin Story Moderation',
      title: 'Remove this public Story Answer card?',
      description:
        'Are you sure you want to permanently remove this published Story Answer card?',
      confirmLabel: 'Yes, Remove Answer',
      variant: 'danger',
      icon: 'delete',
      onConfirm: () => {
        markAdminDeletedAnswer(messageId);
        const targetAnswer = answers[messageId];
        if (targetAnswer?.id) markAdminDeletedAnswer(targetAnswer.id);
        setAnswers((prev) => {
          const next = { ...prev };
          delete next[messageId];
          return next;
        });
        setMessages((prev) =>
          prev.map((m) => (m.id === messageId ? { ...m, isAnswered: false } : m))
        );

        if (supabase && targetAnswer?.id && /^[0-9a-f-]{36}$/i.test(targetAnswer.id)) {
          trackSupabaseMutation(
            'admin_delete_message_answer',
            Promise.resolve(
              supabase.from('message_answers').delete().eq('id', targetAnswer.id)
            ).then((res) => {
              if (!res.error) {
                queryClient.invalidateQueries({ queryKey: ['bopoi', 'answers'] });
              }
              return res;
            })
          );
        }

        recordAdminAudit(
          'delete_story_answer',
          'message_answer',
          messageId,
          `Removed public story answer for message ${messageId.slice(0, 8)}`
        );
        showToast('Story answer removed', 'info');
      },
    });
  };

  const adminResolveReport = (
    reportId: string,
    status: 'resolved' | 'dismissed',
    options?: { deleteTarget?: boolean; banTargetUser?: boolean; adminNotes?: string }
  ) => {
    if (!isAdminUnlockedRef.current) return;
    const targetReport = moderationReports.find((r) => r.id === reportId);
    const isDestructive = Boolean(options?.deleteTarget || options?.banTargetUser);

    requestConfirm({
      badge: 'Moderation Report Resolution',
      title: isDestructive
        ? 'Delete reported content & enforce action?'
        : status === 'dismissed'
        ? 'Dismiss this moderation report?'
        : 'Mark this report as resolved?',
      description: isDestructive
        ? `This will mark the report as resolved, permanently delete the reported ${
            targetReport?.targetType?.replace('_', ' ') || 'content'
          }${options?.banTargetUser ? ', and suspend the offending author account' : ''}.`
        : `Are you sure you want to mark this ${
            targetReport?.targetType?.replace('_', ' ') || 'moderation'
          } report as ${status}?`,
      confirmLabel: isDestructive
        ? 'Yes, Enforce & Resolve'
        : status === 'dismissed'
        ? 'Yes, Dismiss Report'
        : 'Yes, Mark Resolved',
      variant: isDestructive ? 'danger' : status === 'dismissed' ? 'warning' : 'primary',
      icon: isDestructive ? 'shield' : 'verify',
      onConfirm: () => {
        const now = Date.now();
        const modLabel = user.username ? `@${user.username}` : 'Campus Moderator';
        const statusText = options?.deleteTarget
          ? `${modLabel} resolved this ticket and removed the reported content.`
          : status === 'resolved'
          ? `${modLabel} marked this ticket as resolved.`
          : `${modLabel} reviewed and dismissed this ticket.`;
        const noteSuffix = options?.adminNotes?.trim() ? ` Note: ${options.adminNotes.trim()}` : '';
        const sysMsg: ReportChatMessage = {
          id: `rcm_sys_${now}`,
          reportId,
          senderRole: 'system',
          senderName: 'Campus Moderation',
          text: `${statusText}${noteSuffix}`,
          createdAt: 'Just now',
          createdTimestamp: now,
        };

        let resolvedReportSnapshot: ModerationReport | null = null;
        setModerationReports((prev) =>
          prev.map((r) => {
            if (r.id !== reportId) return r;
            const existingMsgs =
              r.ticketMessages && r.ticketMessages.length > 0
                ? r.ticketMessages
                : [
                    {
                      id: `init_${r.id}`,
                      reportId: r.id,
                      senderRole: 'reporter' as const,
                      senderName: r.reporterUsername ? `@${r.reporterUsername}` : 'Student',
                      senderUsername: r.reporterUsername,
                      text: r.reason,
                      createdAt: r.createdAt || 'Just now',
                      createdTimestamp: r.createdTimestamp || now - 1000,
                    },
                  ];
            const nextRep: ModerationReport = {
              ...r,
              status,
              adminNotes: options?.adminNotes ?? r.adminNotes,
              resolvedAt: 'Just now',
              moderatorLastReadAt: now,
              ticketMessages: [...existingMsgs, sysMsg],
            };
            resolvedReportSnapshot = nextRep;
            return nextRep;
          })
        );

        if (options?.deleteTarget && targetReport) {
          if (targetReport.targetType === 'social_post') {
            executeDeleteSocialPost(targetReport.targetId);
          } else if (targetReport.targetType === 'anonymous_message') {
            executeAdminDeleteAnonymousMessage(targetReport.targetId);
          } else if (targetReport.targetType === 'post_comment') {
            const ownerPost = socialPosts.find((p) =>
              p.comments?.some((c) => c.id === targetReport.targetId)
            );
            if (ownerPost) executeAdminDeleteComment(ownerPost.id, targetReport.targetId);
          } else if (targetReport.targetType === 'room_message') {
            const ownerRoom = rooms.find((rm) =>
              rm.messages?.some((m) => m.id === targetReport.targetId)
            );
            if (ownerRoom) executeAdminDeleteRoomMessage(ownerRoom.id, targetReport.targetId);
          }
        }

        if (options?.banTargetUser && targetReport) {
          const offendingPost = socialPosts.find((p) => p.id === targetReport.targetId);
          if (offendingPost?.authorUserId || offendingPost?.authorUsername) {
            const targetUid = offendingPost.authorUserId || offendingPost.authorUsername;
            saveAdminUserOverride([targetUid, offendingPost.authorUsername], {
              isSuspended: true,
              linkActive: false,
              suspensionReason: `Reported: ${targetReport.reason}`,
            });
            setAccounts((prev) =>
              prev.map((a) =>
                a.id === targetUid ||
                (Boolean(offendingPost.authorUsername) &&
                  (a.username || '').toLowerCase() ===
                    (offendingPost.authorUsername || '').toLowerCase())
                  ? {
                      ...a,
                      isSuspended: true,
                      linkActive: false,
                      suspensionReason: `Reported: ${targetReport.reason}`,
                    }
                  : a
              )
            );
          }
        }

        const serializedNotes = resolvedReportSnapshot
          ? serializeReportCaseEnvelope(resolvedReportSnapshot)
          : options?.adminNotes || null;

        if (typeof fetch !== 'undefined' && !isNavigatorOffline() && !isApiRouteUnavailable('/api/reports/resolve')) {
          getSupabaseAuthHeaders()
            .then((authHeaders) =>
              resilientFetch(
                '/api/reports/resolve',
                {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', ...authHeaders },
                  body: JSON.stringify({
                    reportId,
                    status,
                    systemMessage: sysMsg,
                    adminNotes: options?.adminNotes,
                    fullReport: resolvedReportSnapshot || targetReport,
                  }),
                },
                { timeoutMs: 12000 }
              )
            )
            .then((res) => {
              markApiRouteUnavailable('/api/reports/resolve', res.status);
              if (res.status === 429) {
                showToast(res.error || 'Rate limited while resolving report.', 'error');
              }
              broadcastReportSync();
            })
            .catch((err) => {
              logClientWarn('resolve_report_api', err);
              broadcastReportSync();
            });
        } else {
          broadcastReportSync();
        }

        if (supabase && /^[0-9a-f-]{36}$/i.test(reportId)) {
          supabase
            .rpc('admin_resolve_report', {
              p_report_id: reportId,
              p_status: status,
              p_delete_target: Boolean(options?.deleteTarget),
              p_admin_notes: serializedNotes,
            })
            .then(() => {
              syncAdminTablesFromSupabase();
            });
        }

        recordAdminAudit(
          'resolve_report',
          targetReport?.targetType || 'report',
          reportId,
          `Marked report as ${status}${options?.deleteTarget ? ' and deleted target content' : ''}`
        );
        showToast(`Report marked as ${status}`, 'success');
      },
    });
  };

  const adminBroadcastAnnouncement = (params: {
    title: string;
    body: string;
    campus: string;
    severity: 'info' | 'celebration' | 'urgent';
    actionView?: ActiveAppView;
  }) => {
    if (!isAdminUnlockedRef.current) return;
    const cleanTitle = params.title.trim();
    const cleanBody = params.body.trim();
    if (!cleanTitle || !cleanBody) return;

    const newAnn: CampusAnnouncement = {
      id: `ann_${Date.now()}`,
      title: cleanTitle,
      body: cleanBody,
      campus: params.campus || 'All Campuses',
      badgeLabel:
        params.severity === 'urgent'
          ? 'Urgent Campus Alert'
          : params.severity === 'celebration'
          ? 'Campus Milestone'
          : 'Campus Broadcast',
      severity: params.severity,
      actionView: params.actionView || 'home',
      isActive: true,
      createdByUsername: user.username || 'admin',
      createdAt: 'Just now',
      createdTimestamp: Date.now(),
    };

    setCampusAnnouncements((prev) => [newAnn, ...prev]);

    const newNotif: AppNotification = {
      id: `notif_broadcast_${Date.now()}`,
      type: 'system_alert',
      title: `📢 ${cleanTitle}`,
      body: cleanBody,
      createdAt: 'Just now',
      createdTimestamp: Date.now(),
      isRead: false,
      targetView: params.actionView || 'home',
      actorName: 'Bopoi Campus Admin',
      actorUsername: 'admin',
      isAnonymous: false,
    };
    setNotifications((prev) => [newNotif, ...prev]);

    if (supabase) {
      supabase
        .rpc('admin_broadcast_announcement', {
          p_title: cleanTitle,
          p_body: cleanBody,
          p_campus: params.campus || 'All Campuses',
          p_severity: params.severity,
          p_target_view: params.actionView || 'home',
        })
        .then(() => {
          syncAdminTablesFromSupabase();
        });
    }

    recordAdminAudit(
      'broadcast_announcement',
      'campus_announcement',
      newAnn.id,
      `Broadcasted "${cleanTitle}" to ${params.campus || 'All Campuses'}`
    );
    showToast(`Live announcement broadcasted to ${params.campus || 'All Campuses'}!`, 'success');
  };

  const adminToggleAnnouncementActive = (announcementId: string) => {
    if (!isAdminUnlockedRef.current) return;
    let nextActive = false;
    setCampusAnnouncements((prev) =>
      prev.map((a) => {
        if (a.id !== announcementId) return a;
        nextActive = !a.isActive;
        return { ...a, isActive: nextActive };
      })
    );

    if (supabase && /^[0-9a-f-]{36}$/i.test(announcementId)) {
      supabase
        .from('campus_announcements')
        .update({ is_active: nextActive })
        .eq('id', announcementId)
        .then(() => {
          syncAdminTablesFromSupabase();
        });
    }

    recordAdminAudit(
      'toggle_announcement',
      'campus_announcement',
      announcementId,
      `${nextActive ? 'Activated' : 'Paused'} announcement ${announcementId.slice(0, 8)}`
    );
    showToast(nextActive ? 'Announcement banner activated' : 'Announcement banner paused', 'info');
  };

  const adminDeleteAnnouncement = (announcementId: string) => {
    if (!isAdminUnlockedRef.current) return;
    const targetAnn = campusAnnouncements.find((a) => a.id === announcementId);
    requestConfirm({
      badge: 'Admin Broadcast',
      title: 'Delete this campus announcement?',
      description: `Are you sure you want to permanently delete "${
        targetAnn?.title || 'this announcement'
      }" from the campus broadcast banners?`,
      confirmLabel: 'Yes, Delete Banner',
      variant: 'danger',
      icon: 'delete',
      onConfirm: () => {
        setCampusAnnouncements((prev) => prev.filter((a) => a.id !== announcementId));

        if (supabase && /^[0-9a-f-]{36}$/i.test(announcementId)) {
          supabase
            .from('campus_announcements')
            .delete()
            .eq('id', announcementId)
            .then(() => {
              syncAdminTablesFromSupabase();
            });
        }

        recordAdminAudit(
          'delete_announcement',
          'campus_announcement',
          announcementId,
          `Deleted announcement ${announcementId.slice(0, 8)}`
        );
        showToast('Announcement deleted', 'info');
      },
    });
  };

  const adminUpdatePlatformSettings = (updates: Partial<PlatformSettings>) => {
    if (!isAdminUnlockedRef.current) return;
    const executeSettingsUpdate = () => {
      setPlatformSettings((prev) => {
        const next: PlatformSettings = {
          ...prev,
          ...updates,
          updatedAt: 'Just now',
        };
        if (supabase) {
          supabase
            .rpc('admin_update_platform_settings', {
              p_blocked_words: next.globalBlockedWords,
              p_allow_confessions: next.allowAnonymousConfessions,
              p_allow_new_rooms: next.allowNewRooms,
              p_maintenance_mode: next.maintenanceMode,
            })
            .then(() => {
              syncAdminTablesFromSupabase();
            });
        }
        return next;
      });

      recordAdminAudit(
        'update_platform_settings',
        'platform_settings',
        'global',
        `Updated global platform settings (${Object.keys(updates).join(', ')})`
      );
      showToast('Global platform settings synced in real time', 'success');
    };

    if (updates.maintenanceMode !== undefined) {
      requestConfirm({
        badge: 'Global Platform Switch',
        title: updates.maintenanceMode
          ? 'Enable Campus Maintenance Mode?'
          : 'Disable Campus Maintenance Mode?',
        description: updates.maintenanceMode
          ? 'Enabling Read-Only Maintenance Mode will temporarily pause all new posts, comments, and room messages for non-admin student accounts.'
          : 'Disabling Maintenance Mode will restore full posting, commenting, and room chat across all campuses.',
        confirmLabel: updates.maintenanceMode ? 'Enable Maintenance Mode' : 'Restore Live Mode',
        variant: updates.maintenanceMode ? 'warning' : 'primary',
        icon: updates.maintenanceMode ? 'lock' : 'unlock',
        onConfirm: executeSettingsUpdate,
      });
      return;
    }

    executeSettingsUpdate();
  };

  // Deduplicated union of all anonymous messages on the platform for Admin Console inspection
  const allPlatformMessages = React.useMemo(() => {
    const map = new Map<string, AnonymousMessage>();
    allMessages.forEach((m) => map.set(m.id, m));
    adminExtraMessages.forEach((m) => {
      if (!map.has(m.id)) map.set(m.id, m);
    });
    return Array.from(map.values()).sort((a, b) => b.createdTimestamp - a.createdTimestamp);
  }, [allMessages, adminExtraMessages]);

  const sentMessages = React.useMemo(
    () => allMessages.filter((m) => sentMessageIds.includes(m.id)),
    [allMessages, sentMessageIds]
  );

  const resetToDemo = () => {
    queryClient.invalidateQueries({ queryKey: ['bopoi'], refetchType: 'active' });
    syncAdminTablesFromSupabase();
    showToast('Refreshed live data from database', 'info');
  };

  return (
    <BopoiContext.Provider
      value={{
        user,
        messages,
        answers,
        safetySettings,
        activeTab,
        activeView,
        selectedMessage,
        selectedAnswer,
        inboxFilter,
        deviceMode,
        toasts,
        unreadCount,
        unreadReportsCount,
        notifications: visibleNotifications,
        unreadNotificationsCount,
        markNotificationsRead,
        theme,
        setTheme,
        toggleTheme,
        setActiveTab,
        setActiveView,
        defaultLoginView,
        setDefaultLoginView,
        isStartPagePickerOpen,
        setIsStartPagePickerOpen,
        goBack,
        consumePendingScrollRestore,
        setSelectedMessage,
        setSelectedAnswer,
        setInboxFilter,
        setDeviceMode,
        showToast,
        accounts,
        isAuthenticated,
        loginAccount,
        registerAccount,
        switchAccount,
        logoutAccount,
        completeOnboarding,
        askingRecipient,
        setAskingRecipient,
        openPublicAskFor,
        toggleAnswerLike,
        sendAnonymousMessage,
        markAsRead,
        toggleLinkActive,
        saveAnswer,
        deleteMessage,
        reportMessage,
        blockSender,
        unblockSender,
        clearBlockedSenders,
        submitSupportTicket,
        reportModalTarget,
        openReportModal,
        closeReportModal,
        activeReportTicketId,
        setActiveReportTicketId,
        openTicketInSettings,
        sendReportChatMessage,
        markReportChatRead,
        userModerationReports,
        updateProfile,
        addHiddenWord,
        removeHiddenWord,
        copyUserLink,
        resetToDemo,
        addReaction,
        toggleLike,
        addComment,
        getUnreadConvoCount,
        markConvoAsRead,
        lastSentMessageId,
        setLastSentMessageId,
        sentMessages,
        sentMessageIds,
        socialPosts,
        rooms,
        creators,
        feedTab,
        setFeedTab,
        selectedPost,
        setSelectedPost,
        sharingPost,
        setSharingPost,
        openPostShare,
        incrementPostShare,
        isCreateModalOpen,
        setIsCreateModalOpen: (open: boolean) => {
          if (open && !requireAuth('create posts, polls, or confessions')) return;
          setIsCreateModalOpen(open);
        },
        togglePostLike,
        togglePostBookmark,
        votePoll,
        addPostComment,
        toggleCommentLike,
        toggleJoinRoom,
        toggleFollowCreator,
        followEdges,
        getFollowersForUser,
        getFollowingForUser,
        isFollowingUser,
        selectedRoomId,
        setSelectedRoomId,
        enterRoom,
        isCreateRoomModalOpen,
        setIsCreateRoomModalOpen: (open: boolean) => {
          if (open && !requireAuth('create an anonymous room')) return;
          setIsCreateRoomModalOpen(open);
        },
        createRoom,
        deleteRoom,
        updateRoomIcon,
        sendRoomMessage,
        toggleRoomMessageLike,
        addRoomMessageReaction,
        assignPersonaToRoom,
        getRoomPersona,
        selectedPublicUser,
        setSelectedPublicUser,
        viewUserProfile,
        createSocialPost,
        repostSocialPost,
        openQuoteComposer,
        deleteSocialPost,
        reportPost,
        connectionStatus,
        reconnectRealtime,
        characterMood,
        setCharacterMood,
        availableMoods: CHARACTER_MOODS,
        syncCharacterConfig,
        isSearchModalOpen,
        setIsSearchModalOpen,
        globalSearchQuery,
        setGlobalSearchQuery,
        activeHashtag,
        setActiveHashtag,
        openHashtag,
        draftHashtag,
        setDraftHashtag,
        draftPostType,
        setDraftPostType,
        draftQuotedPost,
        setDraftQuotedPost,
        openCreateWithHashtag,
        activeLegalDoc,
        openLegalDoc,
        highlightedCommentId,
        setHighlightedCommentId,
        shareCommentLink,
        isAdminUnlocked,
        moderationReports,
        campusAnnouncements,
        adminAuditLogs,
        platformSettings,
        allPlatformMessages,
        adminUpdateUser,
        adminDeleteUser,
        adminCreateUser,
        adminUpdatePost,
        adminDeleteComment,
        adminUpdateRoom,
        adminDeleteRoomMessage,
        adminDeleteAnonymousMessage,
        adminDeleteMessageComment,
        adminDeleteAnswer,
        adminResolveReport,
        adminBroadcastAnnouncement,
        adminToggleAnnouncementActive,
        adminDeleteAnnouncement,
        adminUpdatePlatformSettings,
        confirmDialog,
        requestConfirm,
        closeConfirmDialog,
      }}
    >
      {children}
    </BopoiContext.Provider>
  );
};

export const BopoiProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  return (
    <QueryClientProvider client={bopoiQueryClient}>
      <BopoiInnerProvider>{children}</BopoiInnerProvider>
    </QueryClientProvider>
  );
};

export const useBopoi = () => {
  const context = useContext(BopoiContext);
  if (!context) {
    throw new Error('useBopoi must be used within a BopoiProvider');
  }
  return context;
};

export const useCharacterMood = () => {
  const { characterMood, setCharacterMood, availableMoods, user } = useBopoi();
  const currentMoodOption =
    availableMoods.find((m) => m.id === characterMood) || availableMoods[0];

  const getAvatarWithMood = (moodOverride?: string, baseAvatarUrl?: string, seed?: string) => {
    return applyMoodToAvatarUrl(
      baseAvatarUrl ?? user.avatarUrl,
      moodOverride ?? characterMood,
      seed ?? user.username
    );
  };

  return {
    characterMood,
    currentMoodOption,
    setCharacterMood,
    availableMoods,
    getAvatarWithMood,
  };
};

export const useCharacterSync = () => {
  const { user, syncCharacterConfig, characterMood } = useBopoi();

  const getStoredCharacterAvatar = (usernameOrId?: string, fallbackAvatar?: string) => {
    if (!usernameOrId) return fallbackAvatar || user.avatarUrl;
    const synced = getCharacterFromBackendStore(usernameOrId);
    return synced?.avatarUrl || fallbackAvatar;
  };

  return {
    syncCharacterConfig,
    getStoredCharacterAvatar,
    currentAvatarUrl: user.avatarUrl,
    currentMood: characterMood,
  };
};
