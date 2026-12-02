import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { ApplyJobState } from '../types.ts';

export class BootstrapRunner extends EventEmitter {
  readonly #repoRoot: string;
  #state: ApplyJobState = {
    status: 'idle',
    command: '',
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    logs: [],
  };

  constructor(repoRoot: string) {
    super();
    this.#repoRoot = repoRoot;
  }

  getState(): ApplyJobState {
    return {
      ...this.#state,
      logs: [...this.#state.logs],
    };
  }

  startApply(configPath: string, extraArgs: string[] = []): ApplyJobState {
    if (this.#state.status === 'running') {
      throw new Error('An apply job is already running.');
    }

    const args = ['./bootstrap.sh', '--apply', '--config', configPath, ...extraArgs];
    const command = `bash ${args.join(' ')}`;

    this.#state = {
      status: 'running',
      command,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      exitCode: null,
      logs: [`$ ${command}`],
    };
    this.emit('state', this.getState());

    const child = spawn('bash', args, {
      cwd: this.#repoRoot,
      env: { ...process.env, TERM: 'dumb' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const appendLines = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        if (line.length === 0) continue;
        this.#state.logs.push(line);
        if (this.#state.logs.length > 2000) {
          this.#state.logs.shift();
        }
        this.emit('log', line);
      }
    };

    child.stdout.on('data', appendLines);
    child.stderr.on('data', appendLines);

    child.on('error', (err) => {
      const msg = `[ERROR] Failed to start bootstrap.sh: ${err.message}`;
      this.#state.logs.push(msg);
      this.#state.status = 'failed';
      this.#state.finishedAt = new Date().toISOString();
      this.#state.exitCode = 1;
      this.emit('log', msg);
      this.emit('state', this.getState());
    });

    child.on('close', (code) => {
      this.#state.exitCode = code ?? 1;
      this.#state.status = code === 0 ? 'succeeded' : 'failed';
      this.#state.finishedAt = new Date().toISOString();
      const summary = `[DONE] bootstrap.sh exited with code ${this.#state.exitCode}`;
      this.#state.logs.push(summary);
      this.emit('log', summary);
      this.emit('state', this.getState());
    });

    return this.getState();
  }
}
