import { spawn } from 'node:child_process';
import type { GateInput, GateRun } from './types.js';

export const GATE_TIMEOUT_MS = 20_000;
/** What is kept of a gate's stdout and stderr; the rest is drained and dropped, so a chatty gate can't stall. */
export const GATE_OUTPUT_CAP = 64 * 1024;

/**
 * Run one gate: its argv with no shell, the input streamed to its stdin as UTF-8, its output drained while it runs,
 * and one deadline. A first element that isn't a real executable (a .cmd, .ps1 or shell-script shim) can't start
 * without a shell, so it fails to start, and the error says what to use instead.
 */
export function runGate(argv: string[], input: GateInput, timeoutMs = GATE_TIMEOUT_MS): Promise<GateRun> {
  return new Promise(resolve => {
    const run: GateRun = { gate: argv, phase: input.phase, ok: false, code: null, stderr: '', error: null };
    let settled = false;
    const finish = (patch: Partial<GateRun>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...run, ...patch });
    };
    let child: ReturnType<typeof spawn>;
    try { child = spawn(argv[0], argv.slice(1), { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { resolve({ ...run, error: startError(argv[0], e) }); return; }
    const timer = setTimeout(() => { child.kill(); finish({ error: `no answer in ${Math.round(timeoutMs / 1000)} s` }); }, timeoutMs);
    let kept = 0;
    child.stdout!.on('data', () => {}); // drained; a gate's stdout carries nothing the write reads
    child.stderr!.on('data', (chunk: Buffer) => {
      if (kept >= GATE_OUTPUT_CAP) return;
      const part = chunk.subarray(0, GATE_OUTPUT_CAP - kept);
      kept += part.length;
      run.stderr += part.toString('utf8');
    });
    child.on('error', e => finish({ error: startError(argv[0], e) }));
    child.on('close', code => finish({ code, ok: code === 0 }));
    // A gate may exit without reading its input; the broken pipe that leaves is its answer, not ours to report.
    child.stdin!.on('error', () => {});
    child.stdin!.end(Buffer.from(JSON.stringify(input), 'utf8'));
  });
}

function startError(exe: string, e: unknown): string {
  const code = (e as NodeJS.ErrnoException).code;
  const hint = code === 'ENOENT' || code === 'EINVAL'
    ? '; its first element must be a real executable (for a script, its interpreter: ["node", "gate.mjs"], ["pwsh", "-File", "gate.ps1"])' : '';
  return `could not start ${exe} (${code ?? (e as Error).message})${hint}`;
}

/**
 * The gates before a write, in order: the first that doesn't allow stops it. Exit 2 is a refusal; any other exit, a
 * failure to start or no answer in time refuses too, named, since a gate that can't say yes hasn't said yes.
 */
export async function gatesBefore(gates: string[][], input: GateInput, timeoutMs?: number): Promise<{ refused: GateRun | null; runs: GateRun[] }> {
  const runs: GateRun[] = [];
  for (const gate of gates) {
    const run = await runGate(gate, input, timeoutMs);
    runs.push(run);
    if (!run.ok) return { refused: run, runs };
  }
  return { refused: null, runs };
}

/** The gates after a write, every one: a failure is reported with its input, so it can be run again by hand, and changes nothing else. */
export async function gatesAfter(gates: string[][], input: GateInput, timeoutMs?: number): Promise<GateRun[]> {
  const runs: GateRun[] = [];
  for (const gate of gates) {
    const run = await runGate(gate, input, timeoutMs);
    runs.push(run.ok ? run : { ...run, input });
  }
  return runs;
}

/** Why a gate refused, in one line. */
export function refusal(run: GateRun): string {
  const name = run.gate.join(' ');
  if (run.error) return `gate ${name}: ${run.error}`;
  const said = run.stderr.trim().split('\n').slice(-3).join(' / ');
  return run.code === 2 ? `gate ${name} refused${said ? `: ${said}` : ''}` : `gate ${name} exited ${run.code}${said ? `: ${said}` : ''}`;
}
