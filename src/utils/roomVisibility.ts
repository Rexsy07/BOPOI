import type { CommunityRoom, RoomActiveMember } from '../types/index.ts';

export type RoomsPrimaryTab = 'all' | 'live' | 'joined';

export interface TopicOption {
  id: string;
  label: string;
  matchKey: string;
}

export const TOPIC_OPTIONS: TopicOption[] = [
  { id: 'campus', label: 'Campus Life', matchKey: 'Campus Life & Academics' },
  { id: 'study', label: 'Study', matchKey: 'Study & Exam Survival' },
  { id: 'hostel', label: 'Hostel & Food', matchKey: 'Hostel & Dorm (Food)' },
  { id: 'coffee', label: 'Coffee & Chill', matchKey: 'Coffee & Chill' },
  { id: 'midnight', label: 'Midnight Chat', matchKey: 'Midnight Chat / Late Night' },
  { id: 'dating', label: 'Dating', matchKey: 'Dating & Romance' },
  { id: 'tech', label: 'Tech', matchKey: 'Tech & Coding' },
  { id: 'gaming', label: 'Gaming', matchKey: 'Gaming & Entertainment' },
  { id: 'music', label: 'Music', matchKey: 'Music & Podcasts' },
  { id: 'sports', label: 'Sports', matchKey: 'Campus Sports' },
  { id: 'ideas', label: 'Ideas', matchKey: 'Ideas & Life Hacks' },
  { id: 'trending', label: 'Trending', matchKey: 'Launch & Trending' },
];

export const LIVE_PRESENCE_WINDOW_MS = 2.5 * 60 * 1000;
export const LIVE_CHAT_WINDOW_MS = 15 * 60 * 1000;

export function getFreshActiveMembers(room: CommunityRoom, nowMs: number): RoomActiveMember[] {
  const members = room.activeMembers || [];
  return members.filter((m) => nowMs - (m.lastSeenAt || 0) < LIVE_PRESENCE_WINDOW_MS);
}

export function getLiveOnlineCount(room: CommunityRoom, nowMs: number): number {
  const fresh = getFreshActiveMembers(room, nowMs);
  if (fresh.length > 0) return fresh.length;
  return Math.max(0, room.onlineCount ?? 0);
}

export function isRoomActiveNow(room: CommunityRoom, nowMs: number): boolean {
  if (getLiveOnlineCount(room, nowMs) > 0) return true;
  const msgs = room.messages || [];
  if (msgs.length === 0) return false;
  const latestTs = msgs[msgs.length - 1]?.createdTimestamp || 0;
  return latestTs > 0 && nowMs - latestTs < LIVE_CHAT_WINDOW_MS;
}

export function getRoomMomentumScore(room: CommunityRoom, nowMs: number): number {
  const liveCount = getLiveOnlineCount(room, nowMs);
  const recentMsgBonus = (room.messages || []).some(
    (m) => nowMs - (m.createdTimestamp || 0) < LIVE_CHAT_WINDOW_MS
  )
    ? 6
    : 0;
  return liveCount * 10 + recentMsgBonus + (room.messages?.length || 0);
}

export function roomMatchesTopic(room: CommunityRoom, matchKey: string): boolean {
  if (matchKey === 'All') return true;
  const rc = (room.category || '').toLowerCase().trim();
  const ac = matchKey.toLowerCase().trim();
  if (rc === ac) return true;

  return (
    (ac.includes('campus life') &&
      (rc.includes('campus') || rc.includes('academic') || rc.includes('banter') || rc.includes('q&a'))) ||
    (ac.includes('study') && rc.includes('study')) ||
    (ac.includes('hostel') &&
      (rc.includes('hostel') || rc.includes('food') || rc.includes('lifestyle'))) ||
    (ac.includes('coffee') &&
      (rc.includes('coffee') || rc.includes('chill') || rc.includes('banter') || rc.includes('lifestyle'))) ||
    (ac.includes('gaming') &&
      (rc.includes('gaming') || rc.includes('entertainment') || rc.includes('pop culture'))) ||
    (ac.includes('music') &&
      (rc.includes('music') || rc.includes('podcast') || rc.includes('pop culture'))) ||
    (ac.includes('tech') && (rc.includes('tech') || rc.includes('coding'))) ||
    (ac.includes('sports') && (rc.includes('sports') || rc.includes('football'))) ||
    (ac.includes('midnight') &&
      (rc.includes('midnight') || rc.includes('confession') || rc.includes('q&a'))) ||
    (ac.includes('ideas') &&
      (rc.includes('ideas') ||
        rc.includes('hacks') ||
        rc.includes('hustle') ||
        rc.includes('money') ||
        rc.includes('debate') ||
        rc.includes('poll'))) ||
    (ac.includes('dating') && (rc.includes('dating') || rc.includes('romance') || rc.includes('relationship'))) ||
    (ac.includes('launch') &&
      (rc.includes('launch') ||
        rc.includes('trending') ||
        rc.includes('banter') ||
        rc.includes('fashion') ||
        rc.includes('poll')))
  );
}

export function scopeRoomsForDirectory(
  rooms: CommunityRoom[],
  params: {
    primaryTab: RoomsPrimaryTab;
    activeTopicKey: string;
    nowMs: number;
  }
): CommunityRoom[] {
  return rooms.filter((room) => {
    if (params.primaryTab === 'live' && !isRoomActiveNow(room, params.nowMs)) return false;
    if (params.primaryTab === 'joined' && !room.isJoined) return false;
    return roomMatchesTopic(room, params.activeTopicKey);
  });
}

export function getStudentProfileRooms(
  rooms: CommunityRoom[],
  params: {
    profileId?: string;
    profileUsername?: string;
    profileName?: string;
    isMe: boolean;
  }
): CommunityRoom[] {
  const profileId = (params.profileId || '').trim();
  const profileUsernameLower = (params.profileUsername || '').trim().toLowerCase();
  const profileNameLower = (params.profileName || '').trim().toLowerCase();

  return rooms.filter((r) => {
    if (params.isMe && r.isJoined) return true;
    if (profileId && r.creatorUserId && r.creatorUserId === profileId) return true;
    if (profileNameLower && (r.creatorName || '').toLowerCase() === profileNameLower) return true;
    if (profileId && r.assignedPersonas && Boolean(r.assignedPersonas[profileId])) return true;
    return Boolean(
      r.messages?.some(
        (m) =>
          !m.isAnonymous &&
          ((profileUsernameLower && (m.authorUsername || '').toLowerCase() === profileUsernameLower) ||
            (profileNameLower && (m.authorName || '').toLowerCase() === profileNameLower))
      )
    );
  });
}
