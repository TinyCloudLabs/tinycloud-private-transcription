import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { MAX_JOIN_LABEL_MASK, type CaptureDiagnostics, type JoinErrorCode } from "../domain/capture.ts";

/** Rolling 24h join drift aggregates for Vexa bot meetings. Counts only: no identities, URLs, or provider text. */
export interface JoinHealth24h {
  completed: number;
  selector_not_found: number;
  join_refused: number;
  join_exception: number;
  consecutive_join_failures: number;
  last_label_mask: number | null;
}

export const JOIN_HEALTH_WINDOW_MS = 24 * 3600 * 1000;

type JoinKind = "completed" | JoinErrorCode | "other";
const JOIN_FAILURES: ReadonlySet<JoinKind> = new Set<JoinKind>(["selector_not_found", "join_refused", "join_exception"]);

const count = (value: unknown): number => {
  const n = Math.max(0, Number(value) || 0);
  return Number.isSafeInteger(n) ? n : 0;
};
const labelMask = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 && n <= MAX_JOIN_LABEL_MASK ? n : null;
};

/** Validates the single aggregate row returned by the database. */
export function toJoinHealth24h(row: Record<string, unknown> | undefined): JoinHealth24h {
  return {
    completed: count(row?.completed),
    selector_not_found: count(row?.selector_not_found),
    join_refused: count(row?.join_refused),
    join_exception: count(row?.join_exception),
    consecutive_join_failures: count(row?.consecutive_join_failures),
    last_label_mask: labelMask(row?.last_label_mask),
  };
}

/**
 * One aggregate query over `meetings`. Only counts and a bounded integer leave the database;
 * `id` is used solely as an ordering tiebreaker and is never selected.
 */
export async function joinHealth24h(db: Db, now = new Date()): Promise<JoinHealth24h> {
  const cutoff = new Date(now.getTime() - JOIN_HEALTH_WINDOW_MS).toISOString();
  const rows = await db.execute(sql`
    with scoped as (
      select
        coalesce(ended_at, completed_at, created_at) as at,
        id,
        case
          when status = 'completed' then 'completed'
          when coalesce(capture_diagnostics->>'stop_requested_by' = 'user' or capture_diagnostics->>'completion_reason' = 'stopped', false) then 'user_stopped'
          when capture_diagnostics->>'join_error_code' = 'selector_not_found' then 'selector_not_found'
          when capture_diagnostics->>'join_error_code' = 'join_refused' then 'join_refused'
          when capture_diagnostics->>'join_error_code' = 'join_exception'
            or (capture_diagnostics->>'join_error_code' is null
              and capture_diagnostics->>'failure_stage' = 'joining'
              and capture_diagnostics->>'completion_reason' = 'join_failure') then 'join_exception'
          else 'other'
        end as join_kind,
        case when capture_diagnostics->>'join_label_mask' ~ '^[0-9]{1,10}$'
          then (capture_diagnostics->>'join_label_mask')::bigint end as label_mask
      from meetings
      where platform <> 'signal'
        and status in ('completed', 'failed')
        and coalesce(ended_at, completed_at, created_at) >= ${cutoff}::timestamptz
    ),
    streak as (
      select join_kind, row_number() over (order by at desc, id desc) as rn
      from scoped
      where join_kind <> 'user_stopped'
    )
    select
      (select count(*) filter (where join_kind = 'completed') from scoped)::int as completed,
      (select count(*) filter (where join_kind = 'selector_not_found') from scoped)::int as selector_not_found,
      (select count(*) filter (where join_kind = 'join_refused') from scoped)::int as join_refused,
      (select count(*) filter (where join_kind = 'join_exception') from scoped)::int as join_exception,
      (select coalesce(
        min(rn) filter (where join_kind not in ('selector_not_found', 'join_refused', 'join_exception')) - 1,
        count(*)
      ) from streak)::int as consecutive_join_failures,
      (select label_mask from scoped
        where join_kind = 'selector_not_found' and label_mask between 0 and ${MAX_JOIN_LABEL_MASK}
        order by at desc, id desc limit 1)::int as last_label_mask
  `);
  return toJoinHealth24h((rows as unknown as Record<string, unknown>[])[0]);
}

/** A meeting row as the aggregate sees it; mirrors the SQL classification for unit tests. */
export interface JoinHealthRow {
  platform: string;
  status: string;
  at: Date;
  /** Ordering tiebreaker only, matching `id desc` in SQL. */
  order: string;
  capture: CaptureDiagnostics | Record<string, unknown> | null;
}

function classify(row: JoinHealthRow): JoinKind | "user_stopped" {
  if (row.status === "completed") return "completed";
  const d = (row.capture ?? {}) as Record<string, unknown>;
  if (d.stop_requested_by === "user" || d.completion_reason === "stopped") return "user_stopped";
  const code = d.join_error_code;
  if (code === "selector_not_found" || code === "join_refused") return code;
  if (code === "join_exception" || ((code === undefined || code === null) && d.failure_stage === "joining" && d.completion_reason === "join_failure")) {
    return "join_exception";
  }
  return "other";
}

/** Pure reference implementation of {@link joinHealth24h} over in-memory rows. */
export function summarizeJoinHealth(rows: JoinHealthRow[], now = new Date()): JoinHealth24h {
  const cutoff = now.getTime() - JOIN_HEALTH_WINDOW_MS;
  const scoped = rows
    .filter((r) => r.platform !== "signal" && (r.status === "completed" || r.status === "failed") && r.at.getTime() >= cutoff)
    .map((r) => ({ kind: classify(r), at: r.at.getTime(), order: r.order, capture: (r.capture ?? {}) as Record<string, unknown> }))
    .sort((a, b) => b.at - a.at || (a.order < b.order ? 1 : a.order > b.order ? -1 : 0));
  const tally = (kind: JoinKind) => scoped.filter((r) => r.kind === kind).length;
  let consecutive = 0;
  for (const r of scoped) {
    if (r.kind === "user_stopped") continue;
    if (!JOIN_FAILURES.has(r.kind as JoinKind)) break;
    consecutive++;
  }
  let last: number | null = null;
  for (const r of scoped) {
    if (r.kind !== "selector_not_found") continue;
    const raw = r.capture.join_label_mask;
    const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw : "";
    if (!/^[0-9]{1,10}$/.test(text)) continue;
    const n = labelMask(Number(text));
    if (n !== null) {
      last = n;
      break;
    }
  }
  return {
    completed: tally("completed"),
    selector_not_found: tally("selector_not_found"),
    join_refused: tally("join_refused"),
    join_exception: tally("join_exception"),
    consecutive_join_failures: consecutive,
    last_label_mask: last,
  };
}
