import { createRequire } from 'node:module';

// C-96 (#1761): the launcher of one ffmpeg or ffprobe run (sandbox.ts). It loads the kernel sandbox (apps/worker/native/sandbox.c), which bounds this
// process for good and then becomes the program (`run` returns only when it could not). Exit 70: nothing was run.
const [addon, config] = process.argv.slice(2);
try {
  const { memoryBytes, cpuSeconds, outputBytes, reads, executables, path, argv } = JSON.parse(config ?? '{}') as Record<string, unknown>;
  (createRequire(import.meta.url)(addon!) as { run(...args: unknown[]): void }).run(memoryBytes, cpuSeconds, outputBytes, reads, executables, path, argv);
} catch (error) { process.stderr.write(`unconfined: ${(error as Error).message}\n`); }
process.exit(70);
