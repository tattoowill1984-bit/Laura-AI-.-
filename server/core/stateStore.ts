import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');

export interface StatePathOptions {
  customBaseDir?: string;
  customRoot?: string;
  defaultBaseDir?: string;
  lockFilename?: string;
}

export interface ResolvedStatePaths {
  baseDir: string;
  filePath: string;
  lockPath?: string;
}

export interface AtomicWriteOptions {
  mode?: number;
  ensureParent?: boolean;
  encoding?: BufferEncoding;
  fsync?: boolean;
}

export interface AtomicWriteJsonOptions extends AtomicWriteOptions {
  spaces?: number;
}

export interface ReadJsonOptions<T> {
  validate?: (value: unknown) => value is T;
}

export interface JsonStateStoreConfig<T> {
  filename: string;
  defaultBaseDir?: string;
  fallback: T | (() => T);
  spaces?: number;
  mode?: number;
  fsync?: boolean;
  validate?: (value: unknown) => value is T;
}

export interface JsonStateStore<T> {
  resolvePath(options?: { customBaseDir?: string; customRoot?: string }): string;
  exists(options?: { customBaseDir?: string; customRoot?: string }): boolean;
  load(options?: { customBaseDir?: string; customRoot?: string }): T;
  save(data: T, options?: { customBaseDir?: string; customRoot?: string; mode?: number; spaces?: number }): string;
}

/**
 * Ensures a directory exists (recursive). Returns the resolved directory path.
 */
export function ensureDir(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  if (!fs.existsSync(resolved)) {
    fs.mkdirSync(resolved, { recursive: true });
  }
  return resolved;
}

/**
 * Resolves a state base directory while preserving caller isolation overrides.
 * Precedence: customBaseDir -> path.join(customRoot, '.sovereign_state') -> defaultBaseDir -> DEFAULT_STATE_DIR.
 */
export function resolveStateBaseDir(options?: StatePathOptions): string {
  if (options?.customBaseDir) {
    return path.resolve(options.customBaseDir);
  }
  if (options?.customRoot) {
    return path.join(path.resolve(options.customRoot), '.sovereign_state');
  }
  if (options?.defaultBaseDir) {
    return path.resolve(options.defaultBaseDir);
  }
  return DEFAULT_STATE_DIR;
}

/**
 * Resolves the state directory, target file path, and optional lock file path.
 * Guards against path traversal outside the resolved base directory.
 */
export function resolveStatePaths(filename: string, options?: StatePathOptions): ResolvedStatePaths {
  const baseDir = resolveStateBaseDir(options);
  const filePath = path.resolve(baseDir, filename);
  assertWithinBaseDir(baseDir, filePath, filename);

  const result: ResolvedStatePaths = { baseDir, filePath };
  if (options?.lockFilename) {
    const lockPath = path.resolve(baseDir, options.lockFilename);
    assertWithinBaseDir(baseDir, lockPath, options.lockFilename);
    result.lockPath = lockPath;
  }
  return result;
}

function assertWithinBaseDir(baseDir: string, candidatePath: string, label: string): void {
  const rel = path.relative(baseDir, candidatePath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`STATE_PATH_ISOLATION_VIOLATION: "${label}" escapes state directory.`);
  }
}

/**
 * Atomically writes UTF-8 text via a unique temp file + rename.
 * Cleans up the temp file on any write/fsync/rename error and preserves explicit file mode.
 */
export function atomicWriteTextSync(
  filePath: string,
  content: string,
  options?: AtomicWriteOptions
): void {
  const resolved = path.resolve(filePath);
  if (options?.ensureParent !== false) {
    ensureDir(path.dirname(resolved));
  }

  const tmpPath = `${resolved}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const encoding: BufferEncoding = options?.encoding ?? 'utf8';
  let wroteTemp = false;

  try {
    if (options?.fsync) {
      const fd = fs.openSync(tmpPath, 'w', options.mode);
      wroteTemp = true;
      try {
        fs.writeFileSync(fd, content, { encoding });
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } else if (typeof options?.mode === 'number') {
      fs.writeFileSync(tmpPath, content, { encoding, mode: options.mode });
      wroteTemp = true;
    } else {
      fs.writeFileSync(tmpPath, content, encoding);
      wroteTemp = true;
    }
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    if (wroteTemp) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore secondary cleanup error so original failure propagates
      }
    }
    throw err;
  }
}

/**
 * Atomically serializes and writes JSON via temp file + rename.
 */
export function atomicWriteJsonSync(
  filePath: string,
  data: unknown,
  options?: AtomicWriteJsonOptions
): void {
  const spaces = options?.spaces ?? 2;
  const serialized = JSON.stringify(data, null, spaces);
  if (typeof serialized !== 'string') {
    throw new Error(`STATE_SERIALIZATION_ERROR: Cannot serialize value for "${path.basename(filePath)}".`);
  }
  atomicWriteTextSync(filePath, serialized, options);
}

/**
 * Safely reads and parses a JSON file, returning fallback if missing, corrupt, or failing validation.
 */
export function readJsonSync<T>(
  filePath: string,
  fallback: T | (() => T),
  options?: ReadJsonOptions<T>
): T {
  const resolveFallback = (): T =>
    typeof fallback === 'function' ? (fallback as () => T)() : fallback;

  if (!fs.existsSync(filePath)) {
    return resolveFallback();
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (options?.validate && !options.validate(parsed)) {
      return resolveFallback();
    }
    return parsed as T;
  } catch {
    return resolveFallback();
  }
}

/**
 * Creates a typed, isolated JSON state store wrapper without collapsing distinct authorities.
 */
export function createJsonStateStore<T>(config: JsonStateStoreConfig<T>): JsonStateStore<T> {
  const getPaths = (options?: { customBaseDir?: string; customRoot?: string }) =>
    resolveStatePaths(config.filename, {
      customBaseDir: options?.customBaseDir,
      customRoot: options?.customRoot,
      defaultBaseDir: config.defaultBaseDir
    });

  return {
    resolvePath: (options) => getPaths(options).filePath,
    exists: (options) => fs.existsSync(getPaths(options).filePath),
    load: (options) =>
      readJsonSync<T>(getPaths(options).filePath, config.fallback, {
        validate: config.validate
      }),
    save: (data, options) => {
      const { filePath } = getPaths(options);
      atomicWriteJsonSync(filePath, data, {
        spaces: options?.spaces ?? config.spaces ?? 2,
        mode: options?.mode ?? config.mode,
        fsync: config.fsync,
        ensureParent: true
      });
      return filePath;
    }
  };
}
