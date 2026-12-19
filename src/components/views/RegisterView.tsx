import React, { useState, useEffect, useRef } from 'react';
import {
  ArrowLeft,
  Check,
  X,
  Loader2,
  Eye,
  EyeOff,
  Dices,
  SlidersHorizontal,
  LogIn,
  UserPlus,
  School,
  ChevronRight,
  Search,
  MapPin,
  MailCheck,
  Mail,
  ShieldCheck,
} from 'lucide-react';
import { useBopoi } from '../../context/BopoiContext.tsx';
import { UserProfile } from '../../types/index.ts';
import { supabase } from '../../lib/supabase.ts';
import { BopoiLogo } from '../brand/BopoiLogo.tsx';
import {
  CampusCharacterAvatar,
  CharacterBuilderPanel,
  parseCharacterConfig,
  serializeCharacterConfig,
  randomizeCharacterConfig,
  CHARACTER_PRESETS,
} from '../brand/character/index.ts';
import { BopoiSearchIcon, SearchEmptyIcon } from '../brand/icons/index.ts';
import { logClientWarn } from '../../lib/clientNetwork.ts';

export const CAMPUS_OPTIONS = [
  {
    name: 'Chrisland University',
    location: 'Abeokuta, Ogun State',
    description: 'Verified Student Community',
  },
];

interface RegisterViewProps {
  initialMode?: 'signup' | 'login';
}

