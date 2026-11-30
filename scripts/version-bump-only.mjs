// Prints "true" when the changes from BASE to HEAD only bump the version (the "version" fields of
// package.json and package-lock.json) or edit CHANGELOG.md, as a release pull request does; else "false".
// Native e2e skips such changes: they can't change what the app does, and its jobs take about 50 min.
//   node scripts/version-bump-only.mjs <base> [head]    git revisions; head defaults to HEAD
import { execFileSync } from 'node:child_process';

const [base, head = 'HEAD'] = process.argv.slice(2);
if (!base) {
  console.error('usage: node scripts/version-bump-only.mjs <base> [head]');
  process.exit(1);
}
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });

// A file's JSON at a revision without its version fields (the lockfile has one at the top and one for the
// root package)
function withoutVersions(rev, file) {
  const json = JSON.parse(git('show', `${rev}:${file}`));
  delete json.version;
  if (json.packages?.['']) delete json.packages[''].version;
  return JSON.stringify(json);
}

const files = git('diff', '--name-only', `${base}...${head}`).split('\n').filter(Boolean);
const only =
  files.length > 0 &&
  files.every((file) =>
    file === 'CHANGELOG.md'
      ? true
      : ['package.json', 'package-lock.json'].includes(file) &&
        withoutVersions(base, file) === withoutVersions(head, file),
  );
console.log(only ? 'true' : 'false');
