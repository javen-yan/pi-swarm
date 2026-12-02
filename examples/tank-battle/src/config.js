// Shared constants. Pixels + milliseconds. Everyone imports from here.

export const TILE = 32, COLS = 26, ROWS = 26;
export const VIEW_W = COLS * TILE /*832*/, VIEW_H = ROWS * TILE /*832*/;

export const PALETTE = {
  bg: '#0b0f17', floor: '#141821', floorAlt: '#171c26',
  brick: '#b45309', brickDark: '#7c3d06',
  steel: '#94a3b8', steelDark: '#475569',
  water: '#0ea5e9', waterDeep: '#0369a1',
  tree: '#15803d', treeLight: '#22c55e',
  ice: '#dbeafe',
  base: '#f59e0b', baseDark: '#b45309',
  player: '#22d3ee', playerDark: '#0e7490',
  enemy: '#f43f5e', enemyFast: '#a3e635', enemyPower: '#c084fc', enemyArmor: '#fb923c',
  bullet: '#fde047', shield: '#67e8f9',
  hudText: '#e2e8f0', hudDim: '#7c8899',
  accent: '#22d3ee', danger: '#f43f5e',
};

export const TANK = {
  size: 28, half: 14,
  playerSpeed: 140, enemySpeed: 72, fastSpeed: 132,
  bulletSpeed: 360,
  playerMaxBullets: 1, enemyMaxBullets: 1,
  playerFireCooldown: 240, enemyFireCooldown: 800,
  spawnShieldMs: 2000,
};

export const RULES = {
  lives: 3,
  enemiesPerStage: 16,
  maxOnField: 4,
  stages: 3,
  spawnIntervalMs: 2200,
};

export const SCORE = {
  basic: 100, fast: 200, power: 300, armor: 400,
  stageClear: 500, powerup: 200,
};
