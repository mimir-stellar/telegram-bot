import * as fs from "fs";
import * as path from "path";
import { redactError, redactText } from "../redact.js";

export type RefKind = "market" | "squad";

export interface Ref {
  kind: RefKind;
  id: string;
}

export interface FollowRecord {
  lastActivityAt: number;
  expiresAt: number;
}

/** Version 1 on-disk layout (legacy, no network identity). */
interface StoreFileV1 {
  version: 1;
  // chatId -> array of ref strings (e.g. "market:123")
  follows: Record<string, string[]>;
  // chatId -> ref -> activity/expiry metadata
  meta?: Record<string, Record<string, FollowRecord>>;
}

/** Version 2 on-disk layout: includes the Stellar network passphrase. */
interface StoreFileV2 {
  version: 2;
  network: string;
  follows: Record<string, string[]>;
  meta?: Record<string, Record<string, FollowRecord>>;
}

/** Union of all recognised on-disk shapes. */
export type StoreFile = StoreFileV1 | StoreFileV2;

/** Current store version written by this code. */
export const STORE_VERSION = 2;

export const DEFAULT_MAX_PER_CHAT = 50;

/**
 * Maximum number of follows a single chat may hold. Enforced by `FollowStore.follow`
 * via `maxPerChat`; exposed here so command handlers can report the limit.
 */

export const DEFAULT_MAX_TOTAL = 5000;

export const DIGEST_INTERVAL_MIN_SECONDS = 60;

export const DIGEST_INTERVAL_MAX_SECONDS = 7 * 24 * 60 * 60;

/** Version of the portable chat export format. */
export const EXPORT_VERSION = 1;

/**
 * Portable, versioned snapshot of one chat's follows.
 *
 * Intentionally narrow: it carries only the chat id and its refs, never
 * another chat's data, so an import can verify the boundary is intact.
 */
export interface ChatExport {
  /** Must equal {@link EXPORT_VERSION}. */
  version: number;
  /** The chat id this snapshot belongs to. */
  chatId: string;
  /** The ordered list of ref strings (e.g. `"market:abc"`). */
  refs: string[];
}

export class FollowStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FollowStoreError";
  }
}

export interface ImportResult {
  added: number;
  skipped: number;
}

export interface FollowStoreFs {
  readFile?: (filePath: fs.PathLike, encoding: BufferEncoding) => Promise<string>;
  writeFile?: (filePath: fs.PathLike, data: string, encoding: BufferEncoding) => Promise<void>;
  rename?: (oldPath: fs.PathLike, newPath: fs.PathLike) => Promise<void>;
  mkdir?: (dir: fs.PathLike, options: { recursive: boolean }) => Promise<unknown>;
  unlink?: (filePath: fs.PathLike) => Promise<void>;
  // Legacy synchronous injection points, wrapped into async calls when supplied.
  readFileSync?: (filePath: fs.PathOrFileDescriptor, encoding: BufferEncoding) => string;
  renameSync?: (oldPath: fs.PathLike, newPath: fs.PathLike) => void;
  unlinkSync?: (filePath: fs.PathLike) => void;
}

/**
 * Configuration for `FollowStore`. Corrupt or unreadable files are moved to
 * `${filePath}.corrupt.<timestamp>`; if quarantine `rename` fails, source bytes
 * are retained in place (never unlinked) and a redacted `FollowStoreError` is thrown.
 *
 * Writes are serialized per resolved file path and use temp-file + atomic rename
 * via `fs/promises`, so concurrent callers observe a consistent total order and
 * never leave a partially written store file.
 *
 * `inactivityTtlMs`, when set, expires a follow once it has gone `inactivityTtlMs`
 * without activity. Activity is recorded on `follow()` and via `touch()`. Expired
 * follows are pruned on read; active follows are never removed by pruning.
 */
