import React, { useState, useMemo, useEffect, useRef } from 'react';
import { useBopoi } from '../../context/BopoiContext.tsx';
import {
  X,
  Shield,
  Shuffle,
  Loader2,
  Check,
} from 'lucide-react';
import {
  BopoiIcon,
  LaunchTrendingIcon,
  CreateRoomIcon,
  RoomBadgeIcon,
} from '../brand/icons/index.ts';
import { RoomIconStudioPicker } from './RoomIconStudioPicker.tsx';
import { parseRoomIcon } from '../../utils/roomIconConfig.ts';
import { HashtagPicker } from '../ui/HashtagPicker.tsx';
import { computeTrendingHashtags } from '../../utils/hashtags.ts';
import { logClientWarn } from '../../lib/clientNetwork.ts';

const CATEGORY_OPTIONS = [
  'Banter & Hot Takes',
  'Confessions',
  'Dating & Relationships',
  'Lifestyle',
  'Pop Culture & Music',
  'Tech & Gaming',
  'Money & Hustle',
  'Fashion & Style',
  'Anonymous Q&A',
  'Polls & Debates',
];

const RANDOM_CREATOR_ALIASES = [
  'Anonymous Founder',
  'Night Owl',
  'Plot Twist',
  'Shadow Lurker',
  'Main Character',
  'Midnight Chatter',
  'Vibe Curator',
];

