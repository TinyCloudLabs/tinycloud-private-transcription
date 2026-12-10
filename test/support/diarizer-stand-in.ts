import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * A stand-in for src/uploads/diarize-window.c that prints full-width speaker embeddings with recognizable values, and
 * the checks that find any copy of them (or of a raw stdout line) in text, JSON or bytes. Details: TC-4602.
 */

// TitaNet-S width. Every value is exact in float32 and has a long, distinctive decimal form, so a copy is found in text,
// JSON or raw float32 bytes alike.
const DIM = 192;
const embedding = (speaker: number) => Array.from({ length: DIM }, (_, d) => ((d % 2 ? -1 : 1) * (4602 + d + speaker * DIM)) / 16384);
export const EMBEDDINGS = [embedding(0), embedding(1)];
const MARKERS = EMBEDDINGS.flat().map((v) => Math.abs(v).toString().replace(/^0\./, "").slice(0, 9));
const STDOUT_LINE = /\b(?:segment \d+\.\d+ \d|speaker \d+ \d+\.\d+)/;
const RAW_FLOAT32 = EMBEDDINGS.map((e) => Buffer.from(Float32Array.from(e.slice(0, 8)).buffer));

/** What `text` carries of an embedding value or a diarize-window stdout line, or null. */
export function leaks(text: string): string | null {
  const marker = MARKERS.find((m) => text.includes(m));
  if (marker) return `embedding value ${marker}`;
  const line = STDOUT_LINE.exec(text);
  return line ? `stdout line "${line[0]}"` : null;
}

/** Files under `dir` (recursive) whose text or raw bytes carry an embedding or a stdout line. */
export async function leakingFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const bytes = await readFile(path);
    if (leaks(bytes.toString("latin1")) || RAW_FLOAT32.some((raw) => bytes.includes(raw))) found.push(path);
  }
  return found;
}

export type StandInMode = "ok" | "exit" | "malformed" | "hang";

/**
 * Writes `<dir>/diarize`: `segments` ([start s, end s, local speaker]) and both speakers' embeddings on stdout, the same
 * lines on stderr, then the mode's ending: exit 0, exit 3, an unreadable line, or a process that stays alive.
 */
export async function writeStandInDiarizer(dir: string, mode: StandInMode = "ok", segments: [number, number, number][] = [[0.5, 4, 0], [4.5, 9, 1]]): Promise<string> {
  const lines = [
    ...segments.map(([start, end, speaker]) => `segment ${start.toFixed(3)} ${end.toFixed(3)} ${speaker}`),
    ...EMBEDDINGS.map((e, k) => `speaker ${k} 3.500 ${e.join(" ")}`),
  ];
  const command = join(dir, "diarize");
  await writeFile(command, [
    "#!/bin/sh",
    ...lines.map((line) => `echo "${line}"`),
    ...lines.map((line) => `echo "${line}" >&2`),
    mode === "malformed" ? `echo "speaker x ${EMBEDDINGS[0]!.join(" ")}"` : "",
    mode === "exit" ? "exit 3" : mode === "hang" ? "exec sleep 30" : "exit 0",
  ].join("\n"), { mode: 0o755 });
  return command;
}

/** Everything an error exposes to a logger, a crash reporter or a JSON serializer. */
export const errorSurface = (error: Error) => [error.message, String(error.stack), String(error),
  JSON.stringify(error, Object.getOwnPropertyNames(error)), String((error as { cause?: unknown }).cause ?? "")].join("\n");
