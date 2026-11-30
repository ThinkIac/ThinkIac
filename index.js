import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { installProfile } from './launcher/profile.mjs';

const base = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
try {
  const at = args.indexOf('--profile');
  if (at >= 0 && !args[at + 1]) throw new Error('--profile precisa de um arquivo JSON');
  const profileFile = path.resolve(at >= 0 ? args[at + 1] : process.env.THINKIAC_PROFILE || path.join(base, 'profiles/default.json'));
  const installed = await installProfile({ base, profileFile, update: args.includes('--update') });
  if (!args.includes('--install-only')) {
    const state = path.join(installed.home, installed.profile.name, 'state');
    const supervisor = args.indexOf('--supervisor');
    const mode = supervisor >= 0 ? args[supervisor + 1] || 'start' : null;
    const supervised = mode === 'run-if-available'
      ? Boolean(installed.profile.dependencies['@logos/supervisor'])
      : mode !== null;
    let entry = ['--import', 'dotenv/config', 'index.js'];
    if (supervised) {
      const supervisorCommand = mode === 'run-if-available' ? 'run' : mode;
      const supervisorRoot = path.dirname(state);
      const configFile = path.join(supervisorRoot, 'logos.supervisor.json');
      const config = JSON.parse(await readFile(path.join(installed.directory, 'logos.supervisor.json'), 'utf8'));
      config.services.Agent.cwd = installed.directory;
      if (mode === 'run-if-available') delete config.services.Agent.env;
      const temporaryFile = configFile + '.' + randomUUID();
      await writeFile(temporaryFile, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
      await rename(temporaryFile, configFile);
      const modulePath = installed.profile.paths?.['@logos/supervisor'] || 'packages/@logos/supervisor';
      entry = [path.join(installed.directory, modulePath, 'cli.cjs'), supervisorCommand,
        ...(supervisorCommand === 'run' ? [] : ['Agent']), '--root', supervisorRoot];
    }
    const child = spawn(process.execPath, entry, {
      cwd: installed.directory, stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      env: { ...process.env, LOGOS_DATA_DIR: process.env.LOGOS_DATA_DIR || state, DOTENV_CONFIG_PATH: process.env.DOTENV_CONFIG_PATH || path.join(base, '.env') },
    });
    child.on('message', message => process.send?.(message));
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
    child.on('error', error => { console.error(error.message); process.exitCode = 1; });
    child.on('exit', code => { process.exitCode = code ?? 1; });
  }
} catch (error) { console.error(`[profile] ${error.message}`); process.exitCode = 1; }
