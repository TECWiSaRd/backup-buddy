// Exclusion rules shared by the web app and the CLI.
//   "node_modules/"  a rule ending in "/" skips any folder with that name
//   "*.tmp"          other rules match file names; * and ? are wildcards

export const DEFAULT_EXCLUDES = ['.DS_Store', 'Thumbs.db', 'desktop.ini', '._*', '~$*', '*.tmp', '*.swp', 'node_modules/', '.git/', '.cache/', '__pycache__/', '.Trash/'];

function globToRe(glob) {
  return new RegExp('^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
}

export function makeExcluder(patterns) {
  const dirs = [];
  const files = [];
  for (const raw of patterns) {
    const p = raw.trim();
    if (!p || p.startsWith('#')) continue;
    if (p.endsWith('/')) dirs.push(globToRe(p.slice(0, -1)));
    else files.push(globToRe(p));
  }
  const fn = (path) => {
    const parts = path.split('/');
    const name = parts.pop();
    if (files.some((re) => re.test(name))) return true;
    return parts.some((seg) => dirs.some((re) => re.test(seg)));
  };
  fn.dir = (name) => dirs.some((re) => re.test(name)); // lets a directory walk skip whole folders
  return fn;
}
