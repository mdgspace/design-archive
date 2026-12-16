const SOCIAL_SIZES: Array<[number, number]> = [
  [1080, 1080],
  [1080, 1350],
  [1080, 1920],
  [1200, 628],
  [1200, 1200],
  [1200, 1500],
  [1920, 1080],
  [1600, 900],
];

const SOCIAL_NAME =
  /\b(social|post|instagram|ig|story|reel|tiktok|linkedin|facebook|twitter|threads)\b/i;

export function matchesSocialPostSizeOrName(n: {
  width: number;
  height: number;
  name?: string;
}): boolean {
  const w = Math.round(n.width);
  const h = Math.round(n.height);
  const sized = SOCIAL_SIZES.some(([sw, sh]) => Math.abs(w - sw) <= 2 && Math.abs(h - sh) <= 2);
  const named = typeof n.name === "string" && SOCIAL_NAME.test(n.name);

  return sized || (named && w >= 256 && h >= 256);
}
