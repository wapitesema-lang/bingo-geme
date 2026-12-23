/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, User } from 'firebase/auth';
import { Ban, Cloud, Eye, EyeOff, Lock, LogIn, LogOut, Menu, RefreshCw } from 'lucide-react';
import { AccountManagerApp } from './components/AccountManagerApp';
import { AddCardView } from './components/AddCardView';
import { CardListView } from './components/CardListView';
import { CardsPlayerApp } from './components/CardsPlayerApp';
import { DashboardView } from './components/DashboardView';
import { OfflineIndicator } from './components/OfflineIndicator';
import { PlayBingoView } from './components/PlayBingoView';
import { PWAInstallButton } from './components/PWAInstallButton';
import { SettingView } from './components/SettingView';
import { Sidebar } from './components/Sidebar';
import { AppSettings, CartelaCard, DailyLedgerMap, GameHistoryEntry, MenuOptionId } from './types/bingo';
import { SafeManagedUser } from './types/manager';
import {
  hydrateCartelasFromAllSources,
  OperatorRequestAuth,
  persistNewCartela,
  readLocalCartelas,
  removePersistedCartela,
  subscribeCartelasBroadcast,
} from './utils/cartelaStorage';
import {
  chargeRoundInCloud,
  CloudOperatorAccount,
  fetchOperatorLedgerFromCloud,
  saveHistoryEntryToCloud,
  subscribeAllOperatorsInCloud,
  subscribeAssignedOperatorsInCloud,
  subscribeGameConfigInCloud,
  subscribeOperatorInCloud,
  upsertDailyLedgerToCloud,
} from './utils/cloudLedger';
import {
  auth,
  formatGoogleAuthError,
  isAdminEmail,
  isPermissionDeniedFirestoreError,
  signInWithGooglePopup,
  signOutFirebase,
} from './utils/firebase';
import {
  computeDailyLedgerFromHistory,
  hydrateLedgerFromAllSources,
  hydrateSettingsFromServer,
  mergeDailyLedgers,
  mergeHistoryLists,
  persistNewHistoryEntry,
  persistSettingsToServer,
  persistUpdatedHistoryEntry,
  readLocalDailyLedger,
  readLocalHistory,
  toLocalDateKey,
} from './utils/ledgerStorage';

function getUserStorageKeys(userId: string) {
  const safeId = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return {
    settings: `sky1_u_${safeId}_settings_v1`,
    selectedCards: `sky1_u_${safeId}_selected_cards_v1`,
    bonusPlayed: `sky1_u_${safeId}_bonus_played_v1`,
  };
}

function createDefaultSettings(defaultUserId: string): AppSettings {
  return {
    brandName: 'SKY1',
    userId: defaultUserId,
    commissionPercent: 20,
    stakeAmount: 10,
    autoCallEnabled: false,
    callIntervalSeconds: 6,
    soundEnabled: true,
    realtimeCollection: false,
    rememberSelection: false,
    hideWinAmount: false,
    winnerType: '1-pattern',
    cartelaOption: 'Cartela Card',
    showBonusNumberInput: false,
    evenOddPlay: false,
    theme: 'Classic White',
  };
}

function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function isStandaloneManagerRoute(): boolean {
  if (typeof window === 'undefined') return false;
  const path = window.location.pathname;
  const hash = window.location.hash;
  return (
    path === '/manager' ||
    path.startsWith('/manager/') ||
    hash === '#/manager' ||
    path === '/m' ||
    path.startsWith('/m/') ||
    hash === '#/m'
  );
}

function isStandaloneCardsRoute(): boolean {
  if (typeof window === 'undefined') return false;
  const path = window.location.pathname;
  const hash = window.location.hash;
  return path === '/cards' || path.startsWith('/cards/') || hash === '#/cards';
}

interface AuthenticatedWorkspaceProps {
  operatorUser: SafeManagedUser;
  operatorToken: string | null;
  isCloudConnected: boolean;
  firebaseUserEmail: string | null;
  onConnectCloud: () => Promise<void>;
  onDisconnectCloud: () => Promise<void>;
  onRefreshSession: () => Promise<void>;
  onAuthorizeRoundStart: (params: {
    cardCount: number;
    stakeAmount: number;
    commissionPercent: number;
  }) => Promise<{ ok: boolean; error?: string }>;
  onLogout: () => Promise<void>;
}