export const RegisterView: React.FC<RegisterViewProps> = ({ initialMode = 'login' }) => {
  const {
    setActiveView,
    defaultLoginView,
    registerAccount,
    loginAccount,
    accounts,
    showToast,
    user,
    openLegalDoc,
  } = useBopoi();

  const [authMode, setAuthMode] = useState<'signup' | 'login'>(initialMode);

  // Sign-up state (campus starts empty until user taps and picks from the university page)
  const [displayName, setDisplayName] = useState('');
  const [username, setUsername] = useState('');
  const [usernameStatus, setUsernameStatus] = useState<
    'idle' | 'too-short' | 'checking' | 'available' | 'taken' | 'unknown'
  >('idle');
  const [campus, setCampus] = useState('');
  const [showCampusPickerPage, setShowCampusPickerPage] = useState(false);
  const [campusSearchQuery, setCampusSearchQuery] = useState('');
  const [email, setEmail] = useState('');
  const [showOptionalEmail, setShowOptionalEmail] = useState(false);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [agreeTerms, setAgreeTerms] = useState(true);
  const [loading, setLoading] = useState(false);
  const [showBuilder, setShowBuilder] = useState(false);
  const [selectedTags, setSelectedTags] = useState<string[]>([
    'Campus Life',
    'Relationships',
    'Tech & Coding',
  ]);
  const [characterUri, setCharacterUri] = useState<string>(() =>
    serializeCharacterConfig(parseCharacterConfig(user.avatarUrl, 'new_student'))
  );

  const toggleInterestTag = (tag: string) => {
    setSelectedTags((prev) =>
      prev.includes(tag)
        ? prev.length > 1
          ? prev.filter((t) => t !== tag)
          : prev
        : [...prev, tag]
    );
  };

  // Real-time username availability check (local accounts + Supabase profiles)
  useEffect(() => {
    const clean = username.trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (!clean) {
      setUsernameStatus('idle');
      return;
    }
    if (clean.length < 3) {
      setUsernameStatus('too-short');
      return;
    }
    const reserved = ['student', 'anonymous', 'admin', 'bopoi', 'support'];
    if (reserved.includes(clean)) {
      setUsernameStatus('taken');
      return;
    }

    const existsLocally = accounts.some((a) => (a.username || '').toLowerCase() === clean);
    if (existsLocally) {
      setUsernameStatus('taken');
      return;
    }

    setUsernameStatus('checking');
    let cancelled = false;
    let activeController: AbortController | null = null;

    const timer = setTimeout(async () => {
      const controller = new AbortController();
      activeController = controller;
      let timedOut = false;
      const fetchTimeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 4000);
      try {
        const res = await fetch(
          `/api/auth/check-username?username=${encodeURIComponent(clean)}`,
          { method: 'GET', cache: 'no-store', signal: controller.signal }
        );
        clearTimeout(fetchTimeout);
        if (cancelled) return;
        if (res.ok) {
          const json = (await res.json()) as {
            ok?: boolean;
            status?: 'available' | 'taken' | 'too-short' | 'invalid' | 'unknown';
          };
          if (json?.status === 'taken') {
            setUsernameStatus('taken');
            return;
          }
          if (json?.status === 'available') {
            setUsernameStatus('available');
            return;
          }
          setUsernameStatus('unknown');
          return;
        }
        if (res.status === 503 || res.status === 429) {
          setUsernameStatus('unknown');
          return;
        }
      } catch (err) {
        clearTimeout(fetchTimeout);
        if (cancelled) return;
        if (timedOut) {
          logClientWarn('register_username_check_timeout', err);
          setUsernameStatus('unknown');
          return;
        }
        logClientWarn('register_username_check_api', err);
      }

      if (supabase) {
        let abortTimer: ReturnType<typeof setTimeout> | null = null;
        try {
          const checkPromise = supabase
            .from('profiles')
            .select('id')
            .ilike('username', clean)
            .limit(1);
          const timeoutPromise = new Promise<never>((_, reject) => {
            abortTimer = setTimeout(() => reject(new Error('Username check timed out')), 5000);
          });
          const { data, error } = await Promise.race([checkPromise, timeoutPromise]);
          if (abortTimer) clearTimeout(abortTimer);
          if (cancelled) return;
          if (error) {
            logClientWarn('register_username_check', error);
            setUsernameStatus('unknown');
            return;
          }
          if (Array.isArray(data) && data.length > 0) {
            setUsernameStatus('taken');
            return;
          }
        } catch (err) {
          if (abortTimer) clearTimeout(abortTimer);
          logClientWarn('register_username_check', err);
          if (!cancelled) {
            setUsernameStatus('unknown');
          }
          return;
        }
      }
      if (!cancelled) {
        setUsernameStatus('available');
      }
    }, 280);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (activeController) {
        activeController.abort();
      }
    };
  }, [username, accounts]);

  // Login & Sign-up animation stage state
  const [loginIdentifier, setLoginIdentifier] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPassword, setShowLoginPassword] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginNotice, setLoginNotice] = useState<string | null>(null);
  const [loginStage, setLoginStage] = useState<'idle' | 'verifying' | 'confirmed'>('idle');
  const [confirmedLoginUser, setConfirmedLoginUser] = useState<UserProfile | null>(null);
  const [signupStage, setSignupStage] = useState<'idle' | 'verifying' | 'confirmed'>('idle');

  const [confirmedSignupUser, setConfirmedSignupUser] = useState<UserProfile | null>(null);
  const [signupError, setSignupError] = useState<string | null>(null);

  const isMountedRef = useRef(true);
  const signupLockRef = useRef(false);
  const loginLockRef = useRef(false);
  const commitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingCommitRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (commitTimerRef.current) {
        clearTimeout(commitTimerRef.current);
        commitTimerRef.current = null;
      }
      if (pendingCommitRef.current) {
        const flushCommit = pendingCommitRef.current;
        pendingCommitRef.current = null;
        flushCommit();
      }
    };
  }, []);

  const handleRandomizeCharacter = () => {
    const next = serializeCharacterConfig(randomizeCharacterConfig());
    setCharacterUri(next);
  };

  const handleSignUpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (signupLockRef.current || loading || signupStage !== 'idle') return;
    setSignupError(null);
    setLoginNotice(null);
    const cleanName = displayName.trim();
    const cleanUser = username.trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (!cleanName || !cleanUser) {
      const msg = 'Please provide your display name and username.';
      setSignupError(msg);
      showToast(msg, 'error');
      return;
    }
    if (cleanUser.length < 3) {
      const msg = 'Username must be at least 3 characters.';
      setSignupError(msg);
      showToast(msg, 'error');
      return;
    }
    if (usernameStatus === 'taken') {
      const msg = `@${cleanUser} is already taken. Please pick another username.`;
      setSignupError(msg);
      showToast(msg, 'error');
      return;
    }
    if (!campus.trim()) {
      const msg = 'Please tap to select your university.';
      setSignupError(msg);
      showToast(msg, 'error');
      setShowCampusPickerPage(true);
      return;
    }
    if (!password || password.length < 8) {
      const msg = 'Password must be at least 8 characters long.';
      setSignupError(msg);
      showToast(msg, 'error');
      return;
    }
    if (!agreeTerms) {
      const msg = 'Please accept the Terms & Privacy Guidelines.';
      setSignupError(msg);
      showToast(msg, 'error');
      return;
    }

    const optionalEmail = showOptionalEmail ? email.trim() : '';
    if (optionalEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(optionalEmail)) {
      const msg = 'Please enter a valid email address or remove optional email.';
      setSignupError(msg);
      showToast(msg, 'error');
      return;
    }

    signupLockRef.current = true;
    setLoading(true);
    setSignupStage('verifying');

    try {
      const [res] = await Promise.all([
        registerAccount(
          {
            displayName: cleanName,
            username: cleanUser,
            email: optionalEmail,
            password,
            campus: campus.trim(),
            avatarUrl: characterUri,
            selectedTags,
          },
          { deferCommit: true }
        ),
        new Promise((resolve) => setTimeout(resolve, 420)),
      ]);

      if (!isMountedRef.current) {
        signupLockRef.current = false;
        if (res.success && res.commit) {
          res.commit();
        }
        return;
      }

      if (res.requiresEmailConfirmation && optionalEmail) {
        signupLockRef.current = false;
        setLoading(false);
        setSignupStage('idle');
        setLoginIdentifier(optionalEmail);
        setLoginPassword('');
        setLoginError(null);
        setLoginNotice(
          res.error ||
            `We sent a confirmation link to ${optionalEmail}. Verify your email first, then log in below.`
        );
        setAuthMode('login');
        showToast('Check your email to confirm your account before logging in.', 'info');
        return;
      }

      if (res.accountCreated) {
        signupLockRef.current = false;
        setLoading(false);
        setSignupStage('idle');
        setLoginIdentifier(cleanUser);
        setLoginPassword('');
        setLoginError(null);
        const notice =
          res.error ||
          `Your account @${cleanUser} was created! Please log in below with your password.`;
        setLoginNotice(notice);
        setAuthMode('login');
        showToast(notice, 'info');
        return;
      }

      if (!res.success) {
        signupLockRef.current = false;
        setLoading(false);
        setSignupStage('idle');
        const errText = res.error || 'Unable to create account. Please check your details.';
        if (!optionalEmail && errText.toLowerCase().includes('optional recovery email')) {
          setShowOptionalEmail(true);
        }
        setSignupError(errText);
        showToast(errText, 'error');
        return;
      }

      if (res.user) {
        setConfirmedSignupUser(res.user);
      }
      setSignupStage('confirmed');

      const commitFn = () => {
        signupLockRef.current = false;
        if (isMountedRef.current) {
          setLoading(false);
        }
        if (res.commit) {
          res.commit();
        } else {
          setActiveView('onboarding');
        }
      };
      pendingCommitRef.current = commitFn;

      commitTimerRef.current = setTimeout(() => {
        commitTimerRef.current = null;
        if (pendingCommitRef.current) {
          const fn = pendingCommitRef.current;
          pendingCommitRef.current = null;
          fn();
        }
      }, 600);
    } catch (err) {
      signupLockRef.current = false;
      if (!isMountedRef.current) return;
      setLoading(false);
      setSignupStage('idle');
      const errText =
        err instanceof Error && err.message
          ? err.message
          : 'Unable to create account right now. Please try again.';
      setSignupError(errText);
      showToast(errText, 'error');
    }
  };

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loginLockRef.current || loginStage !== 'idle') return;
    setLoginError(null);
    setLoginNotice(null);
    if (!loginIdentifier.trim()) {
      setLoginError('Please enter your username or recovery email.');
      return;
    }
    if (!loginPassword) {
      setLoginError('Please enter your password.');
      return;
    }
    loginLockRef.current = true;
    setLoginStage('verifying');

    try {
      const [res] = await Promise.all([
        loginAccount(loginIdentifier, loginPassword, { deferCommit: true }),
        new Promise((resolve) => setTimeout(resolve, 420)),
      ]);

      if (!isMountedRef.current) {
        loginLockRef.current = false;
        if (res.success && res.commit) {
          res.commit();
        }
        return;
      }

      if (!res.success) {
        loginLockRef.current = false;
        setLoginStage('idle');
        setLoginError(res.error || 'Unable to sign in. Please check your credentials.');
        return;
      }

      if (res.user) {
        setConfirmedLoginUser(res.user);
      }
      setLoginStage('confirmed');

      const commitFn = () => {
        loginLockRef.current = false;
        if (res.commit) {
          res.commit();
        } else {
          setActiveView(defaultLoginView);
        }
      };
      pendingCommitRef.current = commitFn;

      commitTimerRef.current = setTimeout(() => {
        commitTimerRef.current = null;
        if (pendingCommitRef.current) {
          const fn = pendingCommitRef.current;
          pendingCommitRef.current = null;
          fn();
        }
      }, 620);
    } catch (err) {
      loginLockRef.current = false;
      if (!isMountedRef.current) return;
      setLoginStage('idle');
      setLoginError(
        err instanceof Error && err.message
          ? err.message
          : 'Unable to sign in right now. Please try again.'
      );
    }
  };

  const filteredCampuses = CAMPUS_OPTIONS.filter(
    (u) =>
      !campusSearchQuery.trim() ||
      (u.name || '').toLowerCase().includes(campusSearchQuery.trim().toLowerCase()) ||
      (u.location || '').toLowerCase().includes(campusSearchQuery.trim().toLowerCase())
  );

  // Dedicated University Picker Page when user taps the university field during sign up
  if (authMode === 'signup' && showCampusPickerPage) {
    return (
      <div className="w-full min-h-[calc(100vh-4rem)] bg-[#FAF9FC] dark:bg-[#09070D] py-8 px-4 sm:px-6 flex items-center justify-center">
        <div className="w-full max-w-lg bg-white dark:bg-[#0E0C14] rounded-3xl p-6 sm:p-8 border border-[#EAE6F0] dark:border-[#262036] shadow-xl space-y-6 animate-in fade-in duration-150">
          {/* Top Navigation Bar */}
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => setShowCampusPickerPage(false)}
              className="min-h-[44px] flex items-center gap-1.5 text-xs font-bold text-[#706B7D] dark:text-[#9E97B3] hover:text-[#191525] dark:hover:text-white cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to Sign Up</span>
            </button>
            <BopoiLogo variant="icon" size={32} />
          </div>

          {/* Page Header */}
          <div>
            <div className="inline-flex items-center gap-1.5 text-xs font-extrabold text-[#5420F5] dark:text-[#9B82FF] mb-1">
              <School className="w-4 h-4" />
              <span>Select University</span>
            </div>
            <h1 className="text-2xl font-black text-[#191525] dark:text-[#F4F2FA] tracking-tight">
              Choose your university
            </h1>
            <p className="text-xs sm:text-sm text-[#706B7D] dark:text-[#9E97B3] mt-1">
              Tap your university below to connect with students on your campus
            </p>
          </div>

          {/* Search Input */}
          <div className="relative">
            <span className="absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none flex items-center justify-center">
              <BopoiSearchIcon size={16} />
            </span>
            <input
              type="text"
              value={campusSearchQuery}
              onChange={(e) => setCampusSearchQuery(e.target.value)}
              placeholder="Search university..."
              className="w-full pl-10 pr-10 py-3 rounded-xl border border-[#EAE6F0] dark:border-[#262036] text-base sm:text-sm text-[#191525] dark:text-[#F4F2FA] placeholder:text-[#706B7D] dark:placeholder:text-[#9E97B3] focus:outline-none focus:border-[#5420F5] focus:ring-2 focus:ring-[#5420F5]/10 bg-[#FAF9FC] dark:bg-[#171322]"
            />
            {campusSearchQuery && (
              <button
                type="button"
                onClick={() => setCampusSearchQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 rounded-full text-[#706B7D] hover:text-[#191525] dark:hover:text-white cursor-pointer"
                aria-label="Clear university search"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          {/* University List */}
          <div className="space-y-2.5 min-h-[180px]">
            {filteredCampuses.length > 0 ? (
              filteredCampuses.map((uni) => {
                const isSelected = campus === uni.name;
                return (
                  <button
                    key={uni.name}
                    type="button"
                    onClick={() => {
                      setCampus(uni.name);
                      setShowCampusPickerPage(false);
                    }}
                    className={`w-full p-4 rounded-2xl border text-left flex items-center justify-between gap-3 transition-all cursor-pointer ${
                      isSelected
                        ? 'bg-[#F0EBFF] dark:bg-[#231A45] border-[#5420F5] ring-2 ring-[#5420F5]/15'
                        : 'bg-[#FAF9FC] dark:bg-[#171322] hover:bg-white dark:hover:bg-[#1D182B] border-[#EAE6F0] dark:border-[#262036] hover:border-[#5420F5]/50'
                    }`}
                  >
                    <div className="flex items-center gap-3.5 min-w-0">
                      <div
                        className={`w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 ${
                          isSelected
                            ? 'bg-[#5420F5] text-white'
                            : 'bg-white dark:bg-[#0E0C14] border border-[#EAE6F0] dark:border-[#262036] text-[#5420F5] dark:text-[#9B82FF]'
                        }`}
                      >
                        <School className="w-5 h-5" />
                      </div>
                      <div className="min-w-0">
                        <span className="text-sm font-black text-[#191525] dark:text-[#F4F2FA] block truncate">
                          {uni.name}
                        </span>
                        <span className="text-xs text-[#706B7D] dark:text-[#9E97B3] flex items-center gap-1 mt-0.5">
                          <MapPin className="w-3 h-3 text-[#5420F5] dark:text-[#9B82FF] shrink-0" />
                          <span className="truncate">
                            {uni.location} · {uni.description}
                          </span>
                        </span>
                      </div>
                    </div>

                    <div
                      className={`w-6 h-6 rounded-full flex items-center justify-center shrink-0 ${
                        isSelected
                          ? 'bg-[#5420F5] text-white'
                          : 'border border-[#EAE6F0] dark:border-[#262036] bg-white dark:bg-[#0E0C14] text-transparent'
                      }`}
                    >
                      <Check className="w-3.5 h-3.5 stroke-[3]" />
                    </div>
                  </button>
                );
              })
            ) : (
              <div className="text-center py-10 px-4 rounded-2xl border border-dashed border-[#EAE6F0] dark:border-[#262036] bg-[#FAF9FC] dark:bg-[#171322] flex flex-col items-center justify-center space-y-2.5">
                <div className="w-14 h-14 rounded-2xl bg-[#F0EBFF] dark:bg-[#231A45] border border-[#5420F5]/15 flex items-center justify-center mx-auto p-2 shadow-2xs">
                  <SearchEmptyIcon size={36} />
                </div>
                <div>
                  <p className="text-xs font-bold text-[#191525] dark:text-[#F4F2FA]">
                    No matching university found
                  </p>
                  <p className="text-[11px] text-[#706B7D] dark:text-[#9E97B3] mt-1">
                    Only Chrisland University is currently available.
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  const passwordStrength =
    password.length === 0
      ? 0
      : password.length < 8
      ? 1
      : /[A-Z]/.test(password) && /[0-9]/.test(password) && password.length >= 10
      ? 3
      : 2;

  return (
    <div className="w-full min-h-[calc(100vh-4rem)] bg-[#FAF9FC] dark:bg-[#09070D] py-8 px-4 sm:px-6 flex items-center justify-center">
      <div className="w-full max-w-lg bg-white dark:bg-[#0E0C14] rounded-3xl p-6 sm:p-8 border border-[#EAE6F0] dark:border-[#262036] shadow-xl space-y-6">
        {/* Top Header */}
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={() => setActiveView('home')}
            className="min-h-[44px] flex items-center gap-1.5 text-xs font-bold text-[#706B7D] dark:text-[#9E97B3] hover:text-[#191525] dark:hover:text-white cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to Feed</span>
          </button>
          <BopoiLogo variant="icon" size={32} />
        </div>

        {/* Mode Switcher Tabs: Create Account vs Log In */}
        <div className="grid grid-cols-2 gap-1.5 bg-[#FAF9FC] dark:bg-[#171322] p-1.5 rounded-2xl border border-[#EAE6F0] dark:border-[#262036]">
          <button
            type="button"
            onClick={() => {
              setAuthMode('signup');
              setLoginError(null);
              setSignupError(null);
            }}
            className={`min-h-[44px] py-2.5 px-3 rounded-xl text-xs font-extrabold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
              authMode === 'signup'
                ? 'bg-[#5420F5] text-white shadow-xs'
                : 'text-[#706B7D] dark:text-[#9E97B3] hover:text-[#191525] dark:hover:text-white'
            }`}
          >
            <UserPlus className="w-3.5 h-3.5" />
            <span>Create Account</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setAuthMode('login');
              setLoginError(null);
              setSignupError(null);
            }}
            className={`min-h-[44px] py-2.5 px-3 rounded-xl text-xs font-extrabold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
              authMode === 'login'
                ? 'bg-[#5420F5] text-white shadow-xs'
                : 'text-[#706B7D] dark:text-[#9E97B3] hover:text-[#191525] dark:hover:text-white'
            }`}
          >
            <LogIn className="w-3.5 h-3.5" />
            <span>Log In</span>
          </button>
        </div>

        {authMode === 'signup' ? (
          <>
            <div>
              <h1 className="text-2xl font-black text-[#191525] dark:text-[#F4F2FA] tracking-tight">
                Create your anonymous account
              </h1>
              <p className="text-xs sm:text-sm text-[#706B7D] dark:text-[#9E97B3] mt-1">
                No email needed — pick a username, design your 3D character, and get your link in seconds
              </p>
            </div>

            {/* Sign Up Form */}
            <form onSubmit={handleSignUpSubmit} noValidate className="space-y-4">
              {/* Redesigned Interactive 3D Campus Character & Identity Studio */}
              <div className="bg-gradient-to-b from-[#191525] via-[#221B38] to-[#191525] text-white border border-purple-500/30 rounded-3xl p-4 sm:p-5 space-y-4 shadow-lg">
                {/* Top Stage */}
                <div className="flex flex-col sm:flex-row items-center justify-between gap-3.5">
                  <div className="flex items-center gap-3.5 min-w-0 w-full sm:w-auto">
                    <CampusCharacterAvatar
                      value={characterUri}
                      seed={username || 'new_student'}
                      size={68}
                      rounded="2xl"
                      className="ring-3 ring-[#FFC928]/80 shadow-lg shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <span className="text-[11px] font-extrabold text-[#FFC928] block">
                        3D Campus Identity
                      </span>
                      <span className="text-sm font-black text-white block truncate mt-0.5">
                        {displayName.trim() || 'Your Student Character'}
                      </span>
                      <span className="text-[11px] text-white/70 block truncate">
                        Pick a starter archetype or customize every detail
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 w-full sm:w-auto justify-end shrink-0">
                    <button
                      type="button"
                      onClick={handleRandomizeCharacter}
                      className="flex-1 sm:flex-initial px-3 py-2 min-h-[38px] rounded-xl bg-white/10 hover:bg-white/20 border border-white/15 text-xs font-extrabold text-white flex items-center justify-center gap-1.5 cursor-pointer transition-all active:scale-95"
                      title="Randomize character"
                    >
                      <Dices className="w-3.5 h-3.5 text-[#FFC928]" />
                      <span>Surprise Me</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowBuilder(!showBuilder)}
                      className={`flex-1 sm:flex-initial px-3 py-2 min-h-[38px] rounded-xl text-xs font-extrabold flex items-center justify-center gap-1.5 cursor-pointer transition-all ${
                        showBuilder
                          ? 'bg-[#FFC928] text-[#191525] shadow-xs'
                          : 'bg-[#5420F5] hover:bg-[#4314E2] text-white shadow-xs'
                      }`}
                    >
                      <SlidersHorizontal className="w-3.5 h-3.5" />
                      <span>{showBuilder ? 'Hide Studio' : 'Customize Look'}</span>
                    </button>
                  </div>
                </div>

                {/* 1-Tap Starter Archetypes */}
                <div className="space-y-1.5 pt-1 border-t border-white/10">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-extrabold text-purple-200">
                      Quick campus archetypes
                    </span>
                    <span className="text-white/60">1-tap starter looks</span>
                  </div>
                  <div className="grid grid-cols-3 sm:grid-cols-6 gap-1.5">
                    {CHARACTER_PRESETS.map((preset) => {
                      const presetUri = serializeCharacterConfig(preset.config);
                      const isPresetActive = characterUri === presetUri;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => setCharacterUri(presetUri)}
                          className={`p-1.5 rounded-2xl border flex flex-col items-center gap-1 transition-all cursor-pointer ${
                            isPresetActive
                              ? 'bg-white text-[#191525] border-[#FFC928] ring-2 ring-[#FFC928]'
                              : 'bg-white/5 hover:bg-white/15 border-white/10 text-white'
                          }`}
                        >
                          <CampusCharacterAvatar
                            config={preset.config}
                            size={36}
                            rounded="xl"
                          />
                          <span className="text-[9px] font-black truncate w-full text-center">
                            {preset.label}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Expandable Full Trait Customizer */}
                {showBuilder && (
                  <div className="bg-white dark:bg-[#0E0C14] text-[#191525] dark:text-[#F4F2FA] rounded-2xl p-3.5 shadow-inner animate-in fade-in duration-150">
                    <CharacterBuilderPanel
                      initialValue={characterUri}
                      fallbackSeed={username || 'new_student'}
                      compact
                      hideTopCard
                      onChange={(uri) => setCharacterUri(uri)}
                    />
                  </div>
                )}
              </div>

              {/* Display Name */}
              <div>
                <div className="flex justify-between items-center mb-1">
                  <label className="text-xs font-bold text-[#191525] dark:text-[#F4F2FA]">
                    Display name
                  </label>
                  <span className="text-[10px] text-[#706B7D] dark:text-[#9E97B3] tabular-nums">
                    {displayName.length}/30
                  </span>
                </div>
                <input
                  type="text"
                  maxLength={30}
                  autoComplete="nickname"
                  value={displayName}
                  onChange={(e) => {
                    setDisplayName(e.target.value);
                    if (signupError) setSignupError(null);
                  }}
                  placeholder="Enter your display name"
                  className="w-full px-4 py-3 rounded-xl border border-[#EAE6F0] dark:border-[#262036] text-base sm:text-sm text-[#191525] dark:text-[#F4F2FA] placeholder:text-[#706B7D] dark:placeholder:text-[#9E97B3] focus:outline-none focus:border-[#5420F5] focus:ring-2 focus:ring-[#5420F5]/10 transition-all bg-[#FAF9FC] dark:bg-[#171322]"
                  required
                />
              </div>

              {/* Username */}
              <div>
                <div className="flex items-center justify-between mb-1 min-h-[18px]">
                  <label className="block text-xs font-bold text-[#191525] dark:text-[#F4F2FA]">
                    Username
                  </label>
                  {usernameStatus === 'available' && (
                    <span className="text-[10px] font-extrabold text-emerald-600 dark:text-emerald-400">
                      @{username} is available
                    </span>
                  )}
                  {usernameStatus === 'taken' && (
                    <span className="text-[10px] font-extrabold text-rose-600 dark:text-rose-400">
                      @{username} is already taken
                    </span>
                  )}
                  {usernameStatus === 'too-short' && (
                    <span className="text-[10px] font-bold text-amber-600 dark:text-amber-400">
                      At least 3 characters
                    </span>
                  )}
                  {usernameStatus === 'checking' && (
                    <span className="text-[10px] font-bold text-[#5420F5] dark:text-[#9B82FF]">
                      Checking availability...
                    </span>
                  )}
                  {usernameStatus === 'unknown' && (
                    <span className="text-[10px] font-bold text-amber-600 dark:text-amber-400">
                      Availability check unavailable right now
                    </span>
                  )}
                </div>
                <div className="relative">
                  <input
                    type="text"
                    autoComplete="username"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    value={username}
                    onChange={(e) => {
                      setUsername(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''));
                      if (signupError) setSignupError(null);
                    }}
                    placeholder="your_username"
                    className={`w-full pl-4 pr-10 py-3 rounded-xl border text-base sm:text-sm text-[#191525] dark:text-[#F4F2FA] placeholder:text-[#706B7D] dark:placeholder:text-[#9E97B3] focus:outline-none transition-all bg-[#FAF9FC] dark:bg-[#171322] ${
                      usernameStatus === 'available'
                        ? 'border-emerald-500 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/10'
                        : usernameStatus === 'taken'
                        ? 'border-rose-500 focus:border-rose-500 focus:ring-2 focus:ring-rose-500/10'
                        : 'border-[#EAE6F0] dark:border-[#262036] focus:border-[#5420F5] focus:ring-2 focus:ring-[#5420F5]/10'
                    }`}
                    required
                  />
                  {usernameStatus === 'checking' && (
                    <div className="absolute right-3.5 top-1/2 -translate-y-1/2 text-[#5420F5]">
                      <Loader2 className="w-4 h-4 animate-spin" />
                    </div>
                  )}
                  {usernameStatus === 'available' && (
                    <div
                      className="absolute right-3.5 top-1/2 -translate-y-1/2 w-4 h-4 rounded-full bg-emerald-500 text-white flex items-center justify-center animate-in zoom-in duration-150"
                      title="Username is available"
                    >
                      <Check className="w-2.5 h-2.5 stroke-[3]" />
                    </div>
                  )}
                  {usernameStatus === 'taken' && (
                    <div
                      className="absolute right-3.5 top-1/2 -translate-y-1/2 w-4 h-4 rounded-full bg-rose-500 text-white flex items-center justify-center animate-in zoom-in duration-150"
                      title="Username is already taken"
                    >
                      <X className="w-2.5 h-2.5 stroke-[3]" />
                    </div>
                  )}
                </div>
                <span className="text-[11px] text-[#706B7D] dark:text-[#9E97B3] mt-1 block">
                  Your link will be: bopoi.com/@{username || 'username'}/ask
                </span>
              </div>

              {/* Campus / University Selection */}
              <div>
                <label className="text-xs font-bold text-[#191525] dark:text-[#F4F2FA] mb-1 flex items-center gap-1.5">
                  <School className="w-3.5 h-3.5 text-[#5420F5] dark:text-[#9B82FF]" />
                  <span>Your University</span>
                </label>
                <button
                  type="button"
                  onClick={() => setShowCampusPickerPage(true)}
                  className={`w-full min-h-[48px] px-4 py-3 rounded-xl border text-left flex items-center justify-between gap-2 transition-all cursor-pointer ${
                    campus
                      ? 'border-[#5420F5]/40 bg-[#FAF9FC] dark:bg-[#171322] text-[#191525] dark:text-[#F4F2FA]'
                      : 'border-[#EAE6F0] dark:border-[#262036] bg-[#FAF9FC] dark:bg-[#171322] text-[#706B7D] dark:text-[#9E97B3] hover:border-[#5420F5]/40'
                  }`}
                >
                  <span
                    className={`text-base sm:text-sm truncate ${
                      campus ? 'font-bold text-[#191525] dark:text-[#F4F2FA]' : 'text-[#706B7D] dark:text-[#9E97B3]'
                    }`}
                  >
                    {campus || 'Tap to choose your university'}
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {campus && (
                      <span className="text-[11px] font-bold text-[#5420F5] dark:text-[#9B82FF]">
                        Change
                      </span>
                    )}
                    <ChevronRight className="w-4 h-4 text-[#706B7D] dark:text-[#9E97B3]" />
                  </div>
                </button>
              </div>

              {/* Campus Interests */}
              <div>
                <label className="text-xs font-bold text-[#191525] dark:text-[#F4F2FA] mb-1.5 flex items-center justify-between">
                  <span>Pick your campus vibes (personalizes your feed &amp; rooms)</span>
                  <span className="text-[11px] font-bold text-[#5420F5] dark:text-[#9B82FF] tabular-nums">
                    {selectedTags.length} selected
                  </span>
                </label>
                <div className="flex flex-wrap gap-1.5">
                  {[
                    'Campus Life',
                    'Relationships',
                    'Tech & Coding',
                    'Music & Podcasts',
                    'Money',
                    'Fashion',
                    'Study & Exams',
                    'Hostel Gist',
                  ].map((tag) => {
                    const active = selectedTags.includes(tag);
                    return (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => toggleInterestTag(tag)}
                        className={`min-h-[36px] px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                          active
                            ? 'bg-[#5420F5] text-white shadow-2xs'
                            : 'bg-[#FAF9FC] dark:bg-[#171322] border border-[#EAE6F0] dark:border-[#262036] text-[#706B7D] dark:text-[#9E97B3] hover:text-[#191525] dark:hover:text-white'
                        }`}
                      >
                        {tag}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Privacy-First Optional Email Toggle */}
              {!showOptionalEmail ? (
                <div className="rounded-xl border border-emerald-200/80 dark:border-emerald-900/50 bg-emerald-50/70 dark:bg-emerald-950/25 px-3.5 py-2.5 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    <span className="text-xs font-bold text-emerald-900 dark:text-emerald-200 truncate">
                      No email required to stay anonymous
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowOptionalEmail(true)}
                    className="text-[11px] font-extrabold text-[#5420F5] dark:text-[#9B82FF] hover:underline shrink-0 cursor-pointer"
                  >
                    + Add recovery email
                  </button>
                </div>
              ) : (
                <div className="rounded-2xl border border-[#EAE6F0] dark:border-[#262036] bg-[#FAF9FC] dark:bg-[#171322] p-3.5 space-y-2 animate-in fade-in duration-150">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-bold text-[#191525] dark:text-[#F4F2FA] flex items-center gap-1.5">
                      <Mail className="w-3.5 h-3.5 text-[#5420F5] dark:text-[#9B82FF]" />
                      <span>Recovery Email</span>
                      <span className="text-[10px] font-semibold text-[#706B7D] dark:text-[#9E97B3]">
                        (Optional)
                      </span>
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        setShowOptionalEmail(false);
                        setEmail('');
                      }}
                      className="text-[11px] font-bold text-[#706B7D] dark:text-[#9E97B3] hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer"
                    >
                      Skip email
                    </button>
                  </div>
                  <input
                    type="email"
                    autoComplete="email"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      if (signupError) setSignupError(null);
                    }}
                    placeholder="Optional — leave blank to sign up with username only"
                    className="w-full px-3.5 py-2.5 rounded-xl border border-[#EAE6F0] dark:border-[#262036] text-base sm:text-sm text-[#191525] dark:text-[#F4F2FA] placeholder:text-[#706B7D] dark:placeholder:text-[#9E97B3] focus:outline-none focus:border-[#5420F5] focus:ring-2 focus:ring-[#5420F5]/10 transition-all bg-white dark:bg-[#0E0C14]"
                  />
                  <p className="text-[11px] text-[#706B7D] dark:text-[#9E97B3]">
                    Never shown publicly. Only needed if you want email recovery.
                  </p>
                </div>
              )}

              {/* Password + Micro Strength Bar */}
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-bold text-[#191525] dark:text-[#F4F2FA]">
                    Password
                  </label>
                  {password.length > 0 && (
                    <span
                      className={`text-[10px] font-extrabold ${
                        passwordStrength === 3
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : passwordStrength === 2
                          ? 'text-[#5420F5] dark:text-[#9B82FF]'
                          : 'text-amber-600 dark:text-amber-400'
                      }`}
                    >
                      {passwordStrength === 3 ? 'Strong' : passwordStrength === 2 ? 'Good' : 'Min 8 chars'}
                    </span>
                  )}
                </div>
                <div className="relative">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (signupError) setSignupError(null);
                    }}
                    placeholder="At least 8 characters"
                    minLength={8}
                    className="w-full pl-4 pr-11 py-3 rounded-xl border border-[#EAE6F0] dark:border-[#262036] text-base sm:text-sm text-[#191525] dark:text-[#F4F2FA] placeholder:text-[#706B7D] dark:placeholder:text-[#9E97B3] focus:outline-none focus:border-[#5420F5] focus:ring-2 focus:ring-[#5420F5]/10 transition-all bg-[#FAF9FC] dark:bg-[#171322]"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-[#706B7D] dark:text-[#9E97B3] hover:text-[#191525] dark:hover:text-white cursor-pointer"
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                {password.length > 0 && (
                  <div className="grid grid-cols-3 gap-1 mt-1.5">
                    {[1, 2, 3].map((lvl) => (
                      <div
                        key={lvl}
                        className={`h-1 rounded-full transition-colors ${
                          passwordStrength >= lvl
                            ? passwordStrength === 3
                              ? 'bg-emerald-500'
                              : passwordStrength === 2
                              ? 'bg-[#5420F5]'
                              : 'bg-amber-500'
                            : 'bg-[#EAE6F0] dark:bg-[#262036]'
                        }`}
                      />
                    ))}
                  </div>
                )}
              </div>

              {/* Terms Agreement */}
              <div className="flex items-start gap-2.5 pt-1">
                <input
                  type="checkbox"
                  id="terms"
                  checked={agreeTerms}
                  onChange={(e) => setAgreeTerms(e.target.checked)}
                  className="mt-1 rounded border-[#EAE6F0] dark:border-[#262036] accent-[#5420F5] cursor-pointer"
                />
                <label htmlFor="terms" className="text-xs text-[#706B7D] dark:text-[#9E97B3] leading-relaxed">
                  I agree to the{' '}
                  <button
                    type="button"
                    onClick={() => openLegalDoc('terms')}
                    className="text-[#5420F5] font-extrabold underline hover:text-[#4314E2] cursor-pointer"
                  >
                    Terms of Service
                  </button>
                  ,{' '}
                  <button
                    type="button"
                    onClick={() => openLegalDoc('privacy')}
                    className="text-[#5420F5] font-extrabold underline hover:text-[#4314E2] cursor-pointer"
                  >
                    Privacy Policy
                  </button>{' '}
                  and{' '}
                  <button
                    type="button"
                    onClick={() => openLegalDoc('guidelines')}
                    className="text-[#5420F5] font-extrabold underline hover:text-[#4314E2] cursor-pointer"
                  >
                    Community Guidelines
                  </button>
                </label>
              </div>

              {signupError && (
                <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/60 text-rose-700 dark:text-rose-300 text-xs font-bold flex items-center gap-2 animate-in fade-in slide-in-from-top-1 duration-200">
                  <span className="w-4 h-4 rounded-full bg-rose-500 text-white flex items-center justify-center shrink-0">
                    <X className="w-2.5 h-2.5 stroke-[3]" />
                  </span>
                  <span>{signupError}</span>
                </div>
              )}

              {signupStage === 'confirmed' && confirmedSignupUser && (
                <div className="p-3 rounded-2xl bg-emerald-50/90 border border-emerald-200 flex items-center gap-3 animate-in fade-in slide-in-from-bottom-2 duration-200">
                  <CampusCharacterAvatar
                    value={confirmedSignupUser.avatarUrl}
                    seed={confirmedSignupUser.username}
                    size={40}
                    rounded="xl"
                    className="ring-2 ring-emerald-500/40 shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-black text-emerald-950 truncate">
                      Account created for {confirmedSignupUser.displayName}
                    </p>
                    <p className="text-[11px] font-semibold text-emerald-700 truncate">
                      @{confirmedSignupUser.username} · {confirmedSignupUser.campus || 'Campus'}
                    </p>
                  </div>
                  <div className="w-6 h-6 rounded-full bg-emerald-600 text-white flex items-center justify-center shrink-0 animate-in zoom-in-75 duration-200">
                    <Check className="w-3.5 h-3.5 stroke-[3]" />
                  </div>
                </div>
              )}

              {/* Primary Submit */}
              <button
                type="submit"
                disabled={loading || signupStage !== 'idle'}
                className={`w-full py-3.5 px-4 font-extrabold text-sm rounded-xl shadow-md transition-all duration-200 flex items-center justify-center gap-2 cursor-pointer relative overflow-hidden ${
                  signupStage === 'confirmed'
                    ? 'bg-emerald-600 text-white shadow-emerald-600/25 scale-[0.99]'
                    : signupStage === 'verifying'
                    ? 'bg-[#4314E2] text-white shadow-[#5420F5]/20 scale-[0.99]'
                    : 'bg-[#5420F5] hover:bg-[#4314E2] text-white shadow-[#5420F5]/25 active:scale-[0.98]'
                } disabled:cursor-not-allowed`}
              >
                {signupStage === 'verifying' ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                    <span>Creating your campus identity...</span>
                  </>
                ) : signupStage === 'confirmed' ? (
                  <>
                    <span className="w-5 h-5 rounded-full bg-white/20 flex items-center justify-center animate-in zoom-in-75 duration-200 shrink-0">
                      <Check className="w-3.5 h-3.5 stroke-[3]" />
                    </span>
                    <span>Account ready! Launching campus guide...</span>
                  </>
                ) : (
                  <>
                    <UserPlus className="w-4 h-4 shrink-0" />
                    <span>Sign Up &amp; Get My Link</span>
                  </>
                )}
              </button>
            </form>
          </>
        ) : (
          /* LOG IN VIEW */
          <div className="space-y-5 animate-in fade-in duration-200">
            <div>
              <h1 className="text-2xl font-black text-[#191525] dark:text-[#F4F2FA] tracking-tight">
                Welcome back
              </h1>
              <p className="text-xs sm:text-sm text-[#706B7D] dark:text-[#9E97B3] mt-1">
                Log in with your username and password (or recovery email if you added one)
              </p>
            </div>

            <form onSubmit={handleLoginSubmit} noValidate className="space-y-3.5">
              <div>
                <label className="block text-xs font-bold text-[#191525] dark:text-[#F4F2FA] mb-1">
                  Username
                </label>
                <input
                  type="text"
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={loginStage !== 'idle'}
                  value={loginIdentifier}
                  onChange={(e) => {
                    setLoginIdentifier(e.target.value);
                    setLoginError(null);
                  }}
                  placeholder="Enter your username (or email)"
                  className="w-full px-4 py-3 rounded-xl border border-[#EAE6F0] dark:border-[#262036] text-base sm:text-sm text-[#191525] dark:text-[#F4F2FA] placeholder:text-[#706B7D] dark:placeholder:text-[#9E97B3] focus:outline-none focus:border-[#5420F5] focus:ring-2 focus:ring-[#5420F5]/10 transition-all bg-[#FAF9FC] dark:bg-[#171322] disabled:opacity-60"
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-[#191525] dark:text-[#F4F2FA] mb-1">
                  Password
                </label>
                <div className="relative">
                  <input
                    type={showLoginPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    disabled={loginStage !== 'idle'}
                    value={loginPassword}
                    onChange={(e) => {
                      setLoginPassword(e.target.value);
                      setLoginError(null);
                    }}
                    placeholder="••••••••••••"
                    className="w-full pl-4 pr-11 py-3 rounded-xl border border-[#EAE6F0] dark:border-[#262036] text-base sm:text-sm text-[#191525] dark:text-[#F4F2FA] placeholder:text-[#706B7D] dark:placeholder:text-[#9E97B3] focus:outline-none focus:border-[#5420F5] focus:ring-2 focus:ring-[#5420F5]/10 transition-all bg-[#FAF9FC] dark:bg-[#171322] disabled:opacity-60"
                    required
                  />
                  <button
                    type="button"
                    tabIndex={-1}
                    onClick={() => setShowLoginPassword(!showLoginPassword)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-[#706B7D] dark:text-[#9E97B3] hover:text-[#191525] dark:hover:text-white cursor-pointer"
                    title={showLoginPassword ? 'Hide password' : 'Show password'}
                  >
                    {showLoginPassword ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>

              {loginNotice && (
                <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 text-amber-800 dark:text-amber-200 text-xs font-bold flex items-start gap-2.5 animate-in fade-in slide-in-from-top-1 duration-200">
                  <span className="w-5 h-5 rounded-full bg-amber-500 text-white flex items-center justify-center shrink-0 mt-0.5">
                    <MailCheck className="w-3 h-3" />
                  </span>
                  <span>{loginNotice}</span>
                </div>
              )}

              {loginError && (
                <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/60 text-rose-700 dark:text-rose-300 text-xs font-bold flex items-center gap-2 animate-in fade-in slide-in-from-top-1 duration-200">
                  <span className="w-4 h-4 rounded-full bg-rose-500 text-white flex items-center justify-center shrink-0">
                    <X className="w-2.5 h-2.5 stroke-[3]" />
                  </span>
                  <span>{loginError}</span>
                </div>
              )}

              {loginStage === 'confirmed' && confirmedLoginUser && (
                <div className="p-3 rounded-2xl bg-emerald-50/90 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/50 flex items-center gap-3 animate-in fade-in slide-in-from-bottom-2 duration-200">
                  <CampusCharacterAvatar
                    value={confirmedLoginUser.avatarUrl}
                    seed={confirmedLoginUser.username}
                    size={40}
                    rounded="xl"
                    className="ring-2 ring-emerald-500/40 shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-black text-emerald-950 dark:text-emerald-200 truncate">
                      Signed in as {confirmedLoginUser.displayName}
                    </p>
                    <p className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 truncate">
                      @{confirmedLoginUser.username} · {confirmedLoginUser.campus || 'Campus'}
                    </p>
                  </div>
                  <div className="w-6 h-6 rounded-full bg-emerald-600 text-white flex items-center justify-center shrink-0 animate-in zoom-in-75 duration-200">
                    <Check className="w-3.5 h-3.5 stroke-[3]" />
                  </div>
                </div>
              )}

              <button
                type="submit"
                disabled={loginStage !== 'idle'}
                className={`w-full min-h-[48px] py-3.5 px-4 font-extrabold text-sm rounded-xl shadow-md transition-all duration-200 flex items-center justify-center gap-2 cursor-pointer relative overflow-hidden ${
                  loginStage === 'confirmed'
                    ? 'bg-emerald-600 text-white shadow-emerald-600/25 scale-[0.99]'
                    : loginStage === 'verifying'
                    ? 'bg-[#4314E2] text-white shadow-[#5420F5]/20 scale-[0.99]'
                    : 'bg-[#5420F5] hover:bg-[#4314E2] text-white shadow-[#5420F5]/25 active:scale-[0.98]'
                } disabled:cursor-not-allowed`}
              >
                {loginStage === 'verifying' ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                    <span>Verifying your credentials...</span>
                  </>
                ) : loginStage === 'confirmed' ? (
                  <>
                    <span className="w-5 h-5 rounded-full bg-white/20 flex items-center justify-center animate-in zoom-in-75 duration-200 shrink-0">
                      <Check className="w-3.5 h-3.5 stroke-[3]" />
                    </span>
                    <span>
                      {confirmedLoginUser
                        ? `Welcome back, @${confirmedLoginUser.username}!`
                        : 'Verified! Entering campus...'}
                    </span>
                  </>
                ) : (
                  <>
                    <LogIn className="w-4 h-4 shrink-0" />
                    <span>Log In to Account</span>
                  </>
                )}
              </button>
            </form>
          </div>
        )}
      </div>
    </div>
  );
};
