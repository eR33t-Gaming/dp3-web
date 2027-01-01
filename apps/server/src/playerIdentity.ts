import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { careerSlug } from '@dp3/sim';

const SESSION_LIFETIME = 30 * 24 * 60 * 60 * 1000;
const CODE_LIFETIME = 5 * 60_000;
const OFFSET = 60_000;
const OWNER_NAMES = ['[eR33t]Blitz', 'Blitz'] as const;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const isDiscordId = (v: unknown): v is string => typeof v === 'string' && /^\d{17,20}$/.test(v);
const isHash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const accountKey = (userId: string) => digest('dp3:discord:' + userId);
export const SESSION_COOKIE = '__Host-dp3';
const COOKIE_ATTRS = '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=';
export const CLEAR_COOKIE = SESSION_COOKIE + '=' + COOKIE_ATTRS + '0';

interface Session {
  account: string;
  expires: number;
}
interface LinkCode extends Session {
  issued: number;
}
interface Account {
  name: string;
}
interface Registry {
  version: 1;
  accounts: Record<string, Account>;
  sessions: Record<string, Session>;
}
export interface IdentityOptions {
  dir: string;
  origin: string;
  guildId: string;
  ownerId: string;
}

export class IdentityError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

// Display is canonical. Punctuation, clan tag variants, common substitutions, case and
// spacing must not be an escape hatch for a protected player. Reject invisible controls
// and mixed-script lookalikes in public names rather than trying to render them safely.
export function cleanPublicName(input: unknown): string {
  if (typeof input !== 'string' || input.length > 100) throw new IdentityError(400, 'Enter a callsign.');
  const name = input.normalize('NFKC').trim().replace(/ +/g, ' ');
  if (!/^[\x20-\x7e]{1,18}$/.test(name) || !/[a-z0-9]/i.test(name) ||
      /^\s*\[\s*bot\s*\]/i.test(name) || /\^[0-9]/.test(name)) {
    throw new IdentityError(400, 'Use 1–18 printable English characters, including a letter or number. No bot tags or color codes.');
  }
  return name;
}

export function callsignKey(name: string): string {
  return name.toLowerCase().replace(/[1il|!]/g, 'l').replace(/0/g, 'o')
    .replace(/3/g, 'e').replace(/5/g, 's').replace(/7/g, 't')
    .replace(/8/g, 'b').replace(/2/g, 'z').replace(/[^a-z0-9]/g, '');
}

// A pipe or bang can imitate a letter inside a name, or simply frame it as decoration.
function keysFor(name: string): string[] {
  if (!/[|!]/.test(name)) return [callsignKey(name)];
  return [callsignKey(name), callsignKey(name.replace(/[|!]/g, '')),
    callsignKey(name.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, ''))].filter(Boolean);
}

export function readSession(cookie: string | undefined): string | undefined {
  let found: string | undefined;
  for (const part of (cookie || '').split(';')) {
    const s = part.trim();
    if (!s.startsWith(SESSION_COOKIE + '=')) continue;
    const token = s.slice(SESSION_COOKIE.length + 1);
    if (found || !/^[\w-]{43}$/.test(token)) return;
    found = digest(token);
  }
  return found;
}

function readRegistry(file: string): Registry {
  if (!fs.existsSync(file)) return { version: 1, accounts: {}, sessions: {} };
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o077 && process.platform !== 'win32')) throw new Error('Unsafe identity file');
  const state: Registry = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (state?.version !== 1 || !state.accounts || !state.sessions ||
      Array.isArray(state.accounts) || Array.isArray(state.sessions) ||
      typeof state.accounts !== 'object' || typeof state.sessions !== 'object') throw new Error('Invalid identity store');
  for (const [key, acc] of Object.entries(state.accounts)) {
    if (!isHash(key) || cleanPublicName(acc.name) !== acc.name) throw new Error('Invalid callsign record');
  }
  for (const [hash, session] of Object.entries(state.sessions)) {
    if (!isHash(hash) || !isHash(session.account) || !state.accounts[session.account] ||
        !Number.isSafeInteger(session.expires)) throw new Error('Invalid session record');
  }
  return state;
}