function AuthenticatedBingoWorkspace({
  operatorUser,
  operatorToken,
  isCloudConnected,
  firebaseUserEmail,
  onConnectCloud,
  onDisconnectCloud,
  onRefreshSession,
  onAuthorizeRoundStart,
  onLogout,
}: AuthenticatedWorkspaceProps) {
  const userId = operatorUser.id;
  const username = operatorUser.username;
  const storageKeys = getUserStorageKeys(userId);
  const auth: OperatorRequestAuth = { userId, token: operatorToken, username };

  const [activeTab, setActiveTab] = useState<MenuOptionId>('play-bingo');
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState<boolean>(false);
  const [isLogoutModalOpen, setIsLogoutModalOpen] = useState<boolean>(false);
  const [isGameBoardActive, setIsGameBoardActive] = useState<boolean>(false);

  const [cartelas, setCartelas] = useState<CartelaCard[]>(() => readLocalCartelas(userId));
  const cartelasRef = useRef<CartelaCard[]>(cartelas);
  cartelasRef.current = cartelas;
  const cartelaMutationEpochRef = useRef<number>(0);
  const [isCartelasHydrated, setIsCartelasHydrated] = useState<boolean>(false);
  const [isSyncingCards, setIsSyncingCards] = useState<boolean>(false);
  const [settings, setSettings] = useState<AppSettings>(() => {
    const defaults = createDefaultSettings(userId);
    const stored = readStorage<Partial<AppSettings>>(storageKeys.settings, {});
    return { ...defaults, ...stored };
  });
  const settingsRef = useRef<AppSettings>(settings);
  settingsRef.current = settings;
  const lastSettingsMutationAtRef = useRef<number>(0);

  const [history, setHistory] = useState<GameHistoryEntry[]>(() =>
    readLocalHistory(userId, username)
  );
  const historyRef = useRef<GameHistoryEntry[]>(history);
  historyRef.current = history;
  const [dailyLedger, setDailyLedger] = useState<DailyLedgerMap>(() =>
    mergeDailyLedgers(
      readLocalDailyLedger(userId, username),
      computeDailyLedgerFromHistory(readLocalHistory(userId, username))
    )
  );
  const dailyLedgerRef = useRef<DailyLedgerMap>(dailyLedger);
  dailyLedgerRef.current = dailyLedger;

  const [todayKey, setTodayKey] = useState<string>(() => toLocalDateKey(new Date()));
  useEffect(() => {
    const syncTodayKey = () => {
      const next = toLocalDateKey(new Date());
      setTodayKey((prev) => (prev === next ? prev : next));
    };
    const interval = window.setInterval(syncTodayKey, 30000);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        syncTodayKey();
      }
    };
    window.addEventListener('focus', syncTodayKey);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', syncTodayKey);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  const todayGamesPlayed = useMemo(() => {
    const computedLedger = computeDailyLedgerFromHistory(history);
    const reconciledLedger = mergeDailyLedgers(dailyLedger, computedLedger);
    return reconciledLedger[todayKey]?.games ?? 0;
  }, [history, dailyLedger, todayKey]);

  const syncCloudLedger = useCallback(async () => {
    if (!isCloudConnected) return;
    try {
      const cloudData = await fetchOperatorLedgerFromCloud(username);
      const localHist = historyRef.current;
      const localLed = dailyLedgerRef.current;
      const mergedHistory = mergeHistoryLists(cloudData.history, localHist);
      const mergedLedger = mergeDailyLedgers(
        mergeDailyLedgers(localLed, cloudData.dailyLedger),
        computeDailyLedgerFromHistory(mergedHistory)
      );
      historyRef.current = mergedHistory;
      dailyLedgerRef.current = mergedLedger;
      setHistory((prev) => mergeHistoryLists(mergedHistory, prev));
      setDailyLedger((prev) => mergeDailyLedgers(prev, mergedLedger));

      const cloudIds = new Set(cloudData.history.map((e) => e.id));
      const missingInCloud = localHist.filter((e) => !cloudIds.has(e.id)).slice(0, 25);
      for (const entry of missingInCloud) {
        void saveHistoryEntryToCloud(username, entry).catch(() => {});
      }
      for (const [dk, rec] of Object.entries(mergedLedger)) {
        const cRec = cloudData.dailyLedger[dk];
        if (
          !cRec ||
          rec.games > cRec.games ||
          rec.playersBet > cRec.playersBet ||
          rec.playersWon > cRec.playersWon ||
          rec.houseProfit > cRec.houseProfit
        ) {
          void upsertDailyLedgerToCloud(username, rec).catch(() => {});
        }
      }
    } catch {
      // Non-fatal if operator doc is not yet created or assigned in cloud
    }
  }, [isCloudConnected, username]);
  const [bonusPlayed] = useState<number>(() =>
    readStorage<number>(storageKeys.bonusPlayed, 0)
  );
  const [selectedCardNumbers, setSelectedCardNumbers] = useState<number[]>(() => {
    const savedSettings = readStorage<AppSettings | null>(storageKeys.settings, null);
    if (savedSettings?.rememberSelection) {
      return readStorage<number[]>(storageKeys.selectedCards, []);
    }
    return [];
  });

  const syncCartelasNow = useCallback(
    async (showSpinner = false) => {
      const epochBefore = cartelaMutationEpochRef.current;
      if (showSpinner) setIsSyncingCards(true);
      try {
        const result = await hydrateCartelasFromAllSources({ userId, token: operatorToken });
        if (result.unauthorized) {
          void onRefreshSession();
          return;
        }
        if (cartelaMutationEpochRef.current === epochBefore) {
          cartelasRef.current = result.cartelas;
          setCartelas(result.cartelas);
          setIsCartelasHydrated(true);
        }
      } finally {
        if (showSpinner) setIsSyncingCards(false);
      }
    },
    [userId, operatorToken, onRefreshSession]
  );

  useEffect(() => {
    let cancelled = false;
    let lastSyncAt = 0;

    const syncFromServer = (force = false) => {
      const now = Date.now();
      if (!force && now - lastSyncAt < 1200) return;
      lastSyncAt = now;

      void onRefreshSession();

      const epochBefore = cartelaMutationEpochRef.current;
      void hydrateCartelasFromAllSources({ userId, token: operatorToken }).then((result) => {
        if (cancelled) return;
        if (result.unauthorized) {
          void onRefreshSession();
          return;
        }
        if (cartelaMutationEpochRef.current === epochBefore) {
          cartelasRef.current = result.cartelas;
          setCartelas(result.cartelas);
          setIsCartelasHydrated(true);
        }
      });

      void hydrateLedgerFromAllSources({ userId, token: operatorToken, username }).then(
        (merged) => {
          if (cancelled) return;
          setHistory((prev) => mergeHistoryLists(merged.history, prev));
          setDailyLedger((prev) => mergeDailyLedgers(prev, merged.dailyLedger));
        }
      );

      void syncCloudLedger();

      const rawLocalSettings = readStorage<Partial<AppSettings> | null>(storageKeys.settings, null);
      const hasSavedLocalSettings = Boolean(
        rawLocalSettings && Object.keys(rawLocalSettings).length > 0
      );
      const currentLocalSettings = {
        ...createDefaultSettings(userId),
        ...(rawLocalSettings ?? {}),
      };
      const reqStartedAt = Date.now();
      void hydrateSettingsFromServer(currentLocalSettings, hasSavedLocalSettings, {
        userId,
        token: operatorToken,
      }).then((serverMerged) => {
        if (cancelled || !serverMerged) return;
        if (lastSettingsMutationAtRef.current > reqStartedAt) return;
        settingsRef.current = serverMerged;
        setSettings(serverMerged);
        try {
          window.localStorage.setItem(storageKeys.settings, JSON.stringify(serverMerged));
        } catch {
          // Ignore storage quota errors
        }
        if (serverMerged.rememberSelection) {
          const savedCards = readStorage<number[]>(storageKeys.selectedCards, []);
          if (savedCards.length > 0) {
            setSelectedCardNumbers((prev) => (prev.length > 0 ? prev : savedCards));
          }
        }
      });
    };

    syncFromServer(true);

    const handleFocus = () => syncFromServer();
    const handleOnline = () => syncFromServer(true);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        syncFromServer();
      }
    };

    const unsubscribeBroadcast = subscribeCartelasBroadcast(userId, (updatedCards) => {
      if (cancelled) return;
      cartelasRef.current = updatedCards;
      setCartelas(updatedCards);
      setIsCartelasHydrated(true);
    });

    // Live cross-device cartela and settings sync every 5 seconds while tab is active
    const cartelaPoll = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void syncCartelasNow(false);
        const rawLocalSettings = readStorage<Partial<AppSettings> | null>(storageKeys.settings, null);
        const hasSavedLocalSettings = Boolean(
          rawLocalSettings && Object.keys(rawLocalSettings).length > 0
        );
        const currentLocalSettings = {
          ...createDefaultSettings(userId),
          ...(rawLocalSettings ?? {}),
        };
        const reqStartedAt = Date.now();
        void hydrateSettingsFromServer(currentLocalSettings, hasSavedLocalSettings, {
          userId,
          token: operatorToken,
        }).then((serverMerged) => {
          if (cancelled || !serverMerged) return;
          if (lastSettingsMutationAtRef.current > reqStartedAt) return;
          settingsRef.current = serverMerged;
          setSettings(serverMerged);
          try {
            window.localStorage.setItem(storageKeys.settings, JSON.stringify(serverMerged));
          } catch {
            // Ignore storage quota errors
          }
        });
      }
    }, 5000);

    window.addEventListener('focus', handleFocus);
    window.addEventListener('online', handleOnline);
    window.addEventListener('pageshow', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      cancelled = true;
      unsubscribeBroadcast();
      window.clearInterval(cartelaPoll);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('pageshow', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [userId, username, operatorToken, storageKeys.settings, storageKeys.selectedCards, onRefreshSession, syncCartelasNow, syncCloudLedger]);

  useEffect(() => {
    if (!isCartelasHydrated) return;
    const validNumbers = new Set(cartelas.map((c) => c.cardNumber));
    setSelectedCardNumbers((prev) => prev.filter((num) => validNumbers.has(num)));
  }, [cartelas, isCartelasHydrated]);

  useEffect(() => {
    if (activeTab === 'dashboard') {
      void onRefreshSession();
    }
  }, [activeTab, onRefreshSession]);

  useEffect(() => {
    try {
      window.localStorage.setItem(storageKeys.settings, JSON.stringify(settings));
      if (settings.rememberSelection) {
        window.localStorage.setItem(
          storageKeys.selectedCards,
          JSON.stringify(selectedCardNumbers)
        );
      } else {
        window.localStorage.removeItem(storageKeys.selectedCards);
      }
    } catch {
      // Ignore storage quota errors
    }
  }, [settings, selectedCardNumbers, storageKeys.settings, storageKeys.selectedCards]);

  useEffect(() => {
    let cancelled = false;
    if (activeTab === 'dashboard') {
      void onRefreshSession();
      void hydrateLedgerFromAllSources({ userId, token: operatorToken, username }).then(
        (merged) => {
          if (cancelled) return;
          setHistory((prev) => mergeHistoryLists(merged.history, prev));
          setDailyLedger((prev) => mergeDailyLedgers(prev, merged.dailyLedger));
        }
      );
      void syncCloudLedger();
    } else if (activeTab === 'card-list' || activeTab === 'play-bingo' || activeTab === 'add-card') {
      if (activeTab === 'play-bingo') {
        void onRefreshSession();
      }
      const epochBefore = cartelaMutationEpochRef.current;
      void hydrateCartelasFromAllSources({ userId, token: operatorToken }).then((result) => {
        if (cancelled) return;
        if (result.unauthorized) {
          void onRefreshSession();
          return;
        }
        if (cartelaMutationEpochRef.current === epochBefore) {
          cartelasRef.current = result.cartelas;
          setCartelas(result.cartelas);
          setIsCartelasHydrated(true);
        }
      });
    }
    return () => {
      cancelled = true;
    };
  }, [activeTab, userId, username, operatorToken, onRefreshSession, syncCloudLedger]);

  const handleUpdateSettings = (patch: Partial<AppSettings>) => {
    const next = { ...settingsRef.current, ...patch };
    settingsRef.current = next;
    lastSettingsMutationAtRef.current = Date.now();
    setSettings(next);
    try {
      window.localStorage.setItem(storageKeys.settings, JSON.stringify(next));
      if (next.rememberSelection) {
        window.localStorage.setItem(
          storageKeys.selectedCards,
          JSON.stringify(selectedCardNumbers)
        );
      } else {
        window.localStorage.removeItem(storageKeys.selectedCards);
      }
    } catch {
      // Ignore storage quota errors
    }
    persistSettingsToServer(next, auth);
  };

  const handleChangeSelectedCards = (numbers: number[]) => {
    setSelectedCardNumbers(numbers);
    try {
      if (settings.rememberSelection) {
        window.localStorage.setItem(storageKeys.selectedCards, JSON.stringify(numbers));
      }
    } catch {
      // Ignore storage quota errors
    }
  };

  const handleAddCard = async (
    card: CartelaCard
  ): Promise<{ ok: boolean; syncedToServer?: boolean; error?: string }> => {
    const current = cartelasRef.current;
    if (current.some((c) => c.cardNumber === card.cardNumber)) {
      return {
        ok: false,
        syncedToServer: true,
        error: `Cartela #${card.cardNumber} already exists in your Card List.`,
      };
    }

    cartelaMutationEpochRef.current += 1;
    const optimisticNext = [...current, card].sort((a, b) => a.cardNumber - b.cardNumber);
    const result = await persistNewCartela(card, optimisticNext, auth);

    if (result.unauthorized) {
      void onRefreshSession();
    }

    cartelasRef.current = result.cartelas;
    setCartelas(result.cartelas);
    setIsCartelasHydrated(true);

    return {
      ok: result.ok,
      syncedToServer: result.syncedToServer,
      error: result.error,
    };
  };

  const handleDeleteCard = async (
    id: string
  ): Promise<{ ok: boolean; syncedToServer?: boolean; error?: string }> => {
    const current = cartelasRef.current;
    cartelaMutationEpochRef.current += 1;
    const optimisticNext = current.filter((c) => c.id !== id);
    const result = await removePersistedCartela(id, optimisticNext, auth);

    if (result.unauthorized) {
      void onRefreshSession();
    }

    cartelasRef.current = result.cartelas;
    setCartelas(result.cartelas);
    setIsCartelasHydrated(true);

    return {
      ok: result.ok,
      syncedToServer: result.syncedToServer,
      error: result.error,
    };
  };

  const handleRecordGame = (entry: GameHistoryEntry) => {
    const taggedEntry: GameHistoryEntry = {
      ...entry,
      username: operatorUser.username,
      operatorUserId: operatorUser.id,
    };
    setHistory((prev) => {
      if (prev.some((existing) => existing.id === taggedEntry.id)) {
        return prev;
      }
      const next = mergeHistoryLists([taggedEntry], prev);
      historyRef.current = next;
      const nextLedger = mergeDailyLedgers(
        dailyLedgerRef.current,
        computeDailyLedgerFromHistory(next)
      );
      dailyLedgerRef.current = nextLedger;
      setDailyLedger(nextLedger);
      persistNewHistoryEntry(taggedEntry, next, nextLedger, auth);
      if (isCloudConnected) {
        void saveHistoryEntryToCloud(operatorUser.username, taggedEntry).catch(() => {});
        const playedDate = new Date(taggedEntry.playedAt);
        if (!Number.isNaN(playedDate.getTime())) {
          const dayRecord = nextLedger[toLocalDateKey(playedDate)];
          if (dayRecord) {
            void upsertDailyLedgerToCloud(operatorUser.username, dayRecord).catch(() => {});
          }
        }
      }
      return next;
    });
  };

  const handleUpdateGame = (id: string, patch: Partial<GameHistoryEntry>) => {
    setHistory((prev) => {
      let updatedEntry: GameHistoryEntry | null = null;
      const next = prev.map((entry) => {
        if (entry.id === id) {
          updatedEntry = { ...entry, ...patch };
          return updatedEntry;
        }
        return entry;
      });
      if (updatedEntry) {
        historyRef.current = next;
        persistUpdatedHistoryEntry(updatedEntry, next, auth);
        if (isCloudConnected) {
          void saveHistoryEntryToCloud(operatorUser.username, updatedEntry).catch(() => {});
        }
      }
      return next;
    });
  };

  const isPlayBingoSetup = activeTab === 'play-bingo' && !isGameBoardActive;

  return (
    <div
      className={
        isPlayBingoSetup
          ? 'play-bingo-locked-shell'
          : 'min-h-screen bg-white text-slate-900 flex flex-col'
      }
    >
      {/* Top Header Bar */}
      <header className="sticky top-0 z-50 h-[60px] bg-white border-b border-slate-200 px-4 flex items-center justify-between gap-3.5 shrink-0">
        <div className="flex items-center gap-3.5 min-w-0">
          <button
            type="button"
            onClick={() => setIsMobileMenuOpen((prev) => !prev)}
            aria-label={isMobileMenuOpen ? 'Collapse navigation menu' : 'Expand navigation menu'}
            aria-expanded={isMobileMenuOpen}
            className={`min-w-[44px] min-h-[44px] -ml-1.5 rounded-lg flex items-center justify-center transition-colors cursor-pointer ${
              isMobileMenuOpen
                ? 'bg-slate-100 text-[#2563eb]'
                : 'text-slate-900 hover:bg-slate-100'
            }`}
          >
            <Menu className="w-7 h-7" strokeWidth={2.4} />
          </button>

          <span className="font-display text-[22px] font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0">
            {settings.brandName}
          </span>
        </div>

        <div className="flex items-center gap-2 text-xs sm:text-sm text-slate-600 shrink-0">
          <PWAInstallButton variant="compact" />
          {isCloudConnected ? (
            <button
              type="button"
              onClick={() => void onDisconnectCloud()}
              title={`Cloud Sync active (${firebaseUserEmail ?? 'Google'}). Click to disconnect.`}
              aria-label="Disconnect Google Cloud Sync"
              className="min-w-[34px] min-h-[34px] rounded-lg flex items-center justify-center text-[#2563eb] hover:bg-blue-50 transition-colors cursor-pointer"
            >
              <Cloud className="w-4 h-4" />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void onConnectCloud()}
              title="Connect Google Cloud Sync for permanent balances across devices & updates"
              className="min-h-[34px] px-2.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-[#2563eb] text-xs font-semibold inline-flex items-center gap-1 transition-colors cursor-pointer"
            >
              <Cloud className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Cloud</span>
            </button>
          )}
          <span className="font-semibold text-slate-900 truncate max-w-[120px] sm:max-w-[200px]">
            {operatorUser.username}
          </span>
          <button
            type="button"
            onClick={() => setIsLogoutModalOpen(true)}
            aria-label="Log out / switch user"
            title="Switch User / Log Out"
            className="ml-1 min-w-[36px] min-h-[36px] rounded-lg flex items-center justify-center text-slate-500 hover:text-red-600 hover:bg-red-50 transition-colors cursor-pointer"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Main Shell: Left Menu + Active Viewport */}
      <div className={`flex flex-1 min-h-0 ${isPlayBingoSetup ? 'overflow-hidden' : ''}`}>
        <Sidebar
          activeTab={activeTab}
          onSelectTab={setActiveTab}
          onRequestLogout={() => setIsLogoutModalOpen(true)}
          isOpen={isMobileMenuOpen}
          onClose={() => setIsMobileMenuOpen(false)}
        />

        <main
          className={`flex-1 min-w-0 min-h-0 transition-colors flex flex-col ${
            activeTab === 'play-bingo' && isGameBoardActive
              ? settings.theme === 'Black'
                ? 'overflow-y-auto bg-[#0b0d13] p-0'
                : settings.theme === 'Keno'
                  ? 'overflow-y-auto bg-[#141b2a] p-0'
                  : 'overflow-y-auto bg-white p-0'
              : isPlayBingoSetup
                ? 'overflow-hidden bg-white p-0'
                : activeTab === 'dashboard'
                  ? 'overflow-y-auto bg-[#212b3c] p-4 sm:p-6 lg:p-8'
                  : 'overflow-y-auto bg-white p-4 sm:p-6 lg:p-8'
          }`}
        >
          <div
            className={
              activeTab === 'play-bingo' && isGameBoardActive
                ? 'w-full flex-1 flex flex-col'
                : isPlayBingoSetup
                  ? 'play-bingo-pane'
                  : activeTab === 'dashboard'
                    ? 'max-w-7xl w-full mx-auto'
                    : 'max-w-5xl w-full mx-auto'
            }
          >
            {activeTab === 'dashboard' && (
              <DashboardView
                cartelas={cartelas}
                history={history}
                dailyLedger={dailyLedger}
                username={operatorUser.username}
                balance={operatorUser.balance}
                onNavigate={setActiveTab}
                onRefreshBalance={onRefreshSession}
              />
            )}

            {activeTab === 'play-bingo' && (
              <PlayBingoView
                operatorUserId={userId}
                cartelas={cartelas}
                settings={settings}
                gamesPlayed={todayGamesPlayed}
                bonusPlayed={bonusPlayed}
                selectedCardNumbers={selectedCardNumbers}
                onChangeSelectedCards={handleChangeSelectedCards}
                onUpdateSettings={handleUpdateSettings}
                onRecordGame={handleRecordGame}
                onUpdateGame={handleUpdateGame}
                onNavigate={setActiveTab}
                onAuthorizeRoundStart={onAuthorizeRoundStart}
                onActiveBoardChange={setIsGameBoardActive}
              />
            )}

            {activeTab === 'add-card' && (
              <AddCardView
                existingNumbers={cartelas.map((c) => c.cardNumber)}
                onAddCard={handleAddCard}
              />
            )}

            {activeTab === 'card-list' && (
              <CardListView
                cartelas={cartelas}
                brandName={settings.brandName}
                username={operatorUser.username}
                onDeleteCard={handleDeleteCard}
                onSyncCards={() => void syncCartelasNow(true)}
                isSyncing={isSyncingCards}
                onNavigate={setActiveTab}
              />
            )}

            {activeTab === 'setting' && (
              <SettingView
                settings={settings}
                onUpdateSettings={handleUpdateSettings}
                onResetDefaults={() => {
                  const next = {
                    ...createDefaultSettings(userId),
                    userId: settingsRef.current.userId,
                  };
                  settingsRef.current = next;
                  lastSettingsMutationAtRef.current = Date.now();
                  setSettings(next);
                  try {
                    window.localStorage.setItem(storageKeys.settings, JSON.stringify(next));
                  } catch {
                    // Ignore storage quota errors
                  }
                  persistSettingsToServer(next, auth);
                }}
              />
            )}
          </div>
        </main>
      </div>

      {/* Log Out Confirmation Dialog */}
      {isLogoutModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="logout-dialog-title"
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] flex items-center justify-center p-4"
        >
          <div className="w-full max-w-sm bg-white border border-slate-200 rounded-2xl p-6 space-y-5 shadow-2xl">
            <div className="space-y-1.5">
              <h2 id="logout-dialog-title" className="font-display text-lg font-bold text-slate-900">
                Log Out
              </h2>
              <p className="text-sm text-slate-600">
                Sign out of {operatorUser.username} on {settings.brandName}?
              </p>
            </div>

            <div className="flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setIsLogoutModalOpen(false)}
                className="min-h-[42px] px-4 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-sm font-medium text-slate-700 transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsLogoutModalOpen(false);
                  setIsMobileMenuOpen(false);
                  void onLogout();
                }}
                className="min-h-[42px] px-4 py-2 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 text-sm font-bold transition-colors cursor-pointer"
              >
                Log Out
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const OPERATOR_REMEMBER_TOKEN_KEY = 'sky1_operator_token_v1';

