export function formatMapLabel(mapName: string): string {
  const trimmed = mapName.trim();
  if (!trimmed) return 'PBCup';
  const low = trimmed.toLowerCase();
  if (low === 'pbcup') return 'PBCup';
  if (low === 'builtin_speedball') return 'Speedball';
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}