export interface FollowStoreOptions {
  filePath: string;
  maxPerChat?: number;
  maxTotal?: number;
  // Aliases for API compatibility.
  maxFollowsPerChat?: number;
  maxTotalEntries?: number;
  inactivityTtlMs?: number;
  network?: string;
  fs?: Partial<FollowStoreFs>;
  now?: () => number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Canonical unsigned integer: `0` or a sequence of 1–20 digits with no
 * leading zero, no sign prefix, no decimal point, and no exponent.
 *
 * The upper bound of 20 digits covers u64::MAX (18_446_744_073_709_551_615).
 */
const CANONICAL_UINT_RE = /^(0|[1-9]\d{0,19})$/;

/**
 * An id that "looks numeric" must be a canonical unsigned integer.
 *
 * "Looks numeric" is any id that:
 *   - starts with a digit, sign (`+`/`-`), decimal point, or `0x`/`0X`, OR
 *   - parses as a finite JavaScript number (catches exponent forms like `1e5`).
 *
 * Contract address strkeys (e.g. `CABC…`) and human-readable slugs that
 * contain no digit-like start characters pass through unchecked.
 */
function isCanonicalNumericId(id: string): boolean {
  const looksNumeric =
    /^[+\-0-9.]/.test(id) ||
    (id.length > 0 && Number.isFinite(Number(id)));
  if (!looksNumeric) return true;
  return CANONICAL_UINT_RE.test(id);
}

export function parseRef(ref: string): Ref | null {
  if (typeof ref !== "string") return null;
  const idx = ref.indexOf(":");
  if (idx <= 0) return null;
  const kind = ref.slice(0, idx);
  const id = ref.slice(idx + 1);
  if (kind !== "market" && kind !== "squad") return null;
  if (!id) return null;
  // Reject whitespace, control characters and a second ':' in id, so a ref
  // always splits into exactly one kind and one id.
  if (/[\s\u0000-\u001F:]/.test(id)) return null;
  // Reject non-canonical numeric ids: signed, exponent, leading-zero, or
  // oversized decimal strings are all rejected here.
  if (!isCanonicalNumericId(id)) return null;
  return { kind, id };
}

export function formatRef(kind: RefKind, id: string): string {
  return `${kind}:${id}`;
}

function emptyStore(network?: string): StoreFile {
  if (network !== undefined) {
    return { version: 2, network, follows: {}, meta: {} };
  }
  return { version: 1, follows: {}, meta: {} };
}

function normalizeRefList(chatId: string, list: unknown, field: string): string[] {
  if (!Array.isArray(list)) {
    throw new FollowStoreError(`${field}[${chatId}] is not an array`);
  }
  const out: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string" || parseRef(entry) === null) {
      throw new FollowStoreError(`invalid ref in ${field} for ${chatId}: ${String(entry)}`);
    }
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

function validateMeta(
  raw: unknown,
  follows: Record<string, string[]>,
): Record<string, Record<string, FollowRecord>> {
  const meta: Record<string, Record<string, FollowRecord>> = {};
  if (raw === undefined) return meta;
  if (!isPlainObject(raw)) {
    throw new FollowStoreError("meta is not an object");
  }
  for (const [chatId, byRef] of Object.entries(raw)) {
    if (!isPlainObject(byRef)) {
      throw new FollowStoreError(`meta[${chatId}] is not an object`);
    }
    const out: Record<string, FollowRecord> = {};
    for (const [ref, rec] of Object.entries(byRef)) {
      if (
        !isPlainObject(rec) ||
        typeof rec.lastActivityAt !== "number" ||
        typeof rec.expiresAt !== "number" ||
        !Number.isFinite(rec.lastActivityAt) ||
        !Number.isFinite(rec.expiresAt)
      ) {
        throw new FollowStoreError(`invalid meta record for ${chatId}/${ref}`);
      }
      out[ref] = { lastActivityAt: rec.lastActivityAt, expiresAt: rec.expiresAt };
    }
    if (Object.keys(out).length > 0) meta[chatId] = out;
  }
  // Drop metadata for refs that are no longer followed.
  for (const chatId of Object.keys(meta)) {
    const list = follows[chatId] ?? [];
    for (const ref of Object.keys(meta[chatId] ?? {})) {
      if (!list.includes(ref)) delete meta[chatId]?.[ref];
    }
    if (meta[chatId] && Object.keys(meta[chatId]).length === 0) delete meta[chatId];
  }
  return meta;
}

function validateStoreFile(data: unknown): StoreFile {
  if (!isPlainObject(data)) {
    throw new FollowStoreError("store file is not an object");
  }
  if (data.version !== 1 && data.version !== 2) {
    throw new FollowStoreError(`unsupported store version: ${String(data.version)}`);
  }
  if (!isPlainObject(data.follows)) {
    throw new FollowStoreError("follows is not an object");
  }
  const follows: Record<string, string[]> = {};
  for (const [chatId, list] of Object.entries(data.follows as Record<string, unknown>)) {
    follows[chatId] = normalizeRefList(chatId, list, "follows");
  }
  const meta = validateMeta(data.meta, follows);
  if (data.version === 2) {
    if (typeof data.network !== "string" || data.network.length === 0) {
      throw new FollowStoreError("store version 2 is missing network");
    }
    return { version: 2, network: data.network, follows, meta };
  }
  return { version: 1, follows, meta };
}

// One serialization tail per resolved path, so concurrent store instances,
// writes, and reads against the same file cannot interleave.
const pathQueues = new Map<string, Promise<void>>();

export class FollowStore {
  private readonly filePath: string;
  private readonly maxPerChat: number;
  private readonly maxTotal: number;
  private readonly inactivityTtlMs: number | undefined;
  private network: string | undefined;
  private readonly readFile: NonNullable<FollowStoreFs["readFile"]>;
  private readonly writeFile: NonNullable<FollowStoreFs["writeFile"]>;
  private readonly rename: NonNullable<FollowStoreFs["rename"]>;
  private readonly mkdir: NonNullable<FollowStoreFs["mkdir"]>;
  private readonly unlink: NonNullable<FollowStoreFs["unlink"]>;
  private readonly now: () => number;

