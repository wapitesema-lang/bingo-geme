import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  GLOBAL_SETTINGS_KEY,
  MAX_HISTORY_ENTRIES,
  MAX_TRANSACTIONS,
  addDeletedCardIds,
  adjustManagedUserBalanceTx,
  allocateUniqueUserId,
  chargeOperatorRoundTx,
  countManagedUsers,
  createManagerAuthIfAbsent,
  deleteCartelaTx,
  deleteManagedUser,
  ensureUniqueDisplayUserId,
  getAppSecret,
  getCartelaCountsByUsername,
  getCartelasMeta,
  getDailyLedgerMap,
  getGameControl,
  getManagedUserById,
  getManagedUserByUsername,
  getManagerAuth,
  getOrCreateAppSecret,
  getSettingsBatch,
  getUserSettings,
  insertManagedUserIfAbsent,
  listAllGameHistory,
  listCartelas,
  listDeletedCardIds,
  listGameHistory,
  listManagedUsers,
  listTransactions,
  mergeUserSettings,
  saveCartelasMeta,
  saveGameControl,
  setAppSecret,
  syncCartelasTx,
  touchManagedUserLastActive,
  updateGameHistoryEntry,
  updateManagerAuthPassword,
  updateManagedUserPassword,
  updateManagedUserStatus,
  upsertCartelaTx,
  upsertCartelasBulk,
  upsertDailyLedgerMonotonicBulk,
  upsertGameHistoryBulk,
  upsertManagedUserForRestore,
  upsertTransactionsBulk,
  type StoreAccountTransaction,
  type StoreCartela,
  type StoreDailyLedgerMap,
  type StoreDailyLedgerRecord,
  type StoreGameControl,
  type StoreGameHistoryEntry,
  type StoreManagedUser,
  type StoreManagerAuth,
  type StoreSettings,
} from './src/db/bingoStore.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(__dirname, 'data');
const USER_DATA_ROOT = path.resolve(DATA_DIR, 'user-data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SKY_SEED_CARTELAS_FILE = path.resolve(__dirname, 'sky-cartelas-seed.json');

const MAX_DELETED_TOMBSTONES = 5000;
const OPERATOR_COOKIE_NAME = 'sky1_op_session';
let sessionSecret = process.env.SESSION_SECRET?.trim() || '';
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
const SKY_SEED_VERSION = 8;
const SKY_SEED_SECRET_KEY = 'sky_seed_v8_done';
const SESSION_SECRET_KEY = 'session_secret';

type ManagerAuthRecord = StoreManagerAuth;
type PersistedManagedUser = StoreManagedUser;
type PersistedAccountTransaction = StoreAccountTransaction;
type PersistedGameControl = StoreGameControl;
type PersistedCartela = StoreCartela;
type PersistedGameHistoryEntry = StoreGameHistoryEntry;
type PersistedDailyLedgerRecord = StoreDailyLedgerRecord;
type PersistedDailyLedgerMap = StoreDailyLedgerMap;
type PersistedSettings = StoreSettings;

interface TokenPayload {
  role: 'manager' | 'operator';
  userId?: string;
  username?: string;
  iat: number;
  exp: number;
}

function isValidCartela(input: unknown): input is PersistedCartela {
  if (!input || typeof input !== 'object') return false;
  const obj = input as Record<string, unknown>;
  if (typeof obj.id !== 'string' || !obj.id.trim() || obj.id.length > 120) return false;
  if (
    typeof obj.cardNumber !== 'number' ||
    !Number.isInteger(obj.cardNumber) ||
    obj.cardNumber <= 0 ||
    obj.cardNumber > 1000000
  ) {
    return false;
  }
  if (!Array.isArray(obj.columns) || obj.columns.length !== 5) return false;
  for (const col of obj.columns) {
    if (
      !Array.isArray(col) ||
      col.length !== 5 ||
      col.some((n) => typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 75)
    ) {
      return false;
    }
  }
  return typeof obj.createdAt === 'string' && obj.createdAt.length <= 80;
}

function isValidHistoryEntry(input: unknown): input is PersistedGameHistoryEntry {
  if (!input || typeof input !== 'object') return false;
  const obj = input as Record<string, unknown>;
  if (typeof obj.id !== 'string' || !obj.id.trim() || obj.id.length > 120) return false;
  if (typeof obj.playedAt !== 'string' || Number.isNaN(Date.parse(obj.playedAt))) return false;
  if (
    typeof obj.cartelaCount !== 'number' ||
    !Number.isInteger(obj.cartelaCount) ||
    obj.cartelaCount < 0 ||
    obj.cartelaCount > 10000
  ) {
    return false;
  }
  if (
    typeof obj.stakeAmount !== 'number' ||
    !Number.isFinite(obj.stakeAmount) ||
    obj.stakeAmount < 0 ||
    obj.stakeAmount > 1000000
  ) {
    return false;
  }
  if (
    typeof obj.commissionPercent !== 'number' ||
    !Number.isFinite(obj.commissionPercent) ||
    obj.commissionPercent < 0 ||
    obj.commissionPercent > 100
  ) {
    return false;
  }
  if (
    typeof obj.calledCount !== 'number' ||
    !Number.isInteger(obj.calledCount) ||
    obj.calledCount < 0 ||
    obj.calledCount > 75
  ) {
    return false;
  }
  if (
    obj.winnerCardNumber !== null &&
    (typeof obj.winnerCardNumber !== 'number' ||
      !Number.isInteger(obj.winnerCardNumber) ||
      obj.winnerCardNumber <= 0)
  ) {
    return false;
  }
  return true;
}

function sanitizeSettingsPatch(input: unknown): PersistedSettings {
  if (!input || typeof input !== 'object') return {};
  const obj = input as Record<string, unknown>;
  const out: PersistedSettings = {};

  if (typeof obj.brandName === 'string' && obj.brandName.trim().length > 0 && obj.brandName.length <= 40) {
    out.brandName = obj.brandName.trim();
  }
  if (typeof obj.userId === 'string' && /^[a-zA-Z0-9_-]{3,80}$/i.test(obj.userId)) {
    out.userId = obj.userId;
  }
  if (
    typeof obj.commissionPercent === 'number' &&
    Number.isFinite(obj.commissionPercent) &&
    obj.commissionPercent >= 0 &&
    obj.commissionPercent <= 100
  ) {
    out.commissionPercent = obj.commissionPercent;
  }
  if (
    typeof obj.stakeAmount === 'number' &&
    Number.isFinite(obj.stakeAmount) &&
    obj.stakeAmount >= 0 &&
    obj.stakeAmount <= 1000000
  ) {
    out.stakeAmount = obj.stakeAmount;
  }
  if (typeof obj.autoCallEnabled === 'boolean') out.autoCallEnabled = obj.autoCallEnabled;
  if (
    typeof obj.callIntervalSeconds === 'number' &&
    Number.isFinite(obj.callIntervalSeconds) &&
    obj.callIntervalSeconds >= 1 &&
    obj.callIntervalSeconds <= 60
  ) {
    out.callIntervalSeconds = obj.callIntervalSeconds;
  }
  if (typeof obj.soundEnabled === 'boolean') out.soundEnabled = obj.soundEnabled;
  if (typeof obj.realtimeCollection === 'boolean') out.realtimeCollection = obj.realtimeCollection;
  if (typeof obj.rememberSelection === 'boolean') out.rememberSelection = obj.rememberSelection;
  if (typeof obj.hideWinAmount === 'boolean') out.hideWinAmount = obj.hideWinAmount;
  if (typeof obj.winnerType === 'string' && obj.winnerType.length > 0 && obj.winnerType.length <= 40) {
    out.winnerType = obj.winnerType;
  }
  if (obj.cartelaOption === 'Cartela Card' || obj.cartelaOption === 'Print Ticket') {
    out.cartelaOption = obj.cartelaOption;
  }
  if (typeof obj.showBonusNumberInput === 'boolean') out.showBonusNumberInput = obj.showBonusNumberInput;
  if (typeof obj.evenOddPlay === 'boolean') out.evenOddPlay = obj.evenOddPlay;
  if (obj.theme === 'Classic White' || obj.theme === 'Black' || obj.theme === 'Keno') {
    out.theme = obj.theme;
  }

  return out;
}

async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function resolveUserDataFile(userId: string, filename: string): string {
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(userId)) {
    throw new Error('Invalid user namespace.');
  }
  const userDir = path.resolve(USER_DATA_ROOT, userId);
  if (!userDir.startsWith(USER_DATA_ROOT + path.sep)) {
    throw new Error('User directory escaped confinement.');
  }
  const targetFile = path.resolve(userDir, filename);
  if (!targetFile.startsWith(userDir + path.sep)) {
    throw new Error('Target file escaped confinement.');
  }
  return targetFile;
}