function readRememberedOperatorToken(): string | null {
  try {
    return window.localStorage.getItem(OPERATOR_REMEMBER_TOKEN_KEY);
  } catch {
    return null;
  }
}

function writeRememberedOperatorToken(token: string | null): void {
  try {
    if (token) {
      window.localStorage.setItem(OPERATOR_REMEMBER_TOKEN_KEY, token);
    } else {
      window.localStorage.removeItem(OPERATOR_REMEMBER_TOKEN_KEY);
    }
  } catch {
    // Ignore storage quota errors
  }
}

const OPERATOR_CACHED_USER_KEY = 'sky1_cached_operator_user_v1';

function readCachedOperatorUser(): SafeManagedUser | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(OPERATOR_CACHED_USER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SafeManagedUser> | null;
    if (!parsed || typeof parsed.id !== 'string' || typeof parsed.username !== 'string') {
      return null;
    }
    if (parsed.status === 'blocked') {
      return null;
    }
    return parsed as SafeManagedUser;
  } catch {
    return null;
  }
}

function writeCachedOperatorUser(user: SafeManagedUser | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (user) {
      window.localStorage.setItem(OPERATOR_CACHED_USER_KEY, JSON.stringify(user));
    } else {
      window.localStorage.removeItem(OPERATOR_CACHED_USER_KEY);
    }
  } catch {
    // Ignore storage quota errors
  }
}

