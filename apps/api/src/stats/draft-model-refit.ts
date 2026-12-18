/**
 * Scheduled refit of the draft pair model (docs/architecture.md, Engine, Draft pair model): after
 * a completed stats refresh, at most once every `DRAFT_MODEL_REFIT_HOURS` (default 24; 0 = never),
 * the API runs apps/api/scripts/fit-draft-model.ts --apply in a child process at the lowest CPU
 * priority (`nice -n 19`), so neither the HTTP server nor the refresh loop waits for it. One child
 * at a time (and the script's advisory lock keeps a manual run and this one apart). Its outcome is
 * logged (the script's `result {json}` line); a failure is logged and tried again an interval
 * later. The interval counts from the last attempt, or at startup from the newest stored set.
 * A child still running after an hour (`timeoutMs`; a fit normally takes minutes) is killed, so a
 * hung fit never blocks the refits that follow.
 */
import { fileURLToPath } from 'node:url';
import type { Logger } from '../logger.ts';

export const DEFAULT_DRAFT_MODEL_REFIT_HOURS = 24;
/** A refit still running after this long is killed (SIGTERM, then SIGKILL 10 s later). */
export const DEFAULT_DRAFT_MODEL_REFIT_TIMEOUT_MS = 60 * 60_000;
const KILL_GRACE_MS = 10_000;

export const FIT_DRAFT_MODEL_SCRIPT = fileURLToPath(
  new URL('../../scripts/fit-draft-model.ts', import.meta.url),
);

export interface DraftModelRefitOutcome {
  exitCode: number;
  durationMs: number;
  /** The script's `result` line, when it printed one. */
  result: Record<string, unknown> | null;
}

export interface DraftModelRefitterOptions {
  /** Minimum hours between two attempts; 0 disables the refit. */
  intervalHours: number;
  log: Logger;
  /** When the newest stored set was fitted (null: none), read once, at the first check. */
  lastFittedAt: () => Promise<Date | null>;
  /** Called after a run that stored a set (e.g. to reload the models served). */
  onStored?: () => void;
  /** The child's command (default: nice -n 19 bun run fit-draft-model.ts --apply). */
  command?: string[];
  env?: Record<string, string | undefined>;
  now?: () => Date;
  /** How long a child may run before it is killed (default `DEFAULT_DRAFT_MODEL_REFIT_TIMEOUT_MS`). */
  timeoutMs?: number;
}

export class DraftModelRefitter {
  private running: Promise<DraftModelRefitOutcome | null> | null = null;
  private lastAttempt: Date | null = null;
  private initialised = false;
  private child: { kill(): void } | null = null;
  private stopped = false;

  constructor(private readonly options: DraftModelRefitterOptions) {}

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /**
   * Starts a refit if one is due and none is running. Returns at once with the run's promise (or
   * null): callers do not wait for it.
   */
  maybeRefit(): Promise<DraftModelRefitOutcome | null> | null {
    if (this.options.intervalHours <= 0 || this.stopped || this.running) return null;
    this.running = this.check()
      .catch((err) => {
        this.options.log.error('draft model refit failed', { error: (err as Error).message });
        return null;
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private async check(): Promise<DraftModelRefitOutcome | null> {
    if (!this.initialised) {
      this.lastAttempt = await this.options.lastFittedAt();
      this.initialised = true;
    }
    const now = this.now();
    const due =
      this.lastAttempt === null ||
      now.getTime() - this.lastAttempt.getTime() >= this.options.intervalHours * 3_600_000;
    if (!due || this.stopped) return null;
    this.lastAttempt = now;
    return this.run();
  }

  private async run(): Promise<DraftModelRefitOutcome> {
    const { log } = this.options;
    const cmd = this.options.command ?? [
      'nice',
      '-n',
      '19',
      process.execPath,
      'run',
      FIT_DRAFT_MODEL_SCRIPT,
      '--apply',
    ];
    const started = performance.now();
    const proc = Bun.spawn(cmd, {
      env: { ...process.env, ...this.options.env },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    this.child = proc;
    log.info('draft model refit started', { pid: proc.pid });
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_DRAFT_MODEL_REFIT_TIMEOUT_MS;
    let timedOut = false;
    let hardKill: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
      hardKill = setTimeout(() => proc.kill('SIGKILL'), KILL_GRACE_MS);
    }, timeoutMs);
    let out: string;
    let err: string;
    let exitCode: number;
    try {
      [out, err, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
    } finally {
      clearTimeout(timer);
      clearTimeout(hardKill);
      this.child = null;
    }
    const durationMs = Math.round(performance.now() - started);
    const line = out
      .split('\n')
      .reverse()
      .find((l) => l.startsWith('result '));
    let result: Record<string, unknown> | null = null;
    try {
      result = line ? (JSON.parse(line.slice('result '.length)) as Record<string, unknown>) : null;
    } catch {
      result = null;
    }
    const fields = { exitCode, durationMs, ...(result ?? {}) };
    if (timedOut) {
      log.error('draft model refit timed out', { durationMs, timeoutMs });
    } else if (exitCode === 0) {
      log.info('draft model refit done', fields);
      if (result?.outcome === 'stored') this.options.onStored?.();
    } else if (exitCode === 3) {
      log.warn('draft model refit skipped: another fit is running', fields);
    } else {
      log.error('draft model refit failed', {
        ...fields,
        stderr: err.trim().split('\n').slice(-5).join('\n'),
      });
    }
    return { exitCode, durationMs, result };
  }

  /** Stops scheduling, kills a running child and waits for it. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.child?.kill();
    await this.running;
  }
}
