export function pathBasename(path: string): string {
  const normalized = path.replace(/[\\/]+$/, '');
  const idx = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function pathDirname(path: string): string {
  const normalized = path.replace(/[\\/]+$/, '');
  const idx = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  return idx > 0 ? normalized.slice(0, idx) : '';
}

export function pathJoin(dir: string, name: string): string {
  if (!dir) return name;
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return `${dir.replace(/[\\/]+$/, '')}${sep}${name.replace(/^[\\/]+/, '')}`;
}

export function pathsEqual(left: string, right: string): boolean {
  let normalizedLeft = left.replace(/\\/g, '/').replace(/\/+$/, '');
  let normalizedRight = right.replace(/\\/g, '/').replace(/\/+$/, '');
  const windowsStyle = /[A-Za-z]:/.test(left) || /[A-Za-z]:/.test(right)
    || left.includes('\\') || right.includes('\\');
  if (windowsStyle) {
    normalizedLeft = normalizedLeft.toLowerCase();
    normalizedRight = normalizedRight.toLowerCase();
  }
  return normalizedLeft === normalizedRight;
}

export function pathStartsWithChild(path: string, parent: string): boolean {
  let normalizedPath = path.replace(/\\/g, '/');
  let normalizedParent = parent.replace(/\\/g, '/').replace(/\/+$/, '');
  const windowsStyle = /[A-Za-z]:/.test(path) || /[A-Za-z]:/.test(parent) || path.includes('\\') || parent.includes('\\');
  if (windowsStyle) {
    normalizedPath = normalizedPath.toLowerCase();
    normalizedParent = normalizedParent.toLowerCase();
  }
  return normalizedPath.startsWith(`${normalizedParent}/`);
}

/** True when `path` is `root` itself or lies inside it. */
export function pathIsWithin(path: string, root: string): boolean {
  return pathsEqual(path, root) || pathStartsWithChild(path, root);
}

/** `/Users/<name>/…` (macOS) or `/home/<name>/…` (Linux) shown as `~/…`. */
export function shortenHomePath(path: string): string {
  for (const home of ['/Users/', '/home/']) {
    if (!path.startsWith(home)) continue;
    const rest = path.slice(home.length);
    const slashIdx = rest.indexOf('/');
    return slashIdx !== -1 ? '~' + rest.slice(slashIdx) : '~';
  }
  return path;
}
