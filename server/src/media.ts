import { spawn } from 'node:child_process';

/** Runs a command and resolves with its stdout and stderr; rejects on a non-zero exit. */
export function run(command: string, args: string[], options: { maxBuffer?: number } = {}): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let outBytes = 0;
    let stderr = '';
    const max = options.maxBuffer ?? 512 * 1024 * 1024;
    child.stdout.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > max) child.kill('SIGKILL');
      else out.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > 4_000_000) stderr = stderr.slice(-2_000_000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout: Buffer.concat(out), stderr });
      else reject(new Error(`${command} exited with ${code}: ${stderr.slice(-500)}`));
    });
  });
}

export interface Probe {
  durationMs: number | null;
  chapters: { startMs: number; endMs: number; title: string }[];
}

/** Duration and embedded chapters (ID3 CHAP, MP4 chapters) of an audio file. */
export async function probe(path: string): Promise<Probe> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_chapters', path]);
  const info = JSON.parse(stdout.toString()) as {
    format?: { duration?: string };
    chapters?: { start_time?: string; end_time?: string; tags?: { title?: string } }[];
  };
  const duration = Number.parseFloat(info.format?.duration ?? '');
  return {
    durationMs: Number.isFinite(duration) ? Math.round(duration * 1000) : null,
    chapters: (info.chapters ?? []).map((c) => ({
      startMs: Math.round(Number.parseFloat(c.start_time ?? '0') * 1000),
      endMs: Math.round(Number.parseFloat(c.end_time ?? '0') * 1000),
      title: c.tags?.title?.trim() ?? '',
    })),
  };
}

/** A slice of the file as 16 kHz mono 16-bit WAV, the format Whisper-style servers expect. */
export async function extractWav(path: string, startMs: number, durationMs: number): Promise<Buffer> {
  const { stdout } = await run('ffmpeg', [
    '-v', 'error', '-ss', (startMs / 1000).toFixed(3), '-t', (durationMs / 1000).toFixed(3), '-i', path,
    '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', 'pipe:1',
  ]);
  return stdout;
}

export interface Silence {
  startMs: number;
  endMs: number;
}

/** Stretches of silence across the whole file, used to snap ad edges to natural pauses. */
export async function detectSilences(path: string, noiseDb = -35, minSeconds = 0.3): Promise<Silence[]> {
  const { stderr } = await run('ffmpeg', [
    '-v', 'info', '-nostats', '-i', path, '-af', `silencedetect=noise=${noiseDb}dB:d=${minSeconds}`, '-f', 'null', '-',
  ]);
  return parseSilences(stderr);
}

export function parseSilences(output: string): Silence[] {
  const silences: Silence[] = [];
  let start: number | null = null;
  for (const line of output.split('\n')) {
    const startMatch = /silence_start: (-?[\d.]+)/.exec(line);
    if (startMatch) start = Math.max(0, Number.parseFloat(startMatch[1]!) * 1000);
    const endMatch = /silence_end: ([\d.]+)/.exec(line);
    if (endMatch && start !== null) {
      silences.push({ startMs: Math.round(start), endMs: Math.round(Number.parseFloat(endMatch[1]!) * 1000) });
      start = null;
    }
  }
  return silences;
}