async function readCartelasSeedFromDisk(filePath: string): Promise<PersistedCartela[]> {
  const parsed = await readJsonFile<unknown>(filePath, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(isValidCartela);
}

function isValidDateKey(key: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(key);
}

function sanitizeDailyLedgerRecord(raw: unknown, fallbackKey?: string): PersistedDailyLedgerRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const dateKey = typeof obj.dateKey === 'string' ? obj.dateKey : fallbackKey;
  if (!dateKey || !isValidDateKey(dateKey)) return null;
  const games = Number(obj.games);
  const playersBet = Number(obj.playersBet);
  const playersWon = Number(obj.playersWon);
  const houseProfit = Number(obj.houseProfit);
  if (
    !Number.isFinite(games) ||
    games < 0 ||
    !Number.isFinite(playersBet) ||
    playersBet < 0 ||
    !Number.isFinite(playersWon) ||
    playersWon < 0 ||
    !Number.isFinite(houseProfit) ||
    houseProfit < 0
  ) {
    return null;
  }
  return {
    dateKey,
    games: Math.floor(games),
    playersBet: roundBirr(playersBet),
    playersWon: roundBirr(playersWon),
    houseProfit: roundBirr(houseProfit),
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : undefined,
  };
}

function sanitizeDailyLedgerMap(raw: unknown): PersistedDailyLedgerMap {
  if (!raw || typeof raw !== 'object') return {};
  const out: PersistedDailyLedgerMap = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    const rec = sanitizeDailyLedgerRecord(val, key);
    if (rec && rec.games > 0) {
      out[rec.dateKey] = rec;
    }
  }
  return out;
}

function mergeServerHistoryLists(...lists: PersistedGameHistoryEntry[][]): PersistedGameHistoryEntry[] {
  const byId = new Map<string, PersistedGameHistoryEntry>();
  for (const list of lists) {
    for (const entry of list) {
      if (!isValidHistoryEntry(entry)) continue;
      const existing = byId.get(entry.id);
      if (!existing) {
        byId.set(entry.id, entry);
      } else {
        byId.set(entry.id, {
          ...existing,
          calledCount: Math.max(existing.calledCount ?? 0, entry.calledCount ?? 0),
          winnerCardNumber:
            existing.winnerCardNumber !== null && existing.winnerCardNumber !== undefined
              ? existing.winnerCardNumber
              : entry.winnerCardNumber,
          username: existing.username || entry.username,
          operatorUserId: existing.operatorUserId || entry.operatorUserId,
        });
      }
    }
  }
  return Array.from(byId.values())
    .sort((a, b) => Date.parse(b.playedAt) - Date.parse(a.playedAt))
    .slice(0, MAX_HISTORY_ENTRIES);
}