  constructor(options: FollowStoreOptions) {
    this.filePath = options.filePath;
    this.maxPerChat =
      options.maxPerChat ?? options.maxFollowsPerChat ?? DEFAULT_MAX_PER_CHAT;
    this.maxTotal = options.maxTotal ?? options.maxTotalEntries ?? DEFAULT_MAX_TOTAL;
    if (
      options.inactivityTtlMs !== undefined &&
      (!Number.isFinite(options.inactivityTtlMs) || options.inactivityTtlMs <= 0)
    ) {
      throw new FollowStoreError("inactivityTtlMs must be a positive finite number");
    }
    this.inactivityTtlMs = options.inactivityTtlMs;
    this.network = options.network;
    const injected = options.fs;
    this.readFile =
      injected?.readFile ??
      (injected?.readFileSync
        ? async (p, enc) => injected.readFileSync!(p, enc)
        : (p, enc) => fs.promises.readFile(p, enc));
    this.writeFile =
      injected?.writeFile ?? ((p, data, enc) => fs.promises.writeFile(p, data, enc));
    this.rename =
      injected?.rename ??
      (injected?.renameSync
        ? async (from, to) => injected.renameSync!(from, to)
        : (from, to) => fs.promises.rename(from, to));
    this.mkdir =
      injected?.mkdir ??
      (async (dir, opts) => {
        await fs.promises.mkdir(dir, opts);
      });
    this.unlink =
      injected?.unlink ??
      (injected?.unlinkSync
        ? async (p) => injected.unlinkSync!(p)
        : (p) => fs.promises.unlink(p));
    this.now = options.now ?? Date.now;
  }

  /**
   * Append `fn` to the per-path serialization chain and return a Promise that
   * resolves (or rejects) with its result. Only one `fn` runs at a time for a
   * given store file, so concurrent read-modify-write cycles cannot race.
   */
  private _serialize<T>(fn: () => Promise<T> | T): Promise<T> {
    const key = path.resolve(this.filePath);
    const previous = pathQueues.get(key) ?? Promise.resolve();
    const next = previous.then(() => fn());
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    pathQueues.set(key, tail);
    void tail.then(() => {
      if (pathQueues.get(key) === tail) pathQueues.delete(key);
    });
    return next;
  }