function isBlankWipedUser(user: SafeManagedUser | null | undefined): boolean {
  if (!user) return true;
  return (
    Number(user.balance ?? 0) === 0 &&
    Number(user.totalCredited ?? 0) === 0 &&
    Number(user.totalDeducted ?? 0) === 0 &&
    Number(user.totalGameFees ?? 0) === 0 &&
    Number(user.gamesCount ?? 0) === 0
  );
}

function protectedOperatorKey(username: string): string {
  return `sky1_op_balance_guard_v1_${username.trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '_')}`;
}

function readProtectedOperatorSnapshot(username: string): SafeManagedUser | null {
  if (typeof window === 'undefined' || !username) return null;
  try {
    const raw = window.localStorage.getItem(protectedOperatorKey(username));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SafeManagedUser | null;
    if (!parsed || typeof parsed.username !== 'string') return null;
    return isBlankWipedUser(parsed) ? null : parsed;
  } catch {
    return null;
  }
}

function writeProtectedOperatorSnapshot(user: SafeManagedUser | null): void {
  if (typeof window === 'undefined' || !user || !user.username) return;
  if (isBlankWipedUser(user)) return;
  try {
    window.localStorage.setItem(protectedOperatorKey(user.username), JSON.stringify(user));
  } catch {
    // Ignore storage quota errors
  }
}

