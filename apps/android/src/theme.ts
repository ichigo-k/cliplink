/** Shared palette, so every screen stays visually identical. */
export const C = {
  void: '#141414',
  raised: '#232524',
  input: '#1b1c1c',
  /** Cards are drawn with this outline rather than a fill. */
  edge: '#363938',
  text: '#f4f7f5',
  muted: '#9da5a1',
  /** Buttons, selected pills and icon discs. */
  mint: '#d9e8e1',
  mintPressed: '#bfd3c9',
  onMint: '#121715',
  green: '#6fe39a',
  amber: '#f0b95a',
  danger: '#ff8f8f',
  dangerBg: '#3a2020',
};

/** The device card. Dark text on the live one, light text on the idle one. */
export const LIVE_GRADIENT = 'linear-gradient(115deg, #3f9ccb 0%, #46c3c0 50%, #86efb8 100%)';
export const IDLE_GRADIENT = 'linear-gradient(115deg, #26343b 0%, #2a3f40 50%, #34483f 100%)';
export const DEEP_GRADIENT = 'linear-gradient(200deg, #2f86bb 0%, #2f7fb0 45%, #45b9b4 100%)';
