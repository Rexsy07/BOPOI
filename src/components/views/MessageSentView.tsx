import React, { useState, useEffect } from 'react';
import confetti from 'canvas-confetti';
import { Send, ArrowRight, MessageCircle, Lock, Inbox } from 'lucide-react';
import { useBopoi } from '../../context/BopoiContext.tsx';
import { BopoiLogo } from '../brand/BopoiLogo.tsx';
import { CommentsThreadModal } from '../comments/CommentsThreadModal.tsx';
import { BopoiInteractiveMascot } from '../brand/BopoiInteractiveMascot.tsx';
import { ReadStatusBadge } from '../ui/ReadStatusBadge.tsx';
import { ReceiveMessagesIcon, SafetyShieldBadgeIcon } from '../brand/icons/index.ts';
import { VerifiedCreatorBadge } from '../ui/VerifiedCreatorBadge.tsx';

export const MessageSentView: React.FC = () => {
  const {
    user,
    askingRecipient,
    setActiveView,
    lastSentMessageId,
    sentMessages,
    messages,
    getUnreadConvoCount,
    markConvoAsRead,
    switchAccount,
    accounts,
    isAuthenticated,
  } = useBopoi();
  const isLoggedIn = Boolean(isAuthenticated && user.username && user.username !== 'student');
  const [showThreadModal, setShowThreadModal] = useState(false);

  const recipient = askingRecipient || user;
  const recipientDisplayName =
    'displayName' in recipient ? recipient.displayName : recipient.name;
  const recipientUsername = recipient.username;

  useEffect(() => {
    confetti({
      particleCount: 45,
      spread: 75,
      origin: { y: 0.45 },
      colors: ['#5420F5', '#FFC928', '#F52D85'],
    });
  }, []);

  const lastMessage = lastSentMessageId
    ? sentMessages.find((m) => m.id === lastSentMessageId) ||
      messages.find((m) => m.id === lastSentMessageId)
    : null;

  const unreadConvoCount = lastMessage
    ? getUnreadConvoCount(lastMessage, 'sender')
    : 0;

  return (
    <div className="w-full min-h-[calc(100vh-4rem)] bg-[#FAF9FC] dark:bg-[#0E0C14] text-[#191525] dark:text-[#F4F2FA] py-10 px-4 sm:px-6 flex items-center justify-center">
      <div className="w-full max-w-md bg-white dark:bg-[#171322] rounded-3xl p-6 sm:p-8 border border-[#EAE6F0] dark:border-[#262036] shadow-xl space-y-6 text-center">
        {/* Celebratory 3D Mascot */}
        <div className="flex justify-center mb-1">
          <BopoiInteractiveMascot
            size="lg"
            mood="happy"
            speechBubbleText="Delivered secretly!"
          />
        </div>

        <div>
          <h1 className="text-2xl sm:text-3xl font-black tracking-tight text-[#191525] dark:text-[#F4F2FA] flex items-center justify-center gap-2">
            <span>Message sent!</span>
            <ReceiveMessagesIcon size={28} />
          </h1>
          <p className="text-sm text-[#706B7D] dark:text-[#9E97B3] mt-1.5 leading-relaxed">
            <span className="font-bold text-[#191525] dark:text-[#F4F2FA] inline-flex items-center gap-1 align-middle">
              <span>{recipientDisplayName}</span>
              <VerifiedCreatorBadge
                isVerified={'isVerified' in recipient ? Boolean(recipient.isVerified) : false}
                username={recipientUsername}
                size={14}
              />
            </span>{' '}
            (@{recipientUsername}) will see your anonymous message in their inbox.
          </p>
        </div>

        {/* 1-on-1 Private Follow-up Convo Option */}
        {lastMessage && (
          <div className="bg-[#FAF9FC] dark:bg-[#0E0C14] border border-[#5420F5]/20 dark:border-[#7C5CFF]/30 rounded-2xl p-4 text-left space-y-3 shadow-2xs">
            <div className="flex items-center justify-between text-xs gap-2">
              <span className="font-extrabold text-[#5420F5] dark:text-[#B9A7FF] flex items-center gap-1.5 truncate">
                <SafetyShieldBadgeIcon size={16} />
                <span>Private 1-on-1 Convo</span>
              </span>
              <ReadStatusBadge
                isRead={lastMessage.isRead}
                readAt={lastMessage.readAt}
                recipientName={recipientDisplayName}
                size="sm"
              />
            </div>

            {/* Sent message quote */}
            <div className="bg-white dark:bg-[#171322] border border-[#EAE6F0] dark:border-[#262036] rounded-xl p-3 shadow-2xs">
              <p className="text-xs font-semibold text-[#191525] dark:text-[#F4F2FA] whitespace-pre-wrap break-words [overflow-wrap:anywhere] italic">
                "{lastMessage.text}"
              </p>
            </div>

            <p className="text-xs text-[#706B7D] dark:text-[#9E97B3] leading-snug font-medium">
              Want to add a follow-up or check if {recipientDisplayName} replied? Only you and {recipientDisplayName} can see this conversation.
            </p>

            <button
              type="button"
              onClick={() => {
                markConvoAsRead(lastMessage.id, 'sender');
                setShowThreadModal(true);
              }}
              className="w-full min-h-[44px] py-2.5 px-3 bg-[#5420F5] hover:bg-[#4314E2] text-white text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1.5 shadow-xs cursor-pointer"
            >
              <ReceiveMessagesIcon size={16} />
              <span>
                Open Private Convo with {recipientDisplayName}
                {unreadConvoCount > 0 ? ` (${unreadConvoCount})` : ''}
              </span>
            </button>
          </div>
        )}

        {/* Action Buttons */}
        <div className="space-y-2.5">
          <button
            type="button"
            onClick={() => setActiveView('public-ask')}
            className="w-full min-h-[44px] py-3 px-4 bg-white dark:bg-[#0E0C14] hover:bg-[#FAF9FC] dark:hover:bg-[#231A45] border border-[#EAE6F0] dark:border-[#262036] text-[#191525] dark:text-[#F4F2FA] font-extrabold text-xs sm:text-sm rounded-xl transition-all cursor-pointer shadow-2xs flex items-center justify-center gap-2"
          >
            <Send className="w-4 h-4 text-[#5420F5] dark:text-[#B9A7FF]" />
            <span>Send another message to {recipientDisplayName}</span>
          </button>
        </div>

        {/* Context-Aware Bottom Card */}
        <div className="bg-[#FAF9FC] dark:bg-[#0E0C14] border border-[#EAE6F0] dark:border-[#262036] rounded-2xl p-4 sm:p-5 flex flex-col items-center text-center">
          {isLoggedIn ? (
            <>
              <h3 className="text-sm font-black text-[#191525] dark:text-[#F4F2FA]">
                Continue exploring
              </h3>
              <p className="text-xs text-[#706B7D] dark:text-[#9E97B3] mt-1">
                Jump back to the live feed or check your own anonymous inbox.
              </p>
              <button
                type="button"
                onClick={() => setActiveView('home')}
                className="mt-3.5 min-h-[44px] px-6 py-2.5 bg-white dark:bg-[#171322] border border-[#5420F5] text-[#5420F5] dark:text-[#B9A7FF] hover:bg-[#F0EBFF] dark:hover:bg-[#231A45] font-bold text-xs rounded-xl transition-colors cursor-pointer flex items-center gap-1.5 shadow-2xs"
              >
                <span>Back to Feed</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </>
          ) : (
            <>
              <h3 className="text-sm font-black text-[#191525] dark:text-[#F4F2FA]">
                Want your own anonymous link?
              </h3>
              <p className="text-xs text-[#706B7D] dark:text-[#9E97B3] mt-1">
                Let your friends and followers ask you anything. Free in 30 seconds.
              </p>
              <button
                type="button"
                onClick={() => setActiveView('register')}
                className="mt-3.5 min-h-[44px] px-6 py-2.5 bg-white dark:bg-[#171322] border border-[#5420F5] text-[#5420F5] dark:text-[#B9A7FF] hover:bg-[#F0EBFF] dark:hover:bg-[#231A45] font-bold text-xs rounded-xl transition-colors cursor-pointer flex items-center gap-1.5 shadow-2xs"
              >
                <span>Create my link</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </>
          )}
        </div>

        {/* Bottom Logo stamp */}
        <div className="pt-1 flex justify-center opacity-70">
          <BopoiLogo variant="icon" size="sm" />
        </div>
      </div>

      {/* 1-on-1 Private Comments Thread Modal */}
      {showThreadModal && lastMessage && (
        <CommentsThreadModal
          message={lastMessage}
          onClose={() => setShowThreadModal(false)}
          initialRole="sender"
        />
      )}
    </div>
  );
};
