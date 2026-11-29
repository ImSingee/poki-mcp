// poki update. A source checkout fast-forwards its default branch and rebuilds; a package install
// (no .git of its own) is updated by the package manager that installed it, so it says how.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
export const updateUsage = 'Usage: poki update\nUpdate a clean checkout of its default branch, or show how to update an installed package.';

function git(...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error('Git could not inspect this checkout. Check that Git is installed and the repository is readable.');
  return result.stdout.trim();
}

// The branch origin names as its default: main upstream, master in this fork. A clone records it as
// origin/HEAD; without one, main.
function defaultBranch() {
  const result = spawnSync('git', ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { cwd: root, encoding: 'utf8' });
  return result.status === 0 && result.stdout.trim() ? result.stdout.trim().replace(/^origin\//, '') : 'main';
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.error || result.status !== 0) throw new Error(`${command} failed. Resolve the error above and run poki update again. The service was not restarted.`);
}

function packageInstructions() {
  const { name, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  return [
    `Poki MCP ${version} is installed as the npm package ${name}. Update it with the package manager that installed it:`,
    `  pnpm add ${name}@latest        (a global install: pnpm add -g ${name}@latest)`,
    `  npm install ${name}@latest     (a global install: npm install -g ${name}@latest)`,
    `An MCP client that starts npx -y ${name} mcp gets the newest release when its command names ${name}@latest.`,
    'A preview build of a pull request is installed from its pkg.pr.new URL, which the pull request names, for example:',
    `  npm install https://pkg.pr.new/ImSingee/poki-mcp/${name}@<pull request number or commit>`,
    'The service an MCP client started is replaced on its next call once it is idle; keep the same state directory. Run poki doctor afterwards to check this host. This installation was not changed.',
  ].join('\n');
}

export function runUpdate(args) {
  if (args.length) {
    console.log(updateUsage);
    return args.length === 1 && ['--help', '-h'].includes(args[0]) ? 0 : 1;
  }
  try {
    if (!existsSync(join(root, '.git'))) {
      console.log(packageInstructions());
      return 0;
    }
    if (realpathSync(git('rev-parse', '--show-toplevel')) !== realpathSync(root)) throw new Error('Poki must be at the root of its own Git checkout.');
    const branch = defaultBranch();
    if (git('branch', '--show-current') !== branch) throw new Error(`Update stopped: this checkout is not on ${branch}. Switch to ${branch} yourself before updating.`);
    if (git('status', '--porcelain', '--untracked-files=all')) throw new Error('Update stopped: this checkout has local changes. Commit or stash them yourself before updating.');
    console.log('Fetching Poki updates...');
    run('git', ['fetch']);
    console.log('Fast-forwarding Poki without overwriting ignored files...');
    run('git', ['merge', '--ff-only', '--no-overwrite-ignore', '@{upstream}']);
    console.log('Building Poki with ./bin/setup...');
    run('./bin/setup', []);
    console.log('Poki updated. A service an MCP client started is replaced on its next call once it is idle. A service you started with npm start (or a user service) keeps the old code: stop it and start it again.');
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}