export const CreateRoomModal: React.FC = () => {
  const {
    isCreateRoomModalOpen,
    setIsCreateRoomModalOpen,
    createRoom,
    socialPosts,
    rooms,
    showToast,
  } = useBopoi();

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState<string>('Banter & Hot Takes');
  const [iconEmoji, setIconEmoji] = useState('');
  const [iconBg, setIconBg] = useState(
    'badge:v1|solid|#191525|squircle|none|#191525'
  );
  const [creatorAlias, setCreatorAlias] = useState('Anonymous Founder');
  const [starterMessage, setStarterMessage] = useState('');
  const [roomTags, setRoomTags] = useState<string[]>([]);
  const [isAnonymousOnly] = useState(true);

  const [roomStage, setRoomStage] = useState<'idle' | 'creating' | 'confirmed'>('idle');
  const submittingRef = useRef(false);
  const timersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);

  useEffect(() => {
    return () => {
      timersRef.current.forEach((t) => clearTimeout(t));
      timersRef.current = [];
    };
  }, []);

  const trendingTags = useMemo(
    () => computeTrendingHashtags(socialPosts, rooms, 8).map((t) => t.tag),
    [socialPosts, rooms]
  );

  const handleClose = () => {
    if (submittingRef.current || roomStage === 'creating') return;
    setRoomStage('idle');
    setRoomTags([]);
    setIsCreateRoomModalOpen(false);
  };

  useEffect(() => {
    if (!isCreateRoomModalOpen) return;
    try {
      const prefill = sessionStorage.getItem('bopoi_prefill_room_name');
      if (prefill) {
        setName(prefill.slice(0, 45));
        sessionStorage.removeItem('bopoi_prefill_room_name');
      }
    } catch (err) {
      logClientWarn('create_room_read_prefill', err);
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        handleClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isCreateRoomModalOpen, roomStage]);

  if (!isCreateRoomModalOpen) return null;

  const parsedIcon = parseRoomIcon(iconEmoji, iconBg, category, name);
  const hasUploadedPhoto =
    parsedIcon.mode === 'image' && Boolean(parsedIcon.value);

  const handleSelectCategory = (cat: string) => {
    setCategory(cat);
  };

  const handleRandomizeAlias = () => {
    const random =
      RANDOM_CREATOR_ALIASES[Math.floor(Math.random() * RANDOM_CREATOR_ALIASES.length)];
    setCreatorAlias(random);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || roomStage !== 'idle') return;
    if (!name.trim()) {
      showToast('Please enter a room name', 'error');
      return;
    }
    if (!description.trim()) {
      showToast('Please add a short topic description', 'error');
      return;
    }
    if (!hasUploadedPhoto) {
      showToast('Please upload a room profile photo from your gallery', 'error');
      return;
    }

    submittingRef.current = true;
    setRoomStage('creating');
    const t1 = setTimeout(() => {
      setRoomStage('confirmed');
      const t2 = setTimeout(() => {
        try {
          createRoom({
            name: name.trim(),
            description: description.trim(),
            category,
            iconEmoji,
            iconBg,
            creatorAlias: creatorAlias.trim() || 'Anonymous Founder',
            starterMessage: starterMessage.trim() || undefined,
            isAnonymousOnly,
            tags: Array.from(new Set([category, ...roomTags, 'AnonymousRoom'])),
          });
        } finally {
          submittingRef.current = false;
          setRoomStage('idle');
          setName('');
          setDescription('');
          setStarterMessage('');
          setRoomTags([]);
          setIsCreateRoomModalOpen(false);
        }
      }, 480);
      timersRef.current.push(t2);
    }, 420);
    timersRef.current.push(t1);
  };

  return (
    <div
      onClick={handleClose}
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/60 backdrop-blur-xs animate-in fade-in duration-200"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-white dark:bg-[#0E0C14] text-[#191525] dark:text-[#F4F2FA] rounded-t-3xl sm:rounded-3xl max-w-lg w-full max-h-[92dvh] overflow-hidden flex flex-col shadow-2xl border border-[#EAE6F0] dark:border-[#262036] animate-in zoom-in-95 duration-200"
      >
        <div className="w-10 h-1 bg-[#EAE6F0] dark:bg-[#262036] rounded-full mx-auto mt-2.5 sm:hidden shrink-0" />

        {/* Header */}
        <div className="flex items-center justify-between p-4 sm:p-5 border-b border-[#EAE6F0] dark:border-[#262036] bg-white dark:bg-[#0E0C14] sticky top-0 z-10 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-11 h-11 rounded-2xl bg-[#FAF9FC] dark:bg-[#171322] border border-[#EAE6F0] dark:border-[#262036] flex items-center justify-center shadow-2xs shrink-0">
              <CreateRoomIcon size={32} />
            </div>
            <div className="min-w-0">
              <h2 className="text-base sm:text-lg font-black text-[#191525] dark:text-[#F4F2FA] truncate">
                Create Anonymous Room
              </h2>
              <p className="text-xs text-[#706B7D] dark:text-[#9E97B3] truncate">
                Anyone can join and chat anonymously
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-full hover:bg-[#FAF9FC] dark:hover:bg-[#171322] text-[#706B7D] dark:text-[#9E97B3] hover:text-[#191525] dark:hover:text-[#F4F2FA] transition-colors cursor-pointer shrink-0"
            title="Close"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Form Body */}
        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-5">
          {/* Room Name */}
          <div className="space-y-1.5">
            <label className="block text-xs font-black text-[#191525] dark:text-[#F4F2FA]">
              Room Name <span className="text-[#5420F5] dark:text-[#B9A7FF]">*</span>
            </label>
            <div className="relative">
              <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#706B7D] dark:text-[#9E97B3] font-bold text-sm">
                #
              </span>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Midnight Confessions & Gist"
                maxLength={45}
                required
                className="w-full pl-8 pr-4 py-2.5 bg-[#FAF9FC] dark:bg-[#171322] border border-[#EAE6F0] dark:border-[#262036] rounded-2xl text-base sm:text-sm font-bold text-[#191525] dark:text-[#F4F2FA] placeholder:text-[#706B7D] dark:placeholder:text-[#7D7594] focus:outline-none focus:border-[#5420F5] focus:bg-white dark:focus:bg-[#0E0C14] transition-all"
              />
            </div>
          </div>

          {/* Room Description / Topic */}
          <div className="space-y-1.5">
            <label className="block text-xs font-black text-[#191525] dark:text-[#F4F2FA]">
              Topic &amp; Rules <span className="text-[#5420F5] dark:text-[#B9A7FF]">*</span>
            </label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What can people talk about in this room? (e.g. Share your honest thoughts safely and respect everyone.)"
              rows={2}
              maxLength={150}
              required
              className="w-full px-3.5 py-2.5 bg-[#FAF9FC] dark:bg-[#171322] border border-[#EAE6F0] dark:border-[#262036] rounded-2xl text-base sm:text-xs text-[#191525] dark:text-[#F4F2FA] placeholder:text-[#706B7D] dark:placeholder:text-[#7D7594] focus:outline-none focus:border-[#5420F5] focus:bg-white dark:focus:bg-[#0E0C14] transition-all resize-none"
            />
          </div>

          {/* Category Selection */}
          <div className="space-y-1.5">
            <label className="block text-xs font-black text-[#191525] dark:text-[#F4F2FA]">
              Category
            </label>
            <div className="flex flex-wrap gap-2">
              {CATEGORY_OPTIONS.map((cat) => {
                const isSelected = category.toLowerCase() === cat.toLowerCase();
                return (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => handleSelectCategory(cat)}
                    className={`min-h-[36px] px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 ${
                      isSelected
                        ? 'bg-[#5420F5] text-white shadow-sm'
                        : 'bg-[#FAF9FC] dark:bg-[#171322] border border-[#EAE6F0] dark:border-[#262036] text-[#706B7D] dark:text-[#C5BFDB] hover:bg-[#F0EBFF] dark:hover:bg-[#201A32]'
                    }`}
                  >
                    <span
                      className={`w-5 h-5 rounded-full flex items-center justify-center shrink-0 ${
                        isSelected ? 'bg-white shadow-2xs' : 'bg-[#F0EBFF] dark:bg-[#231A45]'
                      }`}
                    >
                      <BopoiIcon name={cat} size={13} />
                    </span>
                    <span>{cat}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Room Hashtags Picker */}
          <HashtagPicker
            selectedTags={roomTags}
            onChange={setRoomTags}
            category={category}
            trendingTags={trendingTags}
            maxTags={4}
            label="Room Hashtags (Optional)"
            placeholder="Add room tag (e.g. LateNight)"
          />

          {/* Room Icon Studio Picker (Compulsory Gallery Photo Upload) */}
          <RoomIconStudioPicker
            iconEmoji={iconEmoji}
            iconBg={iconBg}
            roomName={name}
            category={category}
            onChange={(nextEmoji, nextBg) => {
              setIconEmoji(nextEmoji);
              setIconBg(nextBg);
            }}
          />

          {/* Anonymous Creator Identity */}
          <div className="space-y-2 p-3.5 rounded-2xl bg-[#F0EBFF]/50 dark:bg-[#231A45]/70 border border-[#5420F5]/20 dark:border-[#7C5CFF]/30">
            <div className="flex items-center justify-between">
              <label className="text-xs font-black text-[#5420F5] dark:text-[#A78BFA] flex items-center gap-1.5">
                <Shield className="w-3.5 h-3.5" />
                <span>Your Anonymous Alias in Room</span>
              </label>
              <button
                type="button"
                onClick={handleRandomizeAlias}
                className="text-[10px] font-bold text-[#5420F5] dark:text-[#A78BFA] hover:underline flex items-center gap-1 cursor-pointer"
                title="Roll random alias"
              >
                <Shuffle className="w-3 h-3" />
                <span>Randomize</span>
              </button>
            </div>
            <input
              type="text"
              value={creatorAlias}
              onChange={(e) => setCreatorAlias(e.target.value)}
              placeholder="e.g. Night Owl"
              className="w-full px-3 py-2 bg-white dark:bg-[#0E0C14] border border-[#EAE6F0] dark:border-[#262036] rounded-xl text-base sm:text-xs font-bold text-[#191525] dark:text-[#F4F2FA] focus:outline-none focus:border-[#5420F5]"
            />
            <p className="text-[10px] text-[#706B7D] dark:text-[#9E97B3]">
              Your real account name will NOT be revealed. Members will only see this mask.
            </p>
          </div>

          {/* First Starter Message (Optional) */}
          <div className="space-y-1.5">
            <label className="block text-xs font-black text-[#191525] dark:text-[#F4F2FA]">
              Conversation Starter Prompt (Optional)
            </label>
            <input
              type="text"
              value={starterMessage}
              onChange={(e) => setStarterMessage(e.target.value)}
              placeholder="e.g. Welcome everyone! Drop your hottest takes"
              maxLength={120}
              className="w-full px-3.5 py-2.5 bg-[#FAF9FC] dark:bg-[#171322] border border-[#EAE6F0] dark:border-[#262036] rounded-2xl text-base sm:text-xs text-[#191525] dark:text-[#F4F2FA] placeholder:text-[#706B7D] dark:placeholder:text-[#7D7594] focus:outline-none focus:border-[#5420F5]"
            />
          </div>

          {/* Live Preview Card */}
          <div className="space-y-1.5">
            <span className="text-[10px] font-black text-[#706B7D] dark:text-[#9E97B3]">
              Live Room Directory Preview
            </span>
            <div className="p-3.5 rounded-2xl border border-[#EAE6F0] dark:border-[#262036] bg-white dark:bg-[#171322] flex items-center justify-between gap-3 shadow-xs">
              <div className="flex items-center gap-3 min-w-0">
                <RoomBadgeIcon
                  iconEmoji={iconEmoji}
                  iconBg={iconBg}
                  category={category}
                  roomName={name}
                  size="md"
                />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <h4 className="text-xs font-black text-[#191525] dark:text-[#F4F2FA] truncate">
                      #{name.trim() || 'Untitled Room'}
                    </h4>
                    <span className="text-[9px] font-bold text-[#5420F5] dark:text-[#B9A7FF]">
                      · New
                    </span>
                  </div>
                  <p className="text-[11px] text-[#706B7D] dark:text-[#9E97B3] truncate">
                    {description.trim() || 'No description yet.'}
                  </p>
                  <div className="flex items-center gap-2 mt-1 text-[11px] text-[#706B7D] dark:text-[#9E97B3] font-bold">
                    <span className="text-emerald-700 dark:text-emerald-400 tabular-nums">
                      1 online
                    </span>
                    <span>·</span>
                    <span>Host: {creatorAlias || 'Anonymous'}</span>
                  </div>
                </div>
              </div>
              <div className="px-3 py-1.5 rounded-xl bg-[#5420F5] text-white text-[10px] font-bold shrink-0">
                Enter Room →
              </div>
            </div>
          </div>
        </form>

        {/* Footer Actions */}
        <div className="p-4 sm:p-5 border-t border-[#EAE6F0] dark:border-[#262036] bg-[#FAF9FC] dark:bg-[#171322] flex items-center justify-end gap-2.5 shrink-0">
          <button
            type="button"
            disabled={roomStage !== 'idle'}
            onClick={handleClose}
            className="px-4 min-h-[44px] rounded-xl border border-[#EAE6F0] dark:border-[#262036] bg-white dark:bg-[#0E0C14] hover:bg-slate-100 dark:hover:bg-[#231A45] text-xs font-bold text-[#191525] dark:text-[#F4F2FA] transition-colors cursor-pointer disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={roomStage !== 'idle'}
            onClick={handleSubmit}
            className={`px-5 min-h-[44px] rounded-xl text-white text-xs font-black transition-all duration-200 cursor-pointer flex items-center gap-1.5 disabled:cursor-not-allowed ${
              roomStage === 'confirmed'
                ? 'bg-emerald-600 shadow-emerald-600/25 scale-[0.99]'
                : roomStage === 'creating'
                ? 'bg-[#4314E2] shadow-[#5420F5]/20 scale-[0.99]'
                : 'bg-[#5420F5] hover:bg-[#4314E2] shadow-[#5420F5]/25 active:scale-95'
            }`}
          >
            {roomStage === 'creating' ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                <span>Launching room...</span>
              </>
            ) : roomStage === 'confirmed' ? (
              <>
                <span className="w-4 h-4 rounded-full bg-white/20 flex items-center justify-center animate-in zoom-in-75 duration-200 shrink-0">
                  <Check className="w-3 h-3 stroke-[3]" />
                </span>
                <span>Room Live! Entering...</span>
              </>
            ) : (
              <>
                <LaunchTrendingIcon size={16} />
                <span>Create Anonymous Room</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