  private async quarantineFile(reason: string): Promise<void> {
    const timestamp = this.now();
    const dir = path.dirname(this.filePath);
    const base = path.basename(this.filePath);
    const target = path.join(dir, `${base}.corrupt.${timestamp}`);
    try {
      await this.rename(this.filePath, target);
    } catch (renameErr) {
      // Retain unreadable/corrupt bytes in place and raise a redacted actionable error.
      throw new FollowStoreError(
        `failed to quarantine unreadable follow store ${redactText(this.filePath)} to ${redactText(target)} (${redactText(reason)}): ${redactError(renameErr)}; source file retained in place — check directory permissions or move/repair the file`,
      );
    }
  }

  /** Load and validate the store file, quarantining corrupt data. No network check. */
  private async load(): Promise<StoreFile> {
    if (!fs.existsSync(this.filePath)) {
      return emptyStore(this.network);
    }
    let raw: string;
    try {
      raw = await this.readFile(this.filePath, "utf8");
    } catch (err) {
      await this.quarantineFile(redactError(err));
      return emptyStore(this.network);
    }
    if (raw.trim() === "") {
      return emptyStore(this.network);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      await this.quarantineFile(redactError(err));
      return emptyStore(this.network);
    }
    try {
      return validateStoreFile(parsed);
    } catch (err) {
      await this.quarantineFile(redactError(err));
      return emptyStore(this.network);
    }
  }

  private async read(): Promise<StoreFile> {
    const data = await this.load();

    // ── Network enforcement ───────────────────────────────────────────────────
    if (this.network !== undefined) {
      if (data.version === 1) {
        // Version-1 files predate network identity. Refuse to use them until
        // the operator explicitly migrates via migrateToNetwork(). This prevents
        // a file created on mainnet from being silently reused on testnet after
        // the operator adds a STELLAR_NETWORK_PASSPHRASE.
        throw new FollowStoreError(
          `follow store at ${redactText(this.filePath)} has no network identity (version 1). ` +
            `Call migrateToNetwork() to bind it to the configured network before use, ` +
            `or delete the file to start fresh.`,
        );
      }
      if (data.version === 2 && data.network !== this.network) {
        throw new FollowStoreError(
          `follow store at ${redactText(this.filePath)} is bound to a different network. ` +
            `Delete the file or use a separate filePath for each network.`,
        );
      }
    }

    return data;
  }