function computeServerDailyLedger(history: PersistedGameHistoryEntry[]): PersistedDailyLedgerMap {
  const out: PersistedDailyLedgerMap = {};
  for (const entry of history) {
    const d = new Date(entry.playedAt);
    if (Number.isNaN(d.getTime())) continue;
    const dateKey = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
      d.getUTCDate()
    ).padStart(2, '0')}`;
    const bet = roundBirr(entry.cartelaCount * entry.stakeAmount);
    const house = roundBirr(bet * (entry.commissionPercent / 100));
    const won = Math.max(0, roundBirr(bet - house));
    const prev = out[dateKey] ?? {
      dateKey,
      games: 0,
      playersBet: 0,
      playersWon: 0,
      houseProfit: 0,
      updatedAt: entry.playedAt,
    };
    out[dateKey] = {
      dateKey,
      games: prev.games + 1,
      playersBet: roundBirr(prev.playersBet + bet),
      playersWon: roundBirr(prev.playersWon + won),
      houseProfit: roundBirr(prev.houseProfit + house),
      updatedAt:
        !prev.updatedAt || Date.parse(entry.playedAt) >= Date.parse(prev.updatedAt)
          ? entry.playedAt
          : prev.updatedAt,
    };
  }
  return out;
}

function mergeServerDailyLedgers(...ledgers: PersistedDailyLedgerMap[]): PersistedDailyLedgerMap {
  const merged: PersistedDailyLedgerMap = {};
  for (const ledger of ledgers) {
    for (const [k, rawRec] of Object.entries(ledger || {})) {
      const rec = sanitizeDailyLedgerRecord(rawRec, k);
      if (!rec || rec.games <= 0) continue;
      const existing = merged[rec.dateKey];
      if (!existing) {
        merged[rec.dateKey] = rec;
      } else {
        merged[rec.dateKey] = {
          dateKey: rec.dateKey,
          games: Math.max(existing.games, rec.games),
          playersBet: Math.max(existing.playersBet, rec.playersBet),
          playersWon: Math.max(existing.playersWon, rec.playersWon),
          houseProfit: Math.max(existing.houseProfit, rec.houseProfit),
          updatedAt:
            existing.updatedAt && rec.updatedAt
              ? Date.parse(rec.updatedAt) >= Date.parse(existing.updatedAt)
                ? rec.updatedAt
                : existing.updatedAt
              : rec.updatedAt || existing.updatedAt,
        };
      }
    }
  }
  return merged;
}

async function readAndMergeUserLedgerFromDb(
  username: string
): Promise<{ history: PersistedGameHistoryEntry[]; dailyLedger: PersistedDailyLedgerMap }> {
  const [history, storedLedger] = await Promise.all([
    listGameHistory(username, MAX_HISTORY_ENTRIES),
    getDailyLedgerMap(username),
  ]);
  const dailyLedger =
    Object.keys(storedLedger).length > 0 ? storedLedger : computeServerDailyLedger(history);
  return { history, dailyLedger };
}

function roundBirr(val: number): number {
  return Math.round(val * 100) / 100;
}

function hashPassword(password: string, salt?: string): { hash: string; salt: string } {
  const finalSalt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, finalSalt, 64).toString('hex');
  return { hash, salt: finalSalt };
}

function verifyScryptPassword(password: string, expectedHash: string, salt: string): boolean {
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function signSessionToken(payload: Omit<TokenPayload, 'iat' | 'exp'>): string {
  const now = Date.now();
  const fullPayload: TokenPayload = {
    ...payload,
    iat: now,
    exp: now + SESSION_TTL_MS,
  };
  const body = Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', sessionSecret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifySessionToken(token: string | undefined): TokenPayload | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig) return null;
  const expectedSig = crypto.createHmac('sha256', sessionSecret).update(body).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TokenPayload;
    if (!parsed || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) {
      return null;
    }
    if (parsed.role !== 'manager' && parsed.role !== 'operator') return null;
    return parsed;
  } catch {
    return null;
  }
}

function extractBearerToken(req: express.Request): string | undefined {
  const auth = req.headers.authorization;
  if (!auth || typeof auth !== 'string') return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match ? match[1] : undefined;
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader || typeof cookieHeader !== 'string') return {};
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

function isHttpsRequest(req: express.Request): boolean {
  const proto = req.headers['x-forwarded-proto'];
  const protoStr = Array.isArray(proto) ? proto[0] : proto;
  return Boolean(req.secure || (typeof protoStr === 'string' && protoStr.split(',')[0].trim() === 'https'));
}

function setOperatorSessionCookie(req: express.Request, res: express.Response, token: string): void {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  const attrs = isHttpsRequest(req)
    ? 'HttpOnly; Secure; SameSite=None; Partitioned'
    : 'HttpOnly; SameSite=Lax';
  res.append(
    'Set-Cookie',
    `${OPERATOR_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAgeSec}; ${attrs}`
  );
}

function clearOperatorSessionCookie(req: express.Request, res: express.Response): void {
  const attrs = isHttpsRequest(req)
    ? 'HttpOnly; Secure; SameSite=None; Partitioned'
    : 'HttpOnly; SameSite=Lax';
  res.append(
    'Set-Cookie',
    `${OPERATOR_COOKIE_NAME}=; Path=/; Max-Age=0; ${attrs}`
  );
}

function verifyCookieMutationCsrf(req: express.Request): boolean {
  const customHeader = req.headers['x-requested-with'];
  if (typeof customHeader === 'string' && customHeader.toLowerCase() === 'xmlhttprequest') {
    return true;
  }
  const origin = req.headers.origin;
  const expectedHost = (req.headers['x-forwarded-host'] || req.headers.host || '')
    .toString()
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (typeof origin === 'string' && expectedHost) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      return originHost === expectedHost;
    } catch {
      return false;
    }
  }
  return false;
}

function extractOperatorAuthToken(req: express.Request): {
  token: string | undefined;
  viaCookie: boolean;
  csrfValid: boolean;
} {
  const bearer = extractBearerToken(req);
  if (bearer) {
    return { token: bearer, viaCookie: false, csrfValid: true };
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[OPERATOR_COOKIE_NAME];
  if (!cookieToken) {
    return { token: undefined, viaCookie: false, csrfValid: true };
  }
  const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase());
  const csrfValid = !isMutation || verifyCookieMutationCsrf(req);
  return { token: cookieToken, viaCookie: true, csrfValid };
}

function sanitizeUserForClient(user: PersistedManagedUser) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    balance: roundBirr(user.balance),
    status: user.status,
    totalCredited: roundBirr(user.totalCredited),
    totalDeducted: roundBirr(user.totalDeducted),
    totalGameFees: roundBirr(user.totalGameFees),
    totalBetHandled: roundBirr(user.totalBetHandled),
    gamesCount: user.gamesCount,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    lastActiveAt: user.lastActiveAt,
  };
}

interface OperatorAuthedRequest extends express.Request {
  operatorUser?: PersistedManagedUser;
}

let lazyInitPromise: Promise<void> | null = null;

async function ensureSessionSecret(): Promise<string> {
  if (sessionSecret) return sessionSecret;
  const candidate = crypto.randomBytes(32).toString('hex');
  sessionSecret = await getOrCreateAppSecret(SESSION_SECRET_KEY, candidate);
  return sessionSecret;
}

async function migrateLegacyLocalUserIfPresent(user: PersistedManagedUser): Promise<void> {
  try {
    const [existingCartelas, existingHistory, existingSettings] = await Promise.all([
      listCartelas(user.username),
      listGameHistory(user.username, 1),
      getUserSettings(user.username),
    ]);

    if (existingCartelas.length === 0) {
      const diskCartelas = await readCartelasSeedFromDisk(
        resolveUserDataFile(user.id, 'cartelas.json')
      );
      if (diskCartelas.length > 0) {
        await upsertCartelasBulk(user.username, diskCartelas);
        await saveCartelasMeta(user.username, { initialized: true });
      }
    }

    if (existingHistory.length === 0) {
      const diskHistoryRaw = await readJsonFile<unknown>(
        resolveUserDataFile(user.id, 'history.json'),
        []
      );
      if (Array.isArray(diskHistoryRaw)) {
        const validHistory = diskHistoryRaw.filter(isValidHistoryEntry).map((e) => ({
          ...e,
          username: user.username,
          operatorUserId: user.id,
        }));
        if (validHistory.length > 0) {
          await upsertGameHistoryBulk(user.username, validHistory);
        }
      }
      const diskLedgerRaw = await readJsonFile<unknown>(
        resolveUserDataFile(user.id, 'daily-ledger.json'),
        {}
      );
      const validLedger = Object.values(sanitizeDailyLedgerMap(diskLedgerRaw));
      if (validLedger.length > 0) {
        await upsertDailyLedgerMonotonicBulk(user.username, validLedger);
      }
    }

    if (!existingSettings) {
      const diskSettings = sanitizeSettingsPatch(
        await readJsonFile<unknown>(resolveUserDataFile(user.id, 'settings.json'), null)
      );
      if (Object.keys(diskSettings).length > 0) {
        await mergeUserSettings(user.username, diskSettings);
      }
    }
  } catch {
    // Non-fatal: continue even if legacy local files do not exist
  }
}

async function ensureDefaultSkyAccountSeed(): Promise<void> {
  const alreadyDone = await getAppSecret(SKY_SEED_SECRET_KEY);
  if (alreadyDone === 'true') return;

  // One-shot import of any existing legacy local users without overwriting DB balances
  const legacyUsersRaw = await readJsonFile<unknown>(USERS_FILE, []);
  if (Array.isArray(legacyUsersRaw)) {
    for (const raw of legacyUsersRaw) {
      if (
        raw &&
        typeof raw === 'object' &&
        typeof (raw as PersistedManagedUser).id === 'string' &&
        typeof (raw as PersistedManagedUser).username === 'string' &&
        typeof (raw as PersistedManagedUser).passwordHash === 'string' &&
        typeof (raw as PersistedManagedUser).passwordSalt === 'string'
      ) {
        const u = raw as PersistedManagedUser;
        await insertManagedUserIfAbsent(u);
        await migrateLegacyLocalUserIfPresent(u);
      }
    }
  }

  // Ensure default sky account exists once
  let skyUser = await getManagedUserByUsername('sky');
  if (!skyUser) {
    const now = new Date().toISOString();
    const { hash, salt } = hashPassword('11223333');
    const created = await insertManagedUserIfAbsent({
      id: 'usr-sky',
      username: 'sky',
      displayName: 'Sky',
      passwordHash: hash,
      passwordSalt: salt,
      balance: 0,
      status: 'active',
      totalCredited: 0,
      totalDeducted: 0,
      totalGameFees: 0,
      totalBetHandled: 0,
      gamesCount: 0,
      createdAt: now,
      updatedAt: now,
      lastActiveAt: null,
    });
    skyUser = created.user ?? (await getManagedUserByUsername('sky'));
  }

  // Seed cards 001-800 into sky only once per seed version, respecting deleted tombstones
  if (skyUser) {
    const meta = await getCartelasMeta(skyUser.username);
    if (!meta || meta.seedVersion < SKY_SEED_VERSION) {
      const [existingCartelas, deletedIds, seedCartelas] = await Promise.all([
        listCartelas(skyUser.username),
        listDeletedCardIds(skyUser.username),
        readCartelasSeedFromDisk(SKY_SEED_CARTELAS_FILE),
      ]);

      const deletedSet = new Set(deletedIds);
      const existingIds = new Set(existingCartelas.map((c) => c.id));
      const existingNumbers = new Set(existingCartelas.map((c) => c.cardNumber));

      const additions = seedCartelas.filter(
        (card) =>
          !deletedSet.has(card.id) &&
          !existingIds.has(card.id) &&
          !existingNumbers.has(card.cardNumber)
      );

      if (additions.length > 0) {
        await upsertCartelasBulk(skyUser.username, additions);
      }
      await saveCartelasMeta(skyUser.username, {
        initialized: true,
        seedVersion: SKY_SEED_VERSION,
      });
    }
  }

  await setAppSecret(SKY_SEED_SECRET_KEY, 'true');
}

async function ensureDatabaseReady(): Promise<void> {
  if (!lazyInitPromise) {
    lazyInitPromise = (async () => {
      await ensureSessionSecret();
      await ensureDefaultSkyAccountSeed();
    })().catch((err) => {
      lazyInitPromise = null;
      throw err;
    });
  }
  return lazyInitPromise;
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.set('etag', false);
  app.use(express.json({ limit: '1mb' }));

  // Prevent browser or proxy caching on all state API endpoints and lazily initialize Cloud SQL
  app.use('/api', async (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
    try {
      await ensureDatabaseReady();
      next();
    } catch {
      res.status(503).json({ error: 'Database service temporarily unavailable.' });
    }
  });

  const requireOperatorAuth: express.RequestHandler = async (req, res, next) => {
    const { token, csrfValid } = extractOperatorAuthToken(req);
    if (!csrfValid) {
      res.status(403).json({ error: 'Cross-site request rejected.' });
      return;
    }
    const payload = verifySessionToken(token);
    if (!payload || payload.role !== 'operator' || !payload.userId) {
      res.status(401).json({ error: 'Operator authentication required.' });
      return;
    }

    try {
      const user = await getManagedUserById(payload.userId);
      if (!user) {
        res.status(401).json({ error: 'Account no longer exists.' });
        return;
      }
      if (user.status === 'blocked') {
        res.status(403).json({
          error: 'Your account has been blocked by the Account Manager.',
          code: 'ACCOUNT_BLOCKED',
        });
        return;
      }

      (req as OperatorAuthedRequest).operatorUser = user;
      next();
    } catch {
      res.status(500).json({ error: 'Failed to verify operator session.' });
    }
  };

  app.get('/api/cartelas', requireOperatorAuth, async (req, res) => {
    const operatorUser = (req as OperatorAuthedRequest).operatorUser!;
    try {
      const [cartelas, deletedIds, meta] = await Promise.all([
        listCartelas(operatorUser.username),
        listDeletedCardIds(operatorUser.username),
        getCartelasMeta(operatorUser.username),
      ]);
      const initialized = Boolean(meta?.initialized || cartelas.length > 0 || deletedIds.length > 0);
      res.json({ cartelas, deletedIds, initialized });
    } catch {
      res.status(500).json({ error: 'Failed to load saved cartelas.' });
    }
  });

  app.post('/api/cartelas', requireOperatorAuth, async (req, res) => {
    if (!isValidCartela(req.body)) {
      res.status(400).json({ error: 'Invalid cartela payload.' });
      return;
    }

    const operatorUser = (req as OperatorAuthedRequest).operatorUser!;
    try {
      const outcome = await upsertCartelaTx(operatorUser.username, req.body);
      if (outcome.status === 409) {
        res.status(409).json({ error: outcome.error, cartelas: outcome.cartelas });
        return;
      }
      res.json({ cartela: outcome.cartela, cartelas: outcome.cartelas });
    } catch {
      res.status(500).json({ error: 'Failed to save cartela.' });
    }
  });

  app.post('/api/cartelas/sync', requireOperatorAuth, async (req, res) => {
    const operatorUser = (req as OperatorAuthedRequest).operatorUser!;
    const incomingList = Array.isArray(req.body?.cartelas)
      ? req.body.cartelas.filter(isValidCartela)
      : [];

    try {
      const merged = await syncCartelasTx(operatorUser.username, incomingList);
      res.json({ cartelas: merged });
    } catch {
      res.status(500).json({ error: 'Failed to sync cartelas.' });
    }
  });

  app.delete('/api/cartelas/:id', requireOperatorAuth, async (req, res) => {
    const targetId = req.params.id;
    if (!targetId || targetId.length > 120) {
      res.status(400).json({ error: 'Invalid cartela ID.' });
      return;
    }

    const operatorUser = (req as OperatorAuthedRequest).operatorUser!;
    try {
      const updated = await deleteCartelaTx(operatorUser.username, targetId);
      res.json({ deleted: true, cartelas: updated });
    } catch {
      res.status(500).json({ error: 'Failed to delete cartela.' });
    }
  });

  app.get('/api/history', requireOperatorAuth, async (req, res) => {
    const operatorUser = (req as OperatorAuthedRequest).operatorUser!;
    try {
      const result = await readAndMergeUserLedgerFromDb(operatorUser.username);
      res.json(result);
    } catch {
      res.status(500).json({ error: 'Failed to load game history.' });
    }
  });

  app.post('/api/history', requireOperatorAuth, async (req, res) => {
    if (!isValidHistoryEntry(req.body)) {
      res.status(400).json({ error: 'Invalid game history entry.' });
      return;
    }

    const operatorUser = (req as OperatorAuthedRequest).operatorUser!;
    const snapshot = sanitizeDailyLedgerRecord(
      (req.body as unknown as Record<string, unknown>).dailyLedgerSnapshot
    );
    const incoming: PersistedGameHistoryEntry = {
      id: req.body.id,
      playedAt: req.body.playedAt,
      cartelaCount: req.body.cartelaCount,
      stakeAmount: req.body.stakeAmount,
      commissionPercent: req.body.commissionPercent,
      calledCount: req.body.calledCount,
      winnerCardNumber: req.body.winnerCardNumber,
      username: operatorUser.username,
      operatorUserId: operatorUser.id,
    };
    try {
      await upsertGameHistoryBulk(operatorUser.username, [incoming]);
      if (snapshot) {
        await upsertDailyLedgerMonotonicBulk(operatorUser.username, [snapshot]);
      }
      const next = await readAndMergeUserLedgerFromDb(operatorUser.username);
      res.json({ entry: incoming, history: next.history, dailyLedger: next.dailyLedger });
    } catch {
      res.status(500).json({ error: 'Failed to save game history.' });
    }
  });

  app.patch('/api/history/:id', requireOperatorAuth, async (req, res) => {
    const targetId = req.params.id;
    if (!targetId || targetId.length > 120) {
      res.status(400).json({ error: 'Invalid history entry ID.' });
      return;
    }

    const calledCount = req.body?.calledCount;
    const winnerCardNumber = req.body?.winnerCardNumber;

    if (
      calledCount !== undefined &&
      (typeof calledCount !== 'number' || !Number.isInteger(calledCount) || calledCount < 0 || calledCount > 75)
    ) {
      res.status(400).json({ error: 'Invalid calledCount.' });
      return;
    }
    if (
      winnerCardNumber !== undefined &&
      winnerCardNumber !== null &&
      (typeof winnerCardNumber !== 'number' || !Number.isInteger(winnerCardNumber) || winnerCardNumber <= 0)
    ) {
      res.status(400).json({ error: 'Invalid winnerCardNumber.' });
      return;
    }

    const operatorUser = (req as OperatorAuthedRequest).operatorUser!;
    try {
      const updated = await updateGameHistoryEntry(operatorUser.username, targetId, {
        ...(calledCount !== undefined ? { calledCount } : {}),
        ...(winnerCardNumber !== undefined ? { winnerCardNumber } : {}),
      });
      if (!updated) {
        res.status(404).json({ error: 'Game history entry not found.' });
        return;
      }
      res.json({ entry: updated });
    } catch {
      res.status(500).json({ error: 'Failed to update game history.' });
    }
  });

  app.post('/api/history/sync', requireOperatorAuth, async (req, res) => {
    const operatorUser = (req as OperatorAuthedRequest).operatorUser!;
    const incomingList: PersistedGameHistoryEntry[] = Array.isArray(req.body?.history)
      ? req.body.history.filter(isValidHistoryEntry).map((entry: PersistedGameHistoryEntry) => ({
          id: entry.id,
          playedAt: entry.playedAt,
          cartelaCount: entry.cartelaCount,
          stakeAmount: entry.stakeAmount,
          commissionPercent: entry.commissionPercent,
          calledCount: entry.calledCount,
          winnerCardNumber: entry.winnerCardNumber,
          username: operatorUser.username,
          operatorUserId: operatorUser.id,
        }))
      : [];
    const incomingLedger = sanitizeDailyLedgerMap(req.body?.dailyLedger);

    try {
      if (incomingList.length > 0) {
        await upsertGameHistoryBulk(operatorUser.username, incomingList);
      }
      const ledgerRecords = Object.values(incomingLedger);
      if (ledgerRecords.length > 0) {
        await upsertDailyLedgerMonotonicBulk(operatorUser.username, ledgerRecords);
      }
      const merged = await readAndMergeUserLedgerFromDb(operatorUser.username);
      res.json(merged);
    } catch {
      res.status(500).json({ error: 'Failed to sync game history.' });
    }
  });

  app.get('/api/settings', requireOperatorAuth, async (req, res) => {
    const operatorUser = (req as OperatorAuthedRequest).operatorUser!;
    try {
      const [uniqueDisplayId, userSettings, globalDefaults] = await Promise.all([
        ensureUniqueDisplayUserId(operatorUser.username),
        getUserSettings(operatorUser.username),
        getUserSettings(GLOBAL_SETTINGS_KEY),
      ]);
      res.json({
        settings: {
          ...(globalDefaults ?? {}),
          ...(userSettings ?? {}),
          userId: uniqueDisplayId,
        },
        source: 'user' as const,
      });
    } catch {
      res.status(500).json({ error: 'Failed to load settings.' });
    }
  });

  app.put('/api/settings', requireOperatorAuth, async (req, res) => {
    const patch = sanitizeSettingsPatch(req.body);
    delete patch.userId;

    const operatorUser = (req as OperatorAuthedRequest).operatorUser!;
    try {
      const uniqueDisplayId = await ensureUniqueDisplayUserId(operatorUser.username);
      const updated = await mergeUserSettings(operatorUser.username, {
        ...patch,
        userId: uniqueDisplayId,
      });
      res.json({ settings: { ...updated, userId: uniqueDisplayId } });
    } catch {
      res.status(500).json({ error: 'Failed to save settings.' });
    }
  });

  // ============================================================================
  // Standalone Account Manager Auth & User/Balance/Permission Endpoints
  // ============================================================================

  const requireManagerAuth: express.RequestHandler = (req, res, next) => {
    const payload = verifySessionToken(extractBearerToken(req));
    if (!payload || payload.role !== 'manager') {
      res.status(401).json({ error: 'Manager authentication required.' });
      return;
    }
    next();
  };

  app.get('/api/manager/auth/status', async (_req, res) => {
    try {
      const record = await getManagerAuth();
      res.json({ configured: Boolean(record), envManaged: false });
    } catch {
      res.status(500).json({ error: 'Failed to check manager auth status.' });
    }
  });

  app.post('/api/manager/auth/setup', async (req, res) => {
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (password.length < 4 || password.length > 128) {
      res.status(400).json({ error: 'Password must be between 4 and 128 characters.' });
      return;
    }

    try {
      const { hash, salt } = hashPassword(password);
      const record: ManagerAuthRecord = {
        passwordHash: hash,
        passwordSalt: salt,
        createdAt: new Date().toISOString(),
      };
      const created = await createManagerAuthIfAbsent(record);
      if (!created) {
        res.status(409).json({ error: 'Manager password has already been claimed.' });
        return;
      }

      const token = signSessionToken({ role: 'manager', username: 'manager' });
      res.json({ token });
    } catch {
      res.status(500).json({ error: 'Failed to set up manager password.' });
    }
  });

  app.post('/api/manager/auth/login', async (req, res) => {
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password || password.length > 128) {
      res.status(400).json({ error: 'Password is required.' });
      return;
    }

    try {
      const record = await getManagerAuth();
      if (!record) {
        res.status(409).json({ error: 'Manager password is not set up yet.' });
        return;
      }
      if (!verifyScryptPassword(password, record.passwordHash, record.passwordSalt)) {
        res.status(401).json({ error: 'Invalid manager password.' });
        return;
      }

      res.json({ token: signSessionToken({ role: 'manager', username: 'manager' }) });
    } catch {
      res.status(500).json({ error: 'Failed to sign in.' });
    }
  });

  app.patch('/api/manager/auth/password', requireManagerAuth, async (req, res) => {
    const currentPassword =
      typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

    if (newPassword.length < 4 || newPassword.length > 128) {
      res.status(400).json({ error: 'New password must be between 4 and 128 characters.' });
      return;
    }

    try {
      const record = await getManagerAuth();
      if (!record) {
        res.status(404).json({ error: 'Manager password record not found.' });
        return;
      }
      if (!verifyScryptPassword(currentPassword, record.passwordHash, record.passwordSalt)) {
        res.status(401).json({ error: 'Current manager password is incorrect.' });
        return;
      }
      const { hash, salt } = hashPassword(newPassword);
      await updateManagerAuthPassword(hash, salt);
      res.json({ updated: true });
    } catch {
      res.status(500).json({ error: 'Failed to update manager password.' });
    }
  });

  app.get('/api/manager/overview', requireManagerAuth, async (_req, res) => {
    try {
      const [users, transactions, history, gameControl, settings, cardCounts] = await Promise.all([
        listManagedUsers(),
        listTransactions(500),
        listAllGameHistory(MAX_HISTORY_ENTRIES),
        getGameControl(),
        getUserSettings(GLOBAL_SETTINGS_KEY),
        getCartelaCountsByUsername(),
      ]);

      const safeUsers = users.map((u) => ({
        ...sanitizeUserForClient(u),
        cardsCount: cardCounts.get(u.username) ?? 0,
      }));
      let totalPlayersBet = 0;
      let totalHouseProfit = 0;
      for (const entry of history) {
        const bet = entry.cartelaCount * entry.stakeAmount;
        const profit = (bet * entry.commissionPercent) / 100;
        totalPlayersBet += bet;
        totalHouseProfit += profit;
      }

      const summary = {
        totalUsers: safeUsers.length,
        activeUsers: safeUsers.filter((u) => u.status === 'active').length,
        blockedUsers: safeUsers.filter((u) => u.status === 'blocked').length,
        totalBalance: roundBirr(safeUsers.reduce((sum, u) => sum + u.balance, 0)),
        totalCredited: roundBirr(safeUsers.reduce((sum, u) => sum + u.totalCredited, 0)),
        totalDeducted: roundBirr(safeUsers.reduce((sum, u) => sum + u.totalDeducted, 0)),
        totalGameFees: roundBirr(safeUsers.reduce((sum, u) => sum + u.totalGameFees, 0)),
        totalGames: history.length,
        totalPlayersBet: roundBirr(totalPlayersBet),
        totalHouseProfit: roundBirr(totalHouseProfit),
      };

      res.json({
        users: safeUsers,
        transactions,
        history: history.slice(0, 500),
        gameControl,
        settings: settings ?? {},
        summary,
      });
    } catch {
      res.status(500).json({ error: 'Failed to load manager overview.' });
    }
  });

  app.post('/api/manager/users', requireManagerAuth, async (req, res) => {
    const rawUsername = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const displayName =
      typeof req.body?.displayName === 'string' ? req.body.displayName.trim().slice(0, 60) : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const initialBalanceRaw =
      typeof req.body?.initialBalance === 'number' ? req.body.initialBalance : 0;

    if (!/^[a-z0-9_.-]{2,32}$/.test(rawUsername)) {
      res.status(400).json({
        error: 'Username must be 2-32 characters (letters, numbers, _, ., -).',
      });
      return;
    }
    if (password.length < 4 || password.length > 128) {
      res.status(400).json({ error: 'Password must be between 4 and 128 characters.' });
      return;
    }
    if (!Number.isFinite(initialBalanceRaw) || initialBalanceRaw < 0 || initialBalanceRaw > 10000000) {
      res.status(400).json({ error: 'Initial balance must be a valid non-negative amount.' });
      return;
    }

    const initialBalance = roundBirr(initialBalanceRaw);

    try {
      const now = new Date().toISOString();
      const { hash, salt } = hashPassword(password);
      const uniqueUserId = await allocateUniqueUserId();
      const newUser: PersistedManagedUser = {
        id: uniqueUserId,
        username: rawUsername,
        displayName: displayName || rawUsername,
        passwordHash: hash,
        passwordSalt: salt,
        balance: initialBalance,
        status: 'active',
        totalCredited: initialBalance,
        totalDeducted: 0,
        totalGameFees: 0,
        totalBetHandled: 0,
        gamesCount: 0,
        createdAt: now,
        updatedAt: now,
        lastActiveAt: null,
      };
      const openingTx: PersistedAccountTransaction | undefined =
        initialBalance > 0
          ? {
              id: `tx-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
              userId: newUser.id,
              username: newUser.username,
              type: 'credit',
              amount: initialBalance,
              balanceAfter: initialBalance,
              note: 'Initial opening balance',
              createdAt: now,
            }
          : undefined;

      const outcome = await insertManagedUserIfAbsent(newUser, openingTx);
      if (!outcome.inserted || !outcome.user) {
        res.status(409).json({ error: `Username "${rawUsername}" already exists.` });
        return;
      }

      await mergeUserSettings(outcome.user.username, { userId: outcome.user.id });

      res.status(201).json({ user: sanitizeUserForClient(outcome.user) });
    } catch {
      res.status(500).json({ error: 'Failed to create user account.' });
    }
  });

  app.post('/api/manager/users/:id/balance', requireManagerAuth, async (req, res) => {
    const userId = req.params.id;
    const action = req.body?.action;
    const amountRaw = req.body?.amount;
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 120) : '';

    if (!userId || !/^[a-zA-Z0-9_-]{3,80}$/.test(userId)) {
      res.status(400).json({ error: 'Invalid user ID.' });
      return;
    }
    if (action !== 'credit' && action !== 'deduct') {
      res.status(400).json({ error: 'Action must be credit or deduct.' });
      return;
    }
    if (typeof amountRaw !== 'number' || !Number.isFinite(amountRaw) || amountRaw <= 0 || amountRaw > 10000000) {
      res.status(400).json({ error: 'Amount must be a positive number.' });
      return;
    }

    const amount = roundBirr(amountRaw);

    try {
      const outcome = await adjustManagedUserBalanceTx({
        userId,
        action,
        amount,
        note,
        txId: `tx-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      });

      if (outcome.status !== 200) {
        res.status(outcome.status).json({ error: outcome.error });
        return;
      }

      res.json({ user: sanitizeUserForClient(outcome.user), transaction: outcome.transaction });
    } catch {
      res.status(500).json({ error: 'Failed to update user balance.' });
    }
  });

  app.patch('/api/manager/users/:id/status', requireManagerAuth, async (req, res) => {
    const userId = req.params.id;
    const status = req.body?.status;

    if (!userId || !/^[a-zA-Z0-9_-]{3,80}$/.test(userId)) {
      res.status(400).json({ error: 'Invalid user ID.' });
      return;
    }
    if (status !== 'active' && status !== 'blocked') {
      res.status(400).json({ error: 'Status must be active or blocked.' });
      return;
    }

    try {
      const updated = await updateManagedUserStatus(userId, status);
      if (!updated) {
        res.status(404).json({ error: 'User not found.' });
        return;
      }
      res.json({ user: sanitizeUserForClient(updated) });
    } catch {
      res.status(500).json({ error: 'Failed to update user status.' });
    }
  });

  app.patch('/api/manager/users/:id/password', requireManagerAuth, async (req, res) => {
    const userId = req.params.id;
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!userId || !/^[a-zA-Z0-9_-]{3,80}$/.test(userId)) {
      res.status(400).json({ error: 'Invalid user ID.' });
      return;
    }
    if (password.length < 4 || password.length > 128) {
      res.status(400).json({ error: 'Password must be between 4 and 128 characters.' });
      return;
    }

    try {
      const { hash, salt } = hashPassword(password);
      const ok = await updateManagedUserPassword(userId, hash, salt);
      if (!ok) {
        res.status(404).json({ error: 'User not found.' });
        return;
      }
      res.json({ updated: true });
    } catch {
      res.status(500).json({ error: 'Failed to reset user password.' });
    }
  });

  app.delete('/api/manager/users/:id', requireManagerAuth, async (req, res) => {
    const userId = req.params.id;
    if (!userId || !/^[a-zA-Z0-9_-]{3,80}$/.test(userId)) {
      res.status(400).json({ error: 'Invalid user ID.' });
      return;
    }

    try {
      const deleted = await deleteManagedUser(userId);
      if (!deleted) {
        res.status(404).json({ error: 'User not found.' });
        return;
      }
      res.json({ deleted: true });
    } catch {
      res.status(500).json({ error: 'Failed to delete user.' });
    }
  });

  app.patch('/api/manager/control', requireManagerAuth, async (req, res) => {
    const patchControl = typeof req.body?.globalLocked === 'boolean' ? req.body.globalLocked : undefined;
    const notice = typeof req.body?.notice === 'string' ? req.body.notice.trim().slice(0, 200) : undefined;
    const settingsPatch = sanitizeSettingsPatch(req.body?.settings);
    delete settingsPatch.userId;

    try {
      const currentControl = await getGameControl();
      const nextControl: PersistedGameControl = {
        globalLocked: patchControl !== undefined ? patchControl : currentControl.globalLocked,
        notice: notice !== undefined ? notice : currentControl.notice,
        updatedAt: new Date().toISOString(),
      };
      await saveGameControl(nextControl);

      let nextSettings = (await getUserSettings(GLOBAL_SETTINGS_KEY)) ?? {};
      if (Object.keys(settingsPatch).length > 0) {
        nextSettings = await mergeUserSettings(GLOBAL_SETTINGS_KEY, settingsPatch);
        const users = await listManagedUsers();
        await Promise.all(users.map((u) => mergeUserSettings(u.username, settingsPatch)));
      }

      res.json({ gameControl: nextControl, settings: nextSettings });
    } catch {
      res.status(500).json({ error: 'Failed to update game controls.' });
    }
  });

  app.get('/api/manager/backup', requireManagerAuth, async (_req, res) => {
    try {
      const [users, transactions, gameControl, settings] = await Promise.all([
        listManagedUsers(),
        listTransactions(MAX_TRANSACTIONS),
        getGameControl(),
        getUserSettings(GLOBAL_SETTINGS_KEY),
      ]);

      const settingsByUser = await getSettingsBatch(users.map((u) => u.username));

      const userData: Record<
        string,
        {
          cartelas: PersistedCartela[];
          deletedIds: string[];
          history: PersistedGameHistoryEntry[];
          dailyLedger: PersistedDailyLedgerMap;
          settings: PersistedSettings | null;
        }
      > = {};

      for (const u of users) {
        const [cartelas, deletedIds, ledgerBundle] = await Promise.all([
          listCartelas(u.username),
          listDeletedCardIds(u.username),
          readAndMergeUserLedgerFromDb(u.username),
        ]);
        userData[u.id] = {
          cartelas,
          deletedIds,
          history: ledgerBundle.history,
          dailyLedger: ledgerBundle.dailyLedger,
          settings: settingsByUser.get(u.username) ?? null,
        };
      }

      res.json({
        version: 1,
        exportedAt: new Date().toISOString(),
        users,
        transactions,
        gameControl,
        settings: settings ?? {},
        userData,
      });
    } catch {
      res.status(500).json({ error: 'Failed to export manager backup.' });
    }
  });

  app.post('/api/manager/restore', requireManagerAuth, async (req, res) => {
    const body = req.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || !Array.isArray(body.users)) {
      res.status(400).json({ error: 'Invalid backup file format.' });
      return;
    }

    const incomingUsers = body.users.filter(
      (u): u is PersistedManagedUser =>
        Boolean(
          u &&
            typeof u === 'object' &&
            typeof (u as PersistedManagedUser).id === 'string' &&
            /^[a-zA-Z0-9_-]{3,80}$/.test((u as PersistedManagedUser).id) &&
            typeof (u as PersistedManagedUser).username === 'string' &&
            /^[a-z0-9_.-]{2,32}$/.test((u as PersistedManagedUser).username) &&
            typeof (u as PersistedManagedUser).passwordHash === 'string' &&
            typeof (u as PersistedManagedUser).passwordSalt === 'string'
        )
    );

    try {
      for (const u of incomingUsers) {
        await upsertManagedUserForRestore(u);
      }

      if (Array.isArray(body.transactions)) {
        const validTx: PersistedAccountTransaction[] = [];
        for (const rawTx of body.transactions) {
          const tx = rawTx as PersistedAccountTransaction;
          if (
            tx &&
            typeof tx.id === 'string' &&
            typeof tx.userId === 'string' &&
            typeof tx.username === 'string' &&
            (tx.type === 'credit' || tx.type === 'deduct' || tx.type === 'game_fee') &&
            typeof tx.amount === 'number' &&
            Number.isFinite(tx.amount) &&
            typeof tx.balanceAfter === 'number' &&
            Number.isFinite(tx.balanceAfter) &&
            typeof tx.createdAt === 'string'
          ) {
            validTx.push(tx);
          }
        }
        await upsertTransactionsBulk(validTx.slice(0, MAX_TRANSACTIONS));
      }

      if (body.gameControl && typeof body.gameControl === 'object') {
        const gc = body.gameControl as Record<string, unknown>;
        await saveGameControl({
          globalLocked: Boolean(gc.globalLocked),
          notice: typeof gc.notice === 'string' ? gc.notice.slice(0, 200) : '',
          updatedAt: new Date().toISOString(),
        });
      }

      const globalSettingsPatch = sanitizeSettingsPatch(body.settings);
      if (Object.keys(globalSettingsPatch).length > 0) {
        await mergeUserSettings(GLOBAL_SETTINGS_KEY, globalSettingsPatch);
      }

      const rawUserData =
        body.userData && typeof body.userData === 'object'
          ? (body.userData as Record<string, unknown>)
          : {};

      for (const u of incomingUsers) {
        const entry = rawUserData[u.id];
        if (!entry || typeof entry !== 'object') continue;
        const record = entry as Record<string, unknown>;

        if (Array.isArray(record.cartelas)) {
          const validCartelas = record.cartelas.filter(isValidCartela);
          if (validCartelas.length > 0) {
            await upsertCartelasBulk(u.username, validCartelas);
            await saveCartelasMeta(u.username, { initialized: true });
          }
        }

        if (Array.isArray(record.deletedIds)) {
          const validDeleted = record.deletedIds.filter(
            (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 120
          );
          if (validDeleted.length > 0) {
            await addDeletedCardIds(u.username, validDeleted.slice(0, MAX_DELETED_TOMBSTONES));
          }
        }

        const incomingHistory = Array.isArray(record.history)
          ? record.history.filter(isValidHistoryEntry).map((e) => ({
              ...e,
              username: u.username,
              operatorUserId: u.id,
            }))
          : [];
        if (incomingHistory.length > 0) {
          await upsertGameHistoryBulk(u.username, incomingHistory);
        }

        const incomingDailyLedger = Object.values(sanitizeDailyLedgerMap(record.dailyLedger));
        if (incomingDailyLedger.length > 0) {
          await upsertDailyLedgerMonotonicBulk(u.username, incomingDailyLedger);
        }

        const uSettings = sanitizeSettingsPatch(record.settings);
        if (Object.keys(uSettings).length > 0) {
          await mergeUserSettings(u.username, uSettings);
        }
      }

      res.json({ restoredUsers: incomingUsers.length });
    } catch {
      res.status(500).json({ error: 'Failed to restore manager backup.' });
    }
  });

  // ============================================================================
  // Operator / Game Session Enforcement Endpoints (Used by Bingo App)
  // ============================================================================

  app.get('/api/operator/status', async (_req, res) => {
    try {
      const [userCount, gameControl] = await Promise.all([
        countManagedUsers(),
        getGameControl(),
      ]);
      res.json({
        accountsRequired: userCount > 0,
        globalLocked: gameControl.globalLocked,
        notice: gameControl.notice,
      });
    } catch {
      res.status(500).json({ error: 'Failed to check game access status.' });
    }
  });

  app.post('/api/operator/login', async (req, res) => {
    const rawUsername = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const remember = Boolean(req.body?.remember);

    if (!rawUsername || !password || password.length > 128) {
      res.status(400).json({ error: 'Username and password are required.' });
      return;
    }

    try {
      const [userCount, user, gameControl] = await Promise.all([
        countManagedUsers(),
        getManagedUserByUsername(rawUsername),
        getGameControl(),
      ]);

      if (userCount === 0) {
        res.status(401).json({
          error: 'No user accounts created on this server yet. Create this user in Account Manager (/manager) first.',
        });
        return;
      }
      if (!user || !verifyScryptPassword(password, user.passwordHash, user.passwordSalt)) {
        res.status(401).json({ error: 'Invalid username or password.' });
        return;
      }
      if (user.status === 'blocked') {
        res.status(403).json({
          code: 'ACCOUNT_BLOCKED',
          error: 'Your account has been blocked by the Account Manager.',
        });
        return;
      }
      if (gameControl.globalLocked) {
        res.status(403).json({
          code: 'GAME_LOCKED',
          error: gameControl.notice || 'Game access is currently paused by the Account Manager.',
        });
        return;
      }

      const touched = (await touchManagedUserLastActive(user.id)) ?? user;
      const token = signSessionToken({
        role: 'operator',
        userId: user.id,
        username: user.username,
      });

      if (remember) {
        setOperatorSessionCookie(req, res, token);
      } else {
        clearOperatorSessionCookie(req, res);
      }

      res.json({
        token,
        user: sanitizeUserForClient(touched),
        gameControl,
      });
    } catch {
      res.status(500).json({ error: 'Failed to sign in.' });
    }
  });

  app.post('/api/operator/logout', (req, res) => {
    const { viaCookie, csrfValid } = extractOperatorAuthToken(req);
    if (viaCookie && !csrfValid) {
      res.status(403).json({ error: 'Cross-site request rejected.' });
      return;
    }
    clearOperatorSessionCookie(req, res);
    res.json({ ok: true });
  });

  app.get('/api/operator/me', async (req, res) => {
    const { token, viaCookie } = extractOperatorAuthToken(req);
    const payload = verifySessionToken(token);
    if (!payload || payload.role !== 'operator' || !payload.userId) {
      res.status(401).json({ error: 'Operator session expired.' });
      return;
    }

    try {
      const [user, gameControl] = await Promise.all([
        getManagedUserById(payload.userId),
        getGameControl(),
      ]);
      if (!user) {
        res.status(401).json({ error: 'Account no longer exists.' });
        return;
      }
      if (user.status === 'blocked') {
        res.status(403).json({
          code: 'ACCOUNT_BLOCKED',
          error: 'Your account has been blocked by the Account Manager.',
          user: sanitizeUserForClient(user),
        });
        return;
      }

      const refreshedToken = signSessionToken({
        role: 'operator',
        userId: user.id,
        username: user.username,
      });

      if (viaCookie) {
        setOperatorSessionCookie(req, res, refreshedToken);
      }

      res.json({
        token: refreshedToken,
        user: sanitizeUserForClient(user),
        gameControl,
      });
    } catch {
      res.status(500).json({ error: 'Failed to verify operator session.' });
    }
  });

  app.post('/api/operator/start-round', async (req, res) => {
    const { token, csrfValid } = extractOperatorAuthToken(req);
    if (!csrfValid) {
      res.status(403).json({ error: 'Cross-site request rejected.' });
      return;
    }
    const payload = verifySessionToken(token);
    if (!payload || payload.role !== 'operator' || !payload.userId) {
      res.status(401).json({ error: 'Please sign in with your operator account.' });
      return;
    }

    const cardCount = Number(req.body?.cardCount);
    const stakeAmount = Number(req.body?.stakeAmount);
    const commissionPercent = Number(req.body?.commissionPercent);

    if (
      !Number.isInteger(cardCount) ||
      cardCount < 1 ||
      cardCount > 500 ||
      !Number.isFinite(stakeAmount) ||
      stakeAmount < 0 ||
      !Number.isFinite(commissionPercent) ||
      commissionPercent < 0 ||
      commissionPercent > 100
    ) {
      res.status(400).json({ error: 'Invalid round parameters.' });
      return;
    }

    const grossBet = roundBirr(cardCount * stakeAmount);
    const houseFee = roundBirr((grossBet * commissionPercent) / 100);

    try {
      const outcome = await chargeOperatorRoundTx({
        userId: payload.userId,
        grossBet,
        houseFee,
        cardCount,
        stakeAmount,
        commissionPercent,
        txId: `tx-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      });

      if (outcome.status !== 200) {
        res.status(outcome.status).json({
          error: outcome.error,
          code: 'code' in outcome ? outcome.code : undefined,
          user: 'user' in outcome ? sanitizeUserForClient(outcome.user) : undefined,
        });
        return;
      }

      res.json({
        user: sanitizeUserForClient(outcome.user),
        chargedFee: outcome.chargedFee,
      });
    } catch {
      res.status(500).json({ error: 'Failed to authorize game round.' });
    }
  });

  app.get('/api/public/cards/:username', async (req, res) => {
    const rawUsername = (req.params.username || '').trim().toLowerCase();
    if (!/^[a-z0-9_.-]{2,32}$/.test(rawUsername)) {
      res.status(400).json({ error: 'Invalid username.' });
      return;
    }

    try {
      const user = await getManagedUserByUsername(rawUsername);
      if (!user) {
        res.status(404).json({ error: 'Card list not found.' });
        return;
      }
      const [cartelas, userSettings, globalSettings] = await Promise.all([
        listCartelas(user.username),
        getUserSettings(user.username),
        getUserSettings(GLOBAL_SETTINGS_KEY),
      ]);
      const brandName =
        (typeof userSettings?.brandName === 'string' && userSettings.brandName.trim()) ||
        (typeof globalSettings?.brandName === 'string' && globalSettings.brandName.trim()) ||
        'Sky1';
      res.json({
        brandName,
        username: user.username,
        cartelas: cartelas.map((c) => ({
          id: c.id,
          cardNumber: c.cardNumber,
          columns: c.columns,
          createdAt: c.createdAt,
        })),
      });
    } catch {
      res.status(500).json({ error: 'Failed to load public card list.' });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    const distIndexPath = path.join(distDir, 'index.html');
    const setNoCacheHeaders = (res: express.Response) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.setHeader('Surrogate-Control', 'no-store');
    };
    app.use(
      express.static(distDir, {
        setHeaders: (res, filePath) => {
          const base = path.basename(filePath);
          if (
            base === 'index.html' ||
            base === 'sw.js' ||
            base.startsWith('workbox-') ||
            base.endsWith('.webmanifest') ||
            base.endsWith('.html')
          ) {
            setNoCacheHeaders(res);
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      })
    );
    app.get(['/manager', '/manager/*', '/m', '/m/*'], async (_req, res) => {
      try {
        const rawHtml = await fs.readFile(distIndexPath, 'utf-8');
        let managerHtml = rawHtml
          .replace(/<title>.*?<\/title>/i, '<title>SKY1 Manager</title>')
          .replace(/href="\/manifest\.webmanifest"/gi, 'href="/manager.webmanifest"')
          .replace(/href="\/apple-touch-icon\.png"/gi, 'href="/manager-apple-touch-icon.png"')
          .replace(/href="\/icon\.svg"/gi, 'href="/manager-icon.svg"')
          .replace(
            /<meta name="apple-mobile-web-app-title" content="[^"]*"\s*\/?>/i,
            '<meta name="apple-mobile-web-app-title" content="SKY1 Manager" />'
          )
          .replace(
            /<meta name="theme-color" content="[^"]*"\s*\/?>/i,
            '<meta name="theme-color" content="#2563eb" />'
          )
          .replace(
            /<meta property="og:title" content="[^"]*"\s*\/?>/i,
            '<meta property="og:title" content="SKY1 Manager" />'
          );
        if (!managerHtml.includes('/manager.webmanifest')) {
          managerHtml = managerHtml.replace(
            /<\/head>/i,
            '  <link rel="manifest" href="/manager.webmanifest" />\n  </head>'
          );
        }
        setNoCacheHeaders(res);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(managerHtml);
      } catch {
        setNoCacheHeaders(res);
        res.sendFile(distIndexPath);
      }
    });
    app.get(['/cards', '/cards/*'], async (_req, res) => {
      try {
        const rawHtml = await fs.readFile(distIndexPath, 'utf-8');
        let cardsHtml = rawHtml
          .replace(/<title>.*?<\/title>/i, '<title>Sky1 cards</title>')
          .replace(/href="\/manifest\.webmanifest"/gi, 'href="/cards.webmanifest"')
          .replace(/href="\/apple-touch-icon\.png"/gi, 'href="/cards-apple-touch-icon.png"')
          .replace(/href="\/icon\.svg"/gi, 'href="/cards-icon.svg"')
          .replace(
            /<meta name="apple-mobile-web-app-title" content="[^"]*"\s*\/?>/i,
            '<meta name="apple-mobile-web-app-title" content="Sky1 cards" />'
          )
          .replace(
            /<meta name="theme-color" content="[^"]*"\s*\/?>/i,
            '<meta name="theme-color" content="#1c1c1c" />'
          )
          .replace(
            /<meta property="og:title" content="[^"]*"\s*\/?>/i,
            '<meta property="og:title" content="Sky1 cards" />'
          );
        if (!cardsHtml.includes('/cards.webmanifest')) {
          cardsHtml = cardsHtml.replace(
            /<\/head>/i,
            '  <link rel="manifest" href="/cards.webmanifest" />\n  </head>'
          );
        }
        setNoCacheHeaders(res);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(cardsHtml);
      } catch {
        setNoCacheHeaders(res);
        res.sendFile(distIndexPath);
      }
    });
    app.get('*', (_req, res) => {
      setNoCacheHeaders(res);
      res.sendFile(distIndexPath);
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
