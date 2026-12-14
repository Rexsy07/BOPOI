import React, { Component, ErrorInfo, ReactNode } from 'react';
import { AlertTriangle, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { clearBopoiCacheStorage, safeWriteString } from '../../utils/safeStorage.ts';
import { logClientWarn } from '../../lib/clientNetwork.ts';

interface Props {
  children: ReactNode;
  compact?: boolean;
  inline?: boolean;
  widgetName?: string;
  onRecoverHome?: () => void;
  onReset?: () => void;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

const isChunkError = (error: Error | null): boolean => {
  if (!error) return false;
  const msg = String(error.message || error.name || '').toLowerCase();
  return (
    msg.includes('dynamically imported module') ||
    msg.includes('loading chunk') ||
    msg.includes('chunkloaderror') ||
    msg.includes('failed to fetch module')
  );
};

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null,
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    logClientWarn(`error_boundary:${this.props.widgetName || 'app'}`, error, {
      componentStackHead: String(errorInfo?.componentStack || '').slice(0, 220),
    });
  }

  private handleTryAgain = () => {
    try {
      const hash = window.location.hash.replace(/^#\/?/, '').trim();
      if (
        this.props.onRecoverHome ||
        (!this.props.inline &&
          hash &&
          (hash.startsWith('post-') ||
            hash.startsWith('room-') ||
            hash === 'post-detail' ||
            hash === 'poll-detail' ||
            hash === 'room-detail' ||
            hash === 'public-profile'))
      ) {
        safeWriteString('bopoi_active_view', 'home');
        window.history.replaceState({ view: 'home' }, '', `${window.location.pathname}#home`);
      }
    } catch (err) {
      logClientWarn('error_boundary_try_again_nav', err);
    }
    this.setState({ hasError: false, error: null });
    if (this.props.onReset) {
      this.props.onReset();
    }
    if (this.props.onRecoverHome) {
      this.props.onRecoverHome();
    }
  };

  private handleReload = () => {
    this.setState({ hasError: false, error: null });
    window.location.reload();
  };

  private handleClearCacheAndReload = () => {
    clearBopoiCacheStorage();
    try {
      window.history.replaceState({ view: 'home' }, '', `${window.location.pathname}#home`);
    } catch (err) {
      logClientWarn('error_boundary_reset_history', err);
    }
    this.setState({ hasError: false, error: null });
    window.location.reload();
  };

  public render() {
    if (this.state.hasError) {
      const chunkErr = isChunkError(this.state.error);

      if (this.props.inline) {
        return (
          <div className="rounded-2xl border border-[#EAE6F0] dark:border-[#262036] bg-[#FAF9FC] dark:bg-[#171322] p-4 text-center space-y-2.5">
            <div className="w-9 h-9 rounded-xl bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 flex items-center justify-center mx-auto">
              <AlertTriangle className="w-4 h-4" />
            </div>
            <div className="space-y-0.5">
              <p className="text-xs font-black text-[#191525] dark:text-[#F4F2FA]">
                {this.props.widgetName ? `${this.props.widgetName} paused` : 'Section unavailable'}
              </p>
              <p className="text-[11px] text-[#706B7D] dark:text-[#9E97B3]">
                {chunkErr
                  ? 'A newer version was deployed. Reload once to refresh.'
                  : 'This widget ran into a hiccup without affecting the rest of your screen.'}
              </p>
            </div>
            <button
              type="button"
              onClick={chunkErr ? this.handleReload : this.handleTryAgain}
              className="min-h-[36px] px-3.5 py-1.5 bg-[#5420F5] hover:bg-[#4314E2] text-white rounded-xl text-xs font-bold transition-colors cursor-pointer inline-flex items-center gap-1.5"
            >
              {chunkErr ? (
                <RefreshCw className="w-3.5 h-3.5" />
              ) : (
                <RotateCcw className="w-3.5 h-3.5" />
              )}
              <span>{chunkErr ? 'Reload App' : 'Try Again'}</span>
            </button>
          </div>
        );
      }

      return (
        <div
          className={`${
            this.props.compact ? 'min-h-[45vh]' : 'min-h-[60vh]'
          } flex items-center justify-center p-6 text-center`}
        >
          <div className="bg-white dark:bg-[#0E0C14] rounded-3xl p-6 sm:p-8 max-w-md w-full border border-[#EAE6F0] dark:border-[#262036] shadow-xl space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 flex items-center justify-center mx-auto">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <div className="space-y-1.5">
              <h2 className="text-base font-black text-[#191525] dark:text-[#F4F2FA]">
                {chunkErr
                  ? 'New update available'
                  : this.props.widgetName
                  ? `${this.props.widgetName} ran into an issue`
                  : 'Something went wrong'}
              </h2>
              <p className="text-xs text-slate-500 dark:text-[#9E97B3]">
                {chunkErr
                  ? 'A newer version of Bopoi was just deployed. Reload once to grab the latest screen.'
                  : 'A screen ran into an unexpected hiccup. Try recovering right here or reset local view cache.'}
              </p>
              {this.state.error?.message && !chunkErr && (
                <p className="text-[11px] font-mono text-slate-400 dark:text-[#7E7696] bg-[#FAF9FC] dark:bg-[#171322] rounded-xl px-3 py-1.5 truncate">
                  {this.state.error.message.slice(0, 120)}
                </p>
              )}
            </div>
            <div className="space-y-2 pt-1">
              <button
                type="button"
                onClick={chunkErr ? this.handleReload : this.handleTryAgain}
                className="w-full py-2.5 px-4 bg-[#5420F5] hover:bg-[#4314E2] text-white rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center justify-center gap-2 shadow-xs"
              >
                {chunkErr ? (
                  <RefreshCw className="w-3.5 h-3.5" />
                ) : (
                  <RotateCcw className="w-3.5 h-3.5" />
                )}
                <span>
                  {chunkErr
                    ? 'Update & Reload'
                    : this.props.onRecoverHome
                    ? 'Back to Home Feed'
                    : 'Try Again'}
                </span>
              </button>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={this.handleReload}
                  className="py-2.5 px-3 bg-[#FAF9FC] dark:bg-[#171322] hover:bg-[#F0EBFF] dark:hover:bg-[#231A45] text-[#191525] dark:text-[#F4F2FA] border border-[#EAE6F0] dark:border-[#262036] rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center justify-center gap-1.5"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Reload App</span>
                </button>
                <button
                  type="button"
                  onClick={this.handleClearCacheAndReload}
                  className="py-2.5 px-3 bg-[#FAF9FC] dark:bg-[#171322] hover:bg-rose-50 dark:hover:bg-rose-950/30 text-slate-600 dark:text-[#9E97B3] hover:text-rose-600 dark:hover:text-rose-400 border border-[#EAE6F0] dark:border-[#262036] rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center justify-center gap-1.5"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Reset Cache</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