export class PlayerIdentity {
  private readonly file: string;
  private readonly ownerKey: string;
  private readonly claims = new Map<string, string>();
  private readonly codes = new Map<string, LinkCode>();
  private readonly attempts = new Map<string, { count: number; expires: number }>();
  private registry: Registry;
  private issuedSince = 0;
  private issuedCount = 0;
  private triedSince = 0;
  private triedCount = 0;

  constructor(readonly options: IdentityOptions, private readonly now = Date.now) {
    const u = new URL(options.origin);
    if (u.origin !== options.origin || u.protocol !== 'https:' || !isDiscordId(options.guildId) ||
        !isDiscordId(options.ownerId) || !path.isAbsolute(options.dir)) {
      throw new Error('Incomplete DP3 Discord identity configuration');
    }
    fs.mkdirSync(options.dir, { mode: 0o700, recursive: true });
    const stat = fs.lstatSync(options.dir);
    if (!stat.isDirectory() || (process.platform !== 'win32' &&
        ((stat.mode & 0o077) || stat.uid !== process.getuid?.()))) throw new Error('Identity directory must be private');
    this.file = path.join(options.dir, 'players.json');
    this.ownerKey = accountKey(options.ownerId);
    this.registry = readRegistry(this.file);
    for (const name of OWNER_NAMES) this.claim(name, this.ownerKey);
    for (const [account, { name }] of Object.entries(this.registry.accounts)) {
      const holder = this.protectedBy(name);
      if (holder && holder !== account) throw new Error('Conflicting callsign');
      this.claim(name, account);
    }
  }

  private claim(name: string, account: string): void {
    for (const key of keysFor(name)) this.claims.set(key, account);
  }