function protectAgainstWipedUser(incoming: SafeManagedUser): SafeManagedUser {
  if (!isBlankWipedUser(incoming)) {
    writeProtectedOperatorSnapshot(incoming);
    return incoming;
  }
  const saved = readProtectedOperatorSnapshot(incoming.username);
  if (saved) {
    return {
      ...incoming,
      balance: saved.balance,
      totalCredited: saved.totalCredited,
      totalDeducted: saved.totalDeducted,
      totalGameFees: saved.totalGameFees,
      totalBetHandled: saved.totalBetHandled,
      gamesCount: saved.gamesCount,
      ownerEmail: saved.ownerEmail ?? incoming.ownerEmail,
    };
  }
  return incoming;
}

function readPrefilledUsernameFromUrl(): string {
  if (typeof window === 'undefined') return '';
  try {
    const params = new URLSearchParams(window.location.search);
    const u = params.get('u')?.trim().toLowerCase() ?? '';
    if (/^[a-z0-9_.-]{2,32}$/.test(u)) {
      return u;
    }
  } catch {
    // Ignore URL parse error
  }
  return '';
}

function BingoGameApp() {
  const [authChecked, setAuthChecked] = useState(false);
  const [operatorToken, setOperatorToken] = useState<string | null>(() =>
    readRememberedOperatorToken()
  );
  const operatorTokenRef = useRef<string | null>(operatorToken);
  operatorTokenRef.current = operatorToken;
  const [operatorUser, setOperatorUser] = useState<SafeManagedUser | null>(() => {
    const cached = readCachedOperatorUser();
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return cached;
    }
    if (cached && !isBlankWipedUser(cached)) {
      return cached;
    }
    return null;
  });
  const operatorUserRef = useRef<SafeManagedUser | null>(operatorUser);
  operatorUserRef.current = operatorUser;

  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [firebaseAuthReady, setFirebaseAuthReady] = useState(false);
  const firebaseAuthReadyRef = useRef(false);
  firebaseAuthReadyRef.current = firebaseAuthReady;
  const [cloudOperators, setCloudOperators] = useState<CloudOperatorAccount[]>([]);
  const [cloudConnecting, setCloudConnecting] = useState(false);
  const [cloudError, setCloudError] = useState<string | null>(null);
  const cloudSessionActiveRef = useRef(false);
  const isCloudConnected = Boolean(firebaseUser && firebaseUser.emailVerified);
  const isCloudConnectedRef = useRef(isCloudConnected);
  isCloudConnectedRef.current = isCloudConnected;

  const [operatorBlockReason, setOperatorBlockReason] = useState<'ACCOUNT_BLOCKED' | null>(null);
  const [accessStatus, setAccessStatus] = useState<{
    accountsRequired: boolean;
    globalLocked: boolean;
    notice: string;
  }>({ accountsRequired: true, globalLocked: false, notice: '' });

  const [loginUsername, setLoginUsername] = useState(() => readPrefilledUsernameFromUrl());
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPassword, setShowLoginPassword] = useState(false);
  const [rememberLogin, setRememberLogin] = useState(true);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginSubmitting, setLoginSubmitting] = useState(false);

  const refreshSeqRef = useRef(0);

  useEffect(() => {
    const safetyTimer = window.setTimeout(() => {
      firebaseAuthReadyRef.current = true;
      setFirebaseAuthReady(true);
    }, 1800);
    const unsub = onAuthStateChanged(auth, (user) => {
      window.clearTimeout(safetyTimer);
      setFirebaseUser(user);
      firebaseAuthReadyRef.current = true;
      setFirebaseAuthReady(true);
      if (user && user.emailVerified) {
        const cached = readCachedOperatorUser();
        if (cached && !isBlankWipedUser(cached)) {
          cloudSessionActiveRef.current = true;
          setOperatorUser((prev) => prev ?? cached);
        }
      } else if (!user) {
        cloudSessionActiveRef.current = false;
        setCloudOperators([]);
      }
    });
    return () => {
      window.clearTimeout(safetyTimer);
      unsub();
    };
  }, []);

  // Real-time cloud game config (global pause/notice)
  useEffect(() => {
    if (!isCloudConnected) return;
    return subscribeGameConfigInCloud((cfg) => {
      setAccessStatus((prev) => ({
        ...prev,
        globalLocked: Boolean(cfg.globalLocked),
        notice: cfg.notice || '',
      }));
    });
  }, [isCloudConnected]);

  // Real-time cloud operator balance & status sync for active game session
  const activeUsername = operatorUser?.username ?? '';
  useEffect(() => {
    if (!isCloudConnected || !activeUsername) return;
    return subscribeOperatorInCloud(
      activeUsername,
      (cloudOp) => {
        if (!cloudOp) {
          cloudSessionActiveRef.current = false;
          return;
        }
        cloudSessionActiveRef.current = true;
        writeProtectedOperatorSnapshot(cloudOp);
        setOperatorUser((prev) => {
          const merged: SafeManagedUser = {
            ...cloudOp,
            cardsCount: prev?.cardsCount,
          };
          writeCachedOperatorUser(merged);
          return merged;
        });
        if (cloudOp.status === 'blocked') {
          setOperatorBlockReason('ACCOUNT_BLOCKED');
        } else {
          setOperatorBlockReason(null);
        }
      },
      (err) => {
        // Only drop cloud lock if permission is explicitly denied; ignore transient offline/unavailable errors
        if (isPermissionDeniedFirestoreError(err)) {
          cloudSessionActiveRef.current = false;
        }
      }
    );
  }, [isCloudConnected, activeUsername]);

  // Subscribe to assigned cloud accounts on the login screen
  useEffect(() => {
    if (!isCloudConnected || activeUsername) return;
    const email = firebaseUser?.email?.trim().toLowerCase() ?? '';
    if (!email) return;
    const handleList = (ops: CloudOperatorAccount[]) => {
      setCloudOperators(ops);
      setCloudError(null);
    };
    const handleErr = () => {
      setCloudOperators([]);
      setCloudError('Could not load cloud accounts for this Google profile.');
    };
    if (isAdminEmail(email)) {
      return subscribeAllOperatorsInCloud(handleList, handleErr);
    }
    return subscribeAssignedOperatorsInCloud(email, handleList, handleErr);
  }, [isCloudConnected, firebaseUser?.email, activeUsername]);

  const handleConnectCloud = useCallback(async () => {
    setCloudError(null);
    setCloudConnecting(true);
    try {
      await signInWithGooglePopup();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      const code =
        err && typeof err === 'object' && 'code' in err
          ? String((err as { code?: unknown }).code ?? '')
          : '';
      if (!msg.includes('popup-closed-by-user') && code !== 'auth/popup-closed-by-user') {
        setCloudError(formatGoogleAuthError(err));
      }
    } finally {
      setCloudConnecting(false);
    }
  }, []);

  const handleDisconnectCloud = useCallback(async () => {
    cloudSessionActiveRef.current = false;
    setCloudOperators([]);
    try {
      await signOutFirebase();
    } catch {
      // Ignore sign-out errors
    }
  }, []);

  const handleSelectCloudOperator = useCallback((op: CloudOperatorAccount) => {
    cloudSessionActiveRef.current = true;
    writeProtectedOperatorSnapshot(op);
    setOperatorUser(op);
    writeCachedOperatorUser(op);
    setOperatorBlockReason(op.status === 'blocked' ? 'ACCOUNT_BLOCKED' : null);
    setLoginError(null);
    setCloudError(null);
  }, []);

  const refreshAccessAndOperator = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    const cacheBuster = Date.now();
    const activeToken = operatorTokenRef.current ?? readRememberedOperatorToken();
    const meHeaders: Record<string, string> = {
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache',
    };
    if (activeToken) {
      meHeaders.Authorization = `Bearer ${activeToken}`;
    }

    const statusPromise = fetch(`/api/operator/status?_=${cacheBuster}`, {
      cache: 'no-store',
      credentials: 'include',
      headers: {
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
      },
    })
      .then(async (statusRes) => {
        if (!statusRes.ok || seq !== refreshSeqRef.current) return;
        const statusData = (await statusRes.json()) as {
          accountsRequired?: boolean;
          globalLocked?: boolean;
          notice?: string;
        };
        if (seq !== refreshSeqRef.current) return;
        setAccessStatus((prev) => ({
          accountsRequired: Boolean(statusData.accountsRequired),
          globalLocked: isCloudConnectedRef.current
            ? prev.globalLocked
            : Boolean(statusData.globalLocked),
          notice: isCloudConnectedRef.current
            ? prev.notice
            : typeof statusData.notice === 'string'
              ? statusData.notice
              : '',
        }));
      })
      .catch(() => {
        // Transient status error ignored cleanly
      });

    const mePromise = fetch(`/api/operator/me?_=${cacheBuster}`, {
      cache: 'no-store',
      credentials: 'include',
      headers: meHeaders,
    })
      .then(async (meRes) => {
        const meData = (await meRes.json().catch(() => ({}))) as {
          token?: string;
          user?: SafeManagedUser;
          gameControl?: { globalLocked?: boolean; notice?: string };
          code?: string;
        };
        if (seq !== refreshSeqRef.current) return;
        if (meRes.status === 403 && meData.code === 'ACCOUNT_BLOCKED') {
          if (cloudSessionActiveRef.current) return;
          writeCachedOperatorUser(null);
          setOperatorBlockReason('ACCOUNT_BLOCKED');
          if (meData.user) setOperatorUser(meData.user);
          return;
        }
        if (meRes.status === 401) {
          // Keep live cloud operator session active even if local server storage reset after an update
          if (cloudSessionActiveRef.current || !firebaseAuthReadyRef.current) return;
          operatorTokenRef.current = null;
          setOperatorToken(null);
          writeRememberedOperatorToken(null);
          writeCachedOperatorUser(null);
          setOperatorUser(null);
          setOperatorBlockReason(null);
          return;
        }
        const requestedUsername = readPrefilledUsernameFromUrl();
        if (meRes.ok && meData.user) {
          if (
            !cloudSessionActiveRef.current &&
            requestedUsername &&
            meData.user.username.toLowerCase() !== requestedUsername
          ) {
            operatorTokenRef.current = null;
            setOperatorToken(null);
            writeRememberedOperatorToken(null);
            writeCachedOperatorUser(null);
            setOperatorUser(null);
            setOperatorBlockReason(null);
            setLoginUsername(requestedUsername);
            void fetch('/api/operator/logout', {
              method: 'POST',
              credentials: 'include',
              headers: { 'X-Requested-With': 'XMLHttpRequest' },
            }).catch(() => {});
            return;
          }
          if (!cloudSessionActiveRef.current && !isCloudConnectedRef.current) {
            const safeUser = protectAgainstWipedUser(meData.user);
            setOperatorUser(safeUser);
            writeCachedOperatorUser(safeUser);
            setOperatorBlockReason(null);
          } else if (!cloudSessionActiveRef.current && !operatorUserRef.current) {
            // While waiting for cloud snapshot on first boot, protect against blank local server 0
            const safeUser = protectAgainstWipedUser(meData.user);
            setOperatorUser(safeUser);
            writeCachedOperatorUser(safeUser);
            setOperatorBlockReason(null);
          }
          if (meData.token) {
            if (!operatorTokenRef.current) {
              operatorTokenRef.current = meData.token;
              setOperatorToken(meData.token);
            }
            if (readRememberedOperatorToken()) {
              writeRememberedOperatorToken(meData.token);
            }
          }
          if (meData.gameControl && !isCloudConnectedRef.current) {
            setAccessStatus((prev) => ({
              ...prev,
              globalLocked: Boolean(meData.gameControl?.globalLocked),
              notice: meData.gameControl?.notice || '',
            }));
          }
        }
      })
      .catch(() => {
        if (seq !== refreshSeqRef.current) return;
        // Network offline: restore cached operator profile so saved Card List stays accessible offline
        const cached = readCachedOperatorUser();
        if (cached) {
          setOperatorUser((prev) => prev ?? cached);
        }
      });

    try {
      await Promise.all([mePromise, statusPromise]);
    } finally {
      setAuthChecked(true);
    }
  }, []);

  useEffect(() => {
    void refreshAccessAndOperator();
    const handleWakeSync = () => {
      if (document.visibilityState === 'visible') {
        void refreshAccessAndOperator();
      }
    };
    const handlePageShow = () => {
      void refreshAccessAndOperator();
    };
    const interval = window.setInterval(handleWakeSync, 2000);
    window.addEventListener('focus', handleWakeSync);
    window.addEventListener('online', handleWakeSync);
    window.addEventListener('pageshow', handlePageShow);
    document.addEventListener('visibilitychange', handleWakeSync);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', handleWakeSync);
      window.removeEventListener('online', handleWakeSync);
      window.removeEventListener('pageshow', handlePageShow);
      document.removeEventListener('visibilitychange', handleWakeSync);
    };
  }, [refreshAccessAndOperator]);

  const handleOperatorLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    setLoginSubmitting(true);
    try {
      const res = await fetch('/api/operator/login', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({
          username: loginUsername.trim().toLowerCase(),
          password: loginPassword,
          remember: rememberLogin,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        token?: string;
        user?: SafeManagedUser;
        gameControl?: { globalLocked?: boolean; notice?: string };
        error?: string;
      };
      if (!res.ok || !data.token || !data.user) {
        setLoginError(data.error || 'Invalid username or password.');
        return;
      }
      const safeUser = protectAgainstWipedUser(data.user);
      operatorTokenRef.current = data.token;
      setOperatorToken(data.token);
      writeRememberedOperatorToken(rememberLogin ? data.token : null);
      writeCachedOperatorUser(safeUser);
      setOperatorUser(safeUser);
      setOperatorBlockReason(null);
      setLoginPassword('');
      if (window.location.search.includes('u=')) {
        try {
          const url = new URL(window.location.href);
          url.searchParams.delete('u');
          window.history.replaceState({}, '', url.pathname + url.search + url.hash);
        } catch {
          // Ignore URL cleanup error
        }
      }
      if (data.gameControl) {
        setAccessStatus((prev) => ({
          ...prev,
          globalLocked: Boolean(data.gameControl?.globalLocked),
          notice: data.gameControl?.notice || '',
        }));
      }
    } catch {
      setLoginError('Network error while signing in. Check your connection and try again.');
    } finally {
      setLoginSubmitting(false);
    }
  };

  const handleLogout = async () => {
    const activeToken = operatorTokenRef.current;
    try {
      await fetch('/api/operator/logout', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          ...(activeToken ? { Authorization: `Bearer ${activeToken}` } : {}),
        },
      });
    } catch {
      // Ignore logout network hiccup
    }
    cloudSessionActiveRef.current = false;
    operatorTokenRef.current = null;
    setOperatorToken(null);
    writeRememberedOperatorToken(null);
    writeCachedOperatorUser(null);
    setOperatorUser(null);
    setOperatorBlockReason(null);
    setLoginPassword('');
  };

  const handleAuthorizeRoundStart = useCallback(
    async (params: {
      cardCount: number;
      stakeAmount: number;
      commissionPercent: number;
    }): Promise<{ ok: boolean; error?: string }> => {
      // Cloud-first atomic balance deduction so updates/devices/browsers stay exact
      if (isCloudConnectedRef.current && operatorUserRef.current) {
        try {
          const cloudOutcome = await chargeRoundInCloud({
            username: operatorUserRef.current.username,
            cardCount: params.cardCount,
            stakeAmount: params.stakeAmount,
            commissionPercent: params.commissionPercent,
          });
          if (cloudOutcome.ok) {
            cloudSessionActiveRef.current = true;
            writeProtectedOperatorSnapshot(cloudOutcome.user);
            setOperatorUser((prev) => {
              const merged: SafeManagedUser = {
                ...cloudOutcome.user,
                cardsCount: prev?.cardsCount,
              };
              writeCachedOperatorUser(merged);
              return merged;
            });
            return { ok: true };
          }
          if (cloudOutcome.code !== 'NOT_FOUND') {
            if (cloudOutcome.code === 'ACCOUNT_BLOCKED') {
              writeCachedOperatorUser(null);
              setOperatorBlockReason('ACCOUNT_BLOCKED');
            } else if (cloudOutcome.code === 'GAME_LOCKED') {
              setAccessStatus((prev) => ({ ...prev, globalLocked: true }));
            }
            if (cloudOutcome.user) {
              writeProtectedOperatorSnapshot(cloudOutcome.user);
              setOperatorUser(cloudOutcome.user);
              writeCachedOperatorUser(cloudOutcome.user);
            }
            return { ok: false, error: cloudOutcome.error || 'Cannot start game.' };
          }
        } catch {
          return {
            ok: false,
            error:
              'Could not charge balance in Cloud Database. Make sure your Google account is assigned to this operator.',
          };
        }
      }

      const activeToken = operatorTokenRef.current ?? readRememberedOperatorToken();
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      };
      if (activeToken) {
        headers.Authorization = `Bearer ${activeToken}`;
      }

      const res = await fetch('/api/operator/start-round', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify(params),
      });
      const data = (await res.json().catch(() => ({}))) as {
        user?: SafeManagedUser;
        code?: string;
        error?: string;
      };

      if (!res.ok) {
        if (res.status === 401) {
          if (cloudSessionActiveRef.current) {
            return { ok: false, error: 'Cloud session check needed. Refresh and try again.' };
          }
          operatorTokenRef.current = null;
          setOperatorToken(null);
          writeRememberedOperatorToken(null);
          writeCachedOperatorUser(null);
          setOperatorUser(null);
        } else if (data.code === 'ACCOUNT_BLOCKED') {
          writeCachedOperatorUser(null);
          setOperatorBlockReason('ACCOUNT_BLOCKED');
        } else if (data.code === 'GAME_LOCKED') {
          setAccessStatus((prev) => ({ ...prev, globalLocked: true }));
        }
        if (data.user) {
          const isWiped = isBlankWipedUser(data.user);
          const protectedSnap = isWiped ? readProtectedOperatorSnapshot(data.user.username) : null;
          if (protectedSnap && data.code === 'INSUFFICIENT_BALANCE') {
            return {
              ok: false,
              error:
                'Local server reset detected. Click Cloud Sync (Google) in the top bar to use your saved permanent balance.',
            };
          }
          const safeUser = protectAgainstWipedUser(data.user);
          setOperatorUser(safeUser);
          writeCachedOperatorUser(safeUser);
        }
        return { ok: false, error: data.error || 'Cannot start game.' };
      }

      if (data.user) {
        const safeUser = protectAgainstWipedUser(data.user);
        setOperatorUser(safeUser);
        writeCachedOperatorUser(safeUser);
      }
      return { ok: true };
    },
    []
  );

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-white text-slate-900 flex items-center justify-center p-6">
        <div className="text-sm font-medium text-slate-500">Loading SKY1...</div>
      </div>
    );
  }

  // Global lock screen controlled remotely by Account Manager
  if (accessStatus.globalLocked) {
    return (
      <div className="min-h-screen bg-white text-slate-900 flex items-center justify-center p-6">
        <div className="w-full max-w-sm bg-white border border-slate-200 rounded-2xl p-7 text-center space-y-5 shadow-sm">
          <div className="w-12 h-12 rounded-full bg-amber-50 text-amber-600 mx-auto flex items-center justify-center">
            <Lock className="w-6 h-6" />
          </div>
          <div className="space-y-1.5">
            <h1 className="font-display text-2xl font-extrabold tracking-tight text-slate-900">
              SKY1 Paused
            </h1>
            <p className="text-sm text-slate-600">
              {accessStatus.notice || 'Game access is currently paused by your manager.'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void refreshAccessAndOperator()}
            className="w-full min-h-[46px] px-5 py-2.5 rounded-xl bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-sm font-bold flex items-center justify-center gap-2 transition-colors cursor-pointer"
          >
            <RefreshCw className="w-4 h-4" />
            <span>Check Status</span>
          </button>
        </div>
      </div>
    );
  }

  // Account blocked screen controlled remotely by Account Manager
  if (operatorBlockReason === 'ACCOUNT_BLOCKED') {
    return (
      <div className="min-h-screen bg-white text-slate-900 flex items-center justify-center p-6">
        <div className="w-full max-w-sm bg-white border border-slate-200 rounded-2xl p-7 text-center space-y-5 shadow-sm">
          <div className="w-12 h-12 rounded-full bg-red-50 text-red-600 mx-auto flex items-center justify-center">
            <Ban className="w-6 h-6" />
          </div>
          <div className="space-y-1.5">
            <h1 className="font-display text-2xl font-extrabold tracking-tight text-slate-900">
              Account Blocked
            </h1>
            <p className="text-sm text-slate-600">
              {operatorUser?.username ? `${operatorUser.username} is currently blocked. ` : ''}
              Wait for permission from the Account Manager to continue.
            </p>
          </div>
          <div className="space-y-2.5">
            <button
              type="button"
              onClick={() => void refreshAccessAndOperator()}
              className="w-full min-h-[46px] px-5 py-2.5 rounded-xl bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-sm font-bold flex items-center justify-center gap-2 transition-colors cursor-pointer"
            >
              <RefreshCw className="w-4 h-4" />
              <span>Check Permission</span>
            </button>
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="w-full min-h-[42px] px-5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-sm font-semibold transition-colors cursor-pointer"
            >
              Sign In With Another Account
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Operator login screen: ALWAYS required unless user already has an active saved session
  if (!operatorUser) {
    return (
      <div className="min-h-screen bg-white text-slate-900 flex items-center justify-center p-6">
        <div className="w-full max-w-sm bg-white border border-slate-200 rounded-2xl p-7 space-y-5 shadow-sm">
          <div className="text-center space-y-1.5">
            <h1 className="font-display text-3xl font-extrabold tracking-tight text-slate-900">
              SKY1
            </h1>
            <p className="text-sm text-slate-500">Sign in with your account credentials</p>
          </div>

          <form onSubmit={handleOperatorLogin} className="space-y-3.5">
            <div className="space-y-1">
              <label htmlFor="op-username" className="block text-xs font-semibold text-slate-700">
                Username
              </label>
              <input
                id="op-username"
                name="username"
                type="text"
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                required
                autoFocus
                value={loginUsername}
                onChange={(e) => {
                  setLoginUsername(e.target.value);
                  if (loginError) setLoginError(null);
                }}
                placeholder="Enter username"
                className="w-full min-h-[44px] px-3.5 py-2 rounded-xl border border-slate-300 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="op-password" className="block text-xs font-semibold text-slate-700">
                Password
              </label>
              <div className="relative">
                <input
                  id="op-password"
                  name="password"
                  type={showLoginPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  required
                  value={loginPassword}
                  onChange={(e) => {
                    setLoginPassword(e.target.value);
                    if (loginError) setLoginError(null);
                  }}
                  placeholder="Enter password"
                  className="w-full min-h-[44px] pl-3.5 pr-10 py-2 rounded-xl border border-slate-300 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
                <button
                  type="button"
                  onClick={() => setShowLoginPassword((prev) => !prev)}
                  aria-label={showLoginPassword ? 'Hide password' : 'Show password'}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  {showLoginPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <label className="flex items-center gap-2.5 text-xs text-slate-600 cursor-pointer select-none pt-0.5">
              <input
                type="checkbox"
                checked={rememberLogin}
                onChange={(e) => setRememberLogin(e.target.checked)}
                className="w-4 h-4 rounded border-slate-300 text-[#2563eb] focus:ring-blue-500 cursor-pointer"
              />
              <span>Save login on this device</span>
            </label>

            {loginError && (
              <div
                role="alert"
                className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs font-semibold text-red-700"
              >
                {loginError}
              </div>
            )}

            <button
              type="submit"
              disabled={loginSubmitting}
              className="w-full min-h-[46px] px-5 py-2.5 rounded-xl bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-60 text-white text-sm font-bold flex items-center justify-center gap-2 transition-colors cursor-pointer"
            >
              <LogIn className="w-4 h-4" />
              <span>{loginSubmitting ? 'Signing In...' : 'Sign In'}</span>
            </button>
          </form>

          <div className="pt-2 border-t border-slate-100 space-y-2.5">
            {isCloudConnected ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-[#2563eb] truncate">
                    <Cloud className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">{firebaseUser?.email}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleDisconnectCloud()}
                    className="text-[11px] font-semibold text-slate-500 hover:text-red-600 shrink-0 cursor-pointer"
                  >
                    Sign Out
                  </button>
                </div>

                {cloudOperators.length > 0 ? (
                  <div className="space-y-1.5">
                    {cloudOperators.map((op) => (
                      <button
                        key={op.username}
                        type="button"
                        onClick={() => handleSelectCloudOperator(op)}
                        className="w-full min-h-[42px] px-3.5 py-2 rounded-xl bg-blue-50 hover:bg-blue-100 border border-blue-200 text-left flex items-center justify-between gap-2 transition-colors cursor-pointer"
                      >
                        <div className="min-w-0">
                          <div className="text-sm font-bold text-slate-900 truncate">
                            {op.username}
                          </div>
                          {op.displayName !== op.username && (
                            <div className="text-[11px] text-slate-600 truncate">
                              {op.displayName}
                            </div>
                          )}
                        </div>
                        <span className="text-xs font-bold text-[#2563eb] shrink-0">
                          Open
                        </span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="text-[11px] text-slate-500 text-center">
                    No cloud accounts assigned to this Google email yet.
                  </p>
                )}
              </div>
            ) : (
              <button
                type="button"
                disabled={cloudConnecting}
                onClick={() => void handleConnectCloud()}
                className="w-full min-h-[44px] px-4 py-2 rounded-xl bg-white border border-slate-300 hover:bg-slate-50 disabled:opacity-60 text-slate-800 text-xs font-bold flex items-center justify-center gap-2 transition-colors cursor-pointer"
              >
                <Cloud className="w-4 h-4 text-[#2563eb]" />
                <span>
                  {cloudConnecting ? 'Connecting Google...' : 'Sign in with Google (Cloud Sync)'}
                </span>
              </button>
            )}

            {cloudError && (
              <p className="text-[11px] font-medium text-red-600 text-center">{cloudError}</p>
            )}
          </div>

          <div className="pt-1 border-t border-slate-100">
            <PWAInstallButton variant="card" />
          </div>

          {!accessStatus.accountsRequired && !isCloudConnected && (
            <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-[11px] font-medium text-amber-800 text-center">
              No operator accounts created on this server yet. Create your username and password in Account Manager first.
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <AuthenticatedBingoWorkspace
      key={operatorUser.id}
      operatorUser={operatorUser}
      operatorToken={operatorToken}
      isCloudConnected={isCloudConnected}
      firebaseUserEmail={firebaseUser?.email ?? null}
      onConnectCloud={handleConnectCloud}
      onDisconnectCloud={handleDisconnectCloud}
      onRefreshSession={refreshAccessAndOperator}
      onAuthorizeRoundStart={handleAuthorizeRoundStart}
      onLogout={handleLogout}
    />
  );
}

export default function App() {
  return (
    <>
      {isStandaloneManagerRoute() ? (
        <AccountManagerApp />
      ) : isStandaloneCardsRoute() ? (
        <CardsPlayerApp />
      ) : (
        <BingoGameApp />
      )}
      <OfflineIndicator />
    </>
  );
}
