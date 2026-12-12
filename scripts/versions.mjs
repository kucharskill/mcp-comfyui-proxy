export function nextVersion(previous, message) {
  const bumps = [...message.matchAll(/^Release-Bump:[ \t]*(\S+)[ \t]*$/gm)];
  if (bumps.length > 1) throw new Error('Use just one Release-Bump trailer.');
  if (!/^\d+\.\d+\.\d+$/.test(previous)) throw new Error('Invalid baseline version.');
  const [major, minor, patch] = previous.split('.').map(Number);
  switch (bumps[0]?.[1] ?? 'patch') {
    case 'patch': return [major, minor, patch + 1].join('.');
    case 'minor': return [major, minor + 1, 0].join('.');
    case 'major': return [major + 1, 0, 0].join('.');
    default: throw new Error('Unknown Release-Bump value.');
  }
}
