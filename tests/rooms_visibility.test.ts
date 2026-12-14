import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CommunityRoom } from '../src/types/index.ts';
import {
  getStudentProfileRooms,
  isRoomActiveNow,
  roomMatchesTopic,
  scopeRoomsForDirectory,
} from '../src/utils/roomVisibility.ts';

function makeRoom(overrides: Partial<CommunityRoom> = {}): CommunityRoom {
  return {
    id: 'room-1',
    name: 'Campus Gist',
    description: 'General campus talk',
    category: 'Campus Life & Academics',
    membersCount: 4,
    onlineCount: 0,
    isJoined: false,
    iconEmoji: '💬',
    iconBg: '#5420F5',
    messages: [],
    createdAt: 'Just now',
    createdTimestamp: Date.now(),
    ...overrides,
  };
}

describe('Room visibility & membership filtering', () => {
  const nowMs = 1_750_000_000_000;

  it('keeps active rooms visible in the All Rooms directory alongside inactive rooms', () => {
    const activeRoom = makeRoom({
      id: 'active-room',
      name: 'Night Lounge',
      onlineCount: 3,
      activeMembers: [
        { userId: 'u1', alias: 'Night Owl', maskId: 'owl', lastSeenAt: nowMs - 20_000 },
      ],
    });
    const quietRoom = makeRoom({
      id: 'quiet-room',
      name: 'Study Hall',
      onlineCount: 0,
      messages: [],
    });

    const directory = scopeRoomsForDirectory([activeRoom, quietRoom], {
      primaryTab: 'all',
      activeTopicKey: 'All',
      nowMs,
    });

    expect(directory.map((r) => r.id)).toEqual(['active-room', 'quiet-room']);
    expect(isRoomActiveNow(activeRoom, nowMs)).toBe(true);
    expect(isRoomActiveNow(quietRoom, nowMs)).toBe(false);
  });

  it('filters Live and Joined tabs accurately', () => {
    const joinedQuiet = makeRoom({ id: 'joined-quiet', isJoined: true, onlineCount: 0 });
    const unjoinedLive = makeRoom({
      id: 'unjoined-live',
      isJoined: false,
      messages: [
        {
          id: 'm1',
          roomId: 'unjoined-live',
          authorName: 'Anon',
          authorUsername: 'anon',
          isAnonymous: true,
          text: 'anyone here?',
          createdAt: 'Just now',
          createdTimestamp: nowMs - 60_000,
          likes: 0,
        },
      ],
    });

    const liveRooms = scopeRoomsForDirectory([joinedQuiet, unjoinedLive], {
      primaryTab: 'live',
      activeTopicKey: 'All',
      nowMs,
    });
    expect(liveRooms.map((r) => r.id)).toEqual(['unjoined-live']);

    const joinedRooms = scopeRoomsForDirectory([joinedQuiet, unjoinedLive], {
      primaryTab: 'joined',
      activeTopicKey: 'All',
      nowMs,
    });
    expect(joinedRooms.map((r) => r.id)).toEqual(['joined-quiet']);
  });

  it('matches CreateRoomModal categories cleanly against directory topic filters', () => {
    expect(roomMatchesTopic(makeRoom({ category: 'Banter & Hot Takes' }), 'Campus Life & Academics')).toBe(true);
    expect(roomMatchesTopic(makeRoom({ category: 'Anonymous Q&A' }), 'Midnight Chat / Late Night')).toBe(true);
    expect(roomMatchesTopic(makeRoom({ category: 'Money & Hustle' }), 'Ideas & Life Hacks')).toBe(true);
    expect(roomMatchesTopic(makeRoom({ category: 'Lifestyle' }), 'Hostel & Dorm (Food)')).toBe(true);
    expect(roomMatchesTopic(makeRoom({ category: 'Fashion & Style' }), 'Launch & Trending')).toBe(true);
    expect(roomMatchesTopic(makeRoom({ category: 'Polls & Debates' }), 'Launch & Trending')).toBe(true);
  });

  it('shows created, persona-joined, and self-joined rooms on profiles without leaking anonymous messages', () => {
    const createdByUser = makeRoom({
      id: 'created-room',
      creatorUserId: 'user-123',
      creatorName: 'Ada',
      isJoined: false,
    });
    const joinedByUser = makeRoom({
      id: 'joined-room',
      creatorUserId: 'someone-else',
      isJoined: true,
    });
    const personaRoom = makeRoom({
      id: 'persona-room',
      assignedPersonas: {
        'user-123': {
          userId: 'user-123',
          alias: 'Shadow Fox',
          maskId: 'fox',
          assignedAt: nowMs,
        },
      },
    });
    const anonMessageRoom = makeRoom({
      id: 'anon-msg-room',
      messages: [
        {
          id: 'm2',
          roomId: 'anon-msg-room',
          authorName: 'Ada',
          authorUsername: 'ada',
          isAnonymous: true,
          text: 'secret',
          createdAt: 'Just now',
          createdTimestamp: nowMs,
          likes: 0,
        },
      ],
    });

    const myRooms = getStudentProfileRooms(
      [createdByUser, joinedByUser, personaRoom, anonMessageRoom],
      { profileId: 'user-123', profileUsername: 'ada', profileName: 'Ada', isMe: true }
    );
    expect(myRooms.map((r) => r.id)).toEqual(['created-room', 'joined-room', 'persona-room']);

    const otherViewingProfile = getStudentProfileRooms(
      [createdByUser, joinedByUser, anonMessageRoom],
      { profileId: 'user-123', profileUsername: 'ada', profileName: 'Ada', isMe: false }
    );
    expect(otherViewingProfile.map((r) => r.id)).toEqual(['created-room']);
  });

  it('uses idempotent room membership sync and unified query keys without effect-cache loops in BopoiContext', () => {
    const contextSrc = readFileSync(join(process.cwd(), 'src/context/BopoiContext.tsx'), 'utf8');
    expect(contextSrc).not.toContain("rpc('toggle_join_room'");
    expect(contextSrc).toContain('ensureRoomMembershipInSupabase');
    expect(contextSrc).toContain("queryKey: ['bopoi', 'rooms', user.id]");
    expect(contextSrc).not.toContain("queryClient.setQueryData(['bopoi', 'rooms', user.id], rooms)");
    expect(contextSrc).not.toContain("queryClient.setQueryData(['bopoi', 'answers'], answers)");
    expect(contextSrc).toContain('unmarkAdminDeletedRoom');
  });
});
