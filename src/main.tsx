import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { logClientWarn } from './lib/clientNetwork.ts';

const RELOAD_COOLDOWN_KEY = 'bopoi_chunk_reload_at';

function triggerGuardedReloadOnce(): boolean {
  try {
    const last = Number(sessionStorage.getItem(RELOAD_COOLDOWN_KEY) || '0');
    const now = Date.now();
    if (now - last > 15000) {
      sessionStorage.setItem(RELOAD_COOLDOWN_KEY, String(now));
      window.location.reload();
      return true;
    }
  } catch (err) {
    logClientWarn('chunk_reload_session_storage', err);
  }
  return false;
}

if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (event) => {
    event.preventDefault();
    triggerGuardedReloadOnce();
  });

  window.addEventListener(
    'unhandledrejection',
    (event) => {
      const msg = String(event.reason?.message || event.reason || '');
      const stack = String(event.reason?.stack || '');
      if (
        msg.includes('WebSocket closed without opened') ||
        stack.includes('@vite/client')
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }

      const lower = msg.toLowerCase();
      if (
        lower.includes('dynamically imported module') ||
        lower.includes('loading chunk') ||
        lower.includes('chunkloaderror')
      ) {
        event.preventDefault();
        triggerGuardedReloadOnce();
      }
    },
    true
  );
}

createRoot(document.getElementById('root')!).render(<App />);