  private protectedBy(name: string): string | undefined {
    const keys = keysFor(name);
    for (const key of keys) {
      const holder = this.claims.get(key);
      if (holder) return holder;
    }
    // The owner's two aliases stay reserved behind another clan tag too.
    const root = name.replace(/^(?:(?:\[[^\]]+\]|<[^>]+>|\([^)]*\))\s*)+/, '')
      .replace(/\s*(?:\[[^\]]+\]|<[^>]+>|\([^)]*\))$/, '');
    if (name !== root && keysFor(root).some(key => this.claims.get(key) === this.ownerKey)) return this.ownerKey;
    return undefined;
  }

  private save(next: Registry): void {
    const tmp = this.file + '.' + randomBytes(8).toString('hex') + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx', flush: true });
      fs.renameSync(tmp, this.file);
      this.registry = next;
    } finally {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
  }

  /** Only the private local AlexAI IPC listener can issue these challenges. */
  issue(guildId: unknown, userId: unknown): string {
    if (guildId !== this.options.guildId || !isDiscordId(userId)) throw new IdentityError(403, 'Not available.');
    const account = accountKey(userId);
    const now = this.now();
    if (now - this.issuedSince >= OFFSET) { this.issuedSince = now; this.issuedCount = 0; }
    if (this.issuedCount >= 24) throw new IdentityError(429, 'Try again in a minute.');
    for (const [hash, code] of this.codes) {
      if (code.expires <= now) this.codes.delete(hash);
      else if (code.account === account) {
        if (now - code.issued < 30_000) throw new IdentityError(429, 'Please wait 30 seconds.');
        this.codes.delete(hash);
      }
    }
    if (this.codes.size >= 128) throw new IdentityError(429, 'Try again in a minute.');
    this.issuedCount++;
    const value = randomBytes(10).toString('hex').toUpperCase();
    this.codes.set(digest(value), { account, expires: now + CODE_LIFETIME, issued: now });
    return value.match(/.{4}/g)!.join('-');
  }

  private throttle(peer: string): void {
    const now = this.now();
    if (now - this.triedSince >= OFFSET) { this.triedSince = now; this.triedCount = 0; }
    if (++this.triedCount > 240) throw new IdentityError(429, 'Please try again in a minute.');
    let attempts = this.attempts.get(peer);
    if (!attempts || attempts.expires <= now) {
      for (const [k, v] of this.attempts) if (v.expires <= now) this.attempts.delete(k);
      attempts = { count: 0, expires: now + OFFSET };
      this.attempts.set(peer, attempts);
    }
    if (++attempts.count > 10) throw new IdentityError(429, 'Too many attempts. Please wait a minute.');
  }

  redeem(raw: unknown, requested: unknown, peer: string, previous?: string): string {
    this.throttle(peer);
    const value = typeof raw === 'string' && raw.length <= 64 ? raw.replace(/[\s-]/g, '').toUpperCase() : '';
    const key = digest(value);
    const challenge = this.codes.get(key);
    const now = this.now();
    if (!challenge || challenge.expires <= now) {
      this.codes.delete(key);
      throw new IdentityError(400, 'That code is invalid or expired. Send !dp3 link to get a new one.');
    }
    const { account } = challenge;
    const old = this.registry.accounts[account];
    const name = account === this.ownerKey ? OWNER_NAMES[0] : old?.name ?? cleanPublicName(requested);
    const owner = this.protectedBy(name);
    if (owner && owner !== account) throw new IdentityError(409, 'That callsign is protected. Choose another one.');
    const sessions: Registry['sessions'] = {};
    const mine: string[] = [];
    for (const [k, v] of Object.entries(this.registry.sessions)) {
      if (k === previous || v.expires <= now) continue;
      sessions[k] = v;
      if (v.account === account) mine.push(k);
    }
    // Keep up to five browsers and forget the oldest session on another login.
    mine.sort((a, b) => sessions[a].expires - sessions[b].expires);
    while (mine.length >= 5) delete sessions[mine.shift()!];
    const token = randomBytes(32).toString('base64url');
    sessions[digest(token)] = { account, expires: now + SESSION_LIFETIME };
    this.save({ version: 1, accounts: { ...this.registry.accounts, [account]: { name } }, sessions });
    this.codes.delete(key);
    this.claim(name, account);
    return SESSION_COOKIE + '=' + token + COOKIE_ATTRS + (SESSION_LIFETIME / 1000);
  }

  logout(hash?: string): void {
    if (!hash || !isHash(hash) || !this.registry.sessions[hash]) return;
    const sessions = { ...this.registry.sessions };
    delete sessions[hash];
    this.save({ ...this.registry, sessions });
  }

  account(hash?: string): string | undefined {
    const session = hash && isHash(hash) ? this.registry.sessions[hash] : undefined;
    return session && session.expires > this.now() ? session.account : undefined;
  }

  publicProfile(hash?: string) {
    const account = this.account(hash);
    if (!account) return { enabled: true, linked: false };
    const name = this.registry.accounts[account].name;
    return { enabled: true, linked: true, name, aliases: account === this.ownerKey ? [...OWNER_NAMES] : [name] };
  }

  /** Look up a public URL only. A callsign must never be used to award a score. */
  careerByName(input: string) {
    if (!/^[\x20-\x7e]{1,18}$/.test(input)) return;
    const key = input.toLowerCase();
    const account = this.claims.get(callsignKey(careerSlug(key)));
    const name = account && this.registry.accounts[account]?.name;
    if (!account || !name) return;
    const aliases = account === this.ownerKey ? [...OWNER_NAMES] : [name];
    if (!aliases.some(a => a.toLowerCase() === key || careerSlug(a) === key)) return;
    return { account, name, aliases, slug: careerSlug(aliases.at(-1) ?? name) };
  }

  careerName(account: string): string | undefined {
    return this.registry.accounts[account]?.name;
  }

  resolve(hash: string | undefined, requested: string) {
    const account = this.account(hash);
    if (account) {
      const name = account === this.ownerKey && requested.toLowerCase() === 'blitz'
        ? OWNER_NAMES[1] : this.registry.accounts[account].name;
      return { name, account };
    }
    const name = cleanPublicName(requested);
    if (this.protectedBy(name)) throw new IdentityError(409, 'That callsign is protected. Link Discord or choose another one.');
    return { name, account: undefined };
  }
}
