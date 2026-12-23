import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  try {
    let hasReloadedForUpdate = false;
    const hadControllerAtBoot = Boolean(navigator.serviceWorker.controller);

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hasReloadedForUpdate || !hadControllerAtBoot) return;
      hasReloadedForUpdate = true;
      window.location.reload();
    });

    registerSW({
      immediate: true,
      onRegisteredSW(_swUrl, registration) {
        if (!registration) return;
        const checkUpdate = () => {
          registration.update().catch(() => {
            // Ignore offline update check failures
          });
        };
        checkUpdate();
        window.setInterval(checkUpdate, 60 * 1000);
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') {
            checkUpdate();
          }
        });
      },
    });
  } catch {
    // Never block app rendering if a browser restricts Service Worker APIs
  }
}

createRoot(document.getElementById('root')!).render(<App />);