  private async write(data: StoreFile): Promise<void> {
    const dir = path.dirname(this.filePath);
    await this.mkdir(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    const payload = JSON.stringify(data, null, 2) + "\n";
    try {
      await this.writeFile(tmp, payload, "utf8");
      await this.rename(tmp, this.filePath);
    } catch (err) {
      // Best-effort cleanup: the previous target file must remain intact and no
      // partial temp file should be left behind.
      await this.unlink(tmp).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Removes follows whose expiry has passed. Active follows are kept. Returns
   * the number of pruned entries. No-op when no inactivity TTL is configured.
   */
  private pruneExpired(data: StoreFile): number {
    if (this.inactivityTtlMs === undefined) return 0;
    const cutoff = this.now();
    const meta = data.meta ?? {};
    let pruned = 0;
    for (const chatId of Object.keys(data.follows)) {
      const list = data.follows[chatId] ?? [];
      const kept: string[] = [];
      for (const ref of list) {
        const rec = meta[chatId]?.[ref];
        if (rec && rec.expiresAt <= cutoff) {
          pruned += 1;
          if (meta[chatId]) delete meta[chatId][ref];
          continue;
        }
        kept.push(ref);
      }
      if (kept.length === 0) {
        delete data.follows[chatId];
        delete meta[chatId];
      } else {
        data.follows[chatId] = kept;
        if (meta[chatId] && Object.keys(meta[chatId]).length === 0) delete meta[chatId];
      }
    }
    data.meta = meta;
    return pruned;
  }

  private touchRecord(data: StoreFile, chatId: string, ref: string): void {
    if (this.inactivityTtlMs === undefined) return;
    const at = this.now();
    data.meta ??= {};
    data.meta[chatId] ??= {};
    data.meta[chatId][ref] = {
      lastActivityAt: at,
      expiresAt: at + this.inactivityTtlMs,
    };
  }

  private totalCount(data: StoreFile): number {
    let total = 0;
    for (const list of Object.values(data.follows)) total += list.length;
    return total;
  }

  private assertChatId(chatId: string): void {
    if (typeof chatId !== "string" || chatId.length === 0) {
      throw new FollowStoreError("chatId must be a non-empty string");
    }
  }

  private assertRef(ref: string): void {
    if (parseRef(ref) === null) {
      throw new FollowStoreError(`invalid ref: ${ref}`);
    }
  }

  /**
   * Add `ref` to `chatId`. Argument validation is synchronous; the read-modify-
   * write is serialized and awaited, returning a Promise that resolves to `true`
   * when added or `false` when already followed.
   */
  follow(chatId: string, ref: string): Promise<boolean> {
    this.assertChatId(chatId);
    this.assertRef(ref);
    return this._serialize(async () => {
      const data = await this.read();
      const existing = data.follows[chatId] ?? [];
      if (existing.includes(ref)) {
        if (this.inactivityTtlMs !== undefined) {
          this.touchRecord(data, chatId, ref);
          await this.write(data);
        }
        return false;
      }
      if (existing.length >= this.maxPerChat) {
        throw new FollowStoreError(`per-chat follow limit reached (${this.maxPerChat})`);
      }
      if (this.totalCount(data) >= this.maxTotal) {
        throw new FollowStoreError(`total follow limit reached (${this.maxTotal})`);
      }
      data.follows[chatId] = [...existing, ref];
      this.touchRecord(data, chatId, ref);
      await this.write(data);
      return true;
    });
  }

  /**
   * Remove `ref` from `chatId`'s follow list.
   *
   * Argument validation is synchronous. The read-modify-write is serialized
   * through the same per-path queue as `follow`.
   *
   * @returns A Promise that resolves to `true` when the ref was removed, or
   *   `false` when it was not present.
   */
  unfollow(chatId: string, ref: string): Promise<boolean> {
    this.assertChatId(chatId);
    this.assertRef(ref);
    return this._serialize(async () => {
      const data = await this.read();
      const existing = data.follows[chatId];
      if (!existing || !existing.includes(ref)) {
        return false;
      }
      const next = existing.filter((entry) => entry !== ref);
      if (next.length === 0) {
        delete data.follows[chatId];
        if (data.meta) delete data.meta[chatId];
      } else {
        data.follows[chatId] = next;
        if (data.meta?.[chatId]) delete data.meta[chatId][ref];
      }
      await this.write(data);
      return true;
    });
  }

  /** Return a snapshot of `chatId`'s follow list. */
  list(chatId: string): Promise<string[]> {
    this.assertChatId(chatId);
    return this._serialize(async () => {
      const data = await this.read();
      if (this.pruneExpired(data) > 0) await this.write(data);
      return [...(data.follows[chatId] ?? [])];
    });
  }

  /**
   * Import follows from a `StoreFile` or `chatId -> refs[]` map.
   * Duplicate references (within the import or already present in the store)
   * are normalized away before enforcing `maxPerChat` and `maxTotal` limits.
   */
  async import(source: StoreFile | Record<string, readonly string[]>): Promise<ImportResult> {
    if (!isPlainObject(source)) {
      throw new FollowStoreError("import payload must be an object");
    }
    let rawFollows: Record<string, unknown>;
    if ("version" in source && "follows" in source && typeof source.version === "number") {
      if (source.version !== 1 && source.version !== STORE_VERSION) {
        throw new FollowStoreError(`unsupported store version: ${String(source.version)}`);
      }
      if (!isPlainObject(source.follows)) {
        throw new FollowStoreError("follows is not an object");
      }
      rawFollows = source.follows as Record<string, unknown>;
    } else {
      rawFollows = source as Record<string, unknown>;
    }

    const normalized = new Map<string, { rawCount: number; refs: string[] }>();
    for (const [chatId, list] of Object.entries(rawFollows)) {
      if (typeof chatId !== "string" || chatId.length === 0) {
        throw new FollowStoreError("chatId must be a non-empty string");
      }
      const refs = normalizeRefList(chatId, list, "import");
      normalized.set(chatId, {
        rawCount: Array.isArray(list) ? list.length : 0,
        refs,
      });
    }

    return this._serialize(async () => {
      const data = await this.read();
      const pruned = this.pruneExpired(data);
      let added = 0;
      let dirty = pruned > 0;
      for (const [chatId, { refs }] of normalized) {
        const existing = data.follows[chatId] ?? [];
        const newRefs = refs.filter((ref) => !existing.includes(ref));
        if (existing.length + newRefs.length > this.maxPerChat) {
          throw new FollowStoreError(`per-chat follow limit reached (${this.maxPerChat})`);
        }
        if (this.totalCount(data) + newRefs.length > this.maxTotal) {
          throw new FollowStoreError(`total follow limit reached (${this.maxTotal})`);
        }
        for (const ref of refs) {
          if (existing.includes(ref) && this.inactivityTtlMs !== undefined) {
            this.touchRecord(data, chatId, ref);
            dirty = true;
          }
        }
        if (newRefs.length > 0) {
          data.follows[chatId] = [...existing, ...newRefs];
          for (const ref of newRefs) this.touchRecord(data, chatId, ref);
          added += newRefs.length;
          dirty = true;
        }
      }
      if (dirty) await this.write(data);
      const totalRaw = [...normalized.values()].reduce((sum, item) => sum + item.rawCount, 0);
      return { added, skipped: totalRaw - added };
    });
  }

  /**
   * Records activity for an existing follow, extending its expiry. Resolves to
   * false if the follow does not exist (or has already expired).
   */
  touch(chatId: string, ref: string): Promise<boolean> {
    this.assertChatId(chatId);
    this.assertRef(ref);
    return this._serialize(async () => {
      const data = await this.read();
      const pruned = this.pruneExpired(data);
      if (!(data.follows[chatId] ?? []).includes(ref)) {
        if (pruned > 0) await this.write(data);
        return false;
      }
      this.touchRecord(data, chatId, ref);
      await this.write(data);
      return true;
    });
  }

  /** Prunes expired follows and persists the result. Returns pruned count. */
  pruneExpiredFollows(): Promise<number> {
    return this._serialize(async () => {
      const data = await this.read();
      const pruned = this.pruneExpired(data);
      if (pruned > 0) await this.write(data);
      return pruned;
    });
  }

  followersOf(ref: string): Promise<string[]> {
    this.assertRef(ref);
    return this._serialize(async () => {
      const data = await this.read();
      if (this.pruneExpired(data) > 0) await this.write(data);
      const result: string[] = [];
      for (const [chatId, list] of Object.entries(data.follows)) {
        if (list.includes(ref)) result.push(chatId);
      }
      return result;
    });
  }

  /** Return a portable, chat-scoped snapshot of one chat's follows. */
  exportChat(chatId: string): Promise<ChatExport> {
    this.assertChatId(chatId);
    return this._serialize(async () => {
      const data = await this.read();
      return {
        version: EXPORT_VERSION,
        chatId,
        refs: [...(data.follows[chatId] ?? [])],
      };
    });
  }

  /**
   * Restore one chat's follows from a portable export.
   *
   * Chat-boundary enforcement: the export's `chatId` must equal the supplied
   * `chatId`; importing a snapshot that belongs to a different chat is refused
   * to prevent accidental cross-chat contamination.
   *
   * Quota enforcement: the ref count in the export must not exceed
   * `maxPerChat`, and adding them must not push the store past `maxTotal`.
   * Both checks are done atomically before writing, so a quota violation
   * leaves the existing data unchanged.
   *
   * The import **replaces** the target chat's current follows with the
   * snapshot's refs (a restore, not a merge). All other chats are untouched.
   *
   * @param chatId - The chat whose follows will be replaced.
   * @param exported - A `ChatExport` returned by {@link exportChat}.
   * @returns The number of refs restored.
   */
  importChat(chatId: string, exported: unknown): Promise<number> {
    if (typeof chatId !== "string" || chatId.length === 0) {
      throw new FollowStoreError("chatId must be a non-empty string");
    }

    // ── Validate the export object ────────────────────────────────────────────
    if (exported === null || typeof exported !== "object" || Array.isArray(exported)) {
      throw new FollowStoreError("exported data must be a plain object");
    }
    const exp = exported as Record<string, unknown>;

    if (exp.version !== EXPORT_VERSION) {
      throw new FollowStoreError(
        `unsupported export version: ${String(exp.version)}; expected ${EXPORT_VERSION}`,
      );
    }

    if (typeof exp.chatId !== "string" || exp.chatId.length === 0) {
      throw new FollowStoreError("exported data is missing a valid chatId");
    }

    // ── Chat-boundary check ───────────────────────────────────────────────────
    if (exp.chatId !== chatId) {
      throw new FollowStoreError(
        `export belongs to chat ${exp.chatId} but import target is chat ${chatId}; ` +
          `importing across chat boundaries is not allowed`,
      );
    }

    if (!Array.isArray(exp.refs)) {
      throw new FollowStoreError("exported data is missing a refs array");
    }

    // Validate every ref before touching the store.
    const refs: string[] = [];
    for (const entry of exp.refs) {
      if (typeof entry !== "string" || parseRef(entry) === null) {
        throw new FollowStoreError(`exported data contains an invalid ref: ${String(entry)}`);
      }
      // Deduplicate silently — an export with accidental duplicates restores cleanly.
      if (!refs.includes(entry)) {
        refs.push(entry);
      }
    }

    // ── Quota checks (atomic: fail before any write) ──────────────────────────
    if (refs.length > this.maxPerChat) {
      throw new FollowStoreError(
        `import would exceed the per-chat follow limit (${refs.length} > ${this.maxPerChat})`,
      );
    }

    return this._serialize(async () => {
      const data = await this.read();
      const currentForChat = data.follows[chatId]?.length ?? 0;
      const otherTotal = this.totalCount(data) - currentForChat;
      if (otherTotal + refs.length > this.maxTotal) {
        throw new FollowStoreError(
          `import would exceed the total follow limit (${otherTotal + refs.length} > ${this.maxTotal})`,
        );
      }

      // ── Atomic replace ──────────────────────────────────────────────────────
      if (refs.length === 0) {
        delete data.follows[chatId];
        if (data.meta) delete data.meta[chatId];
      } else {
        data.follows[chatId] = refs;
        if (data.meta?.[chatId]) {
          for (const ref of Object.keys(data.meta[chatId])) {
            if (!refs.includes(ref)) delete data.meta[chatId][ref];
          }
        }
      }
      await this.write(data);
      return refs.length;
    });
  }

  /**
   * Upgrade a version-1 store file to version 2 bound to `network`, preserving
   * every follow and metadata entry.
   */
  migrateToNetwork(network: string): Promise<void> {
    if (typeof network !== "string" || network.length === 0) {
      throw new FollowStoreError("network must be a non-empty string");
    }
    return this._serialize(async () => {
      if (!fs.existsSync(this.filePath)) {
        throw new FollowStoreError(
          `follow store at ${redactText(this.filePath)} does not exist; cannot migrate`,
        );
      }
      const data = await this.load();
      if (data.version === 2) {
        throw new FollowStoreError(
          `follow store at ${redactText(this.filePath)} is already at version 2`,
        );
      }
      const migrated: StoreFile = {
        version: 2,
        network,
        follows: data.follows,
        meta: data.meta,
      };
      this.network = network;
      await this.write(migrated);
    });
  }
}

export function createFollowStore(options: FollowStoreOptions): FollowStore {
  return new FollowStore(options);
}
