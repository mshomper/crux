// The one side panel (plan Phase B): it holds the Board or Git, never both. Opening one closes the other.
export const PANELS = ['board', 'git'];
export const normalizePanel = p => (PANELS.includes(p) ? p : null);
// What a click on a panel's button asks for: that panel, or nothing when it is the one already open.
export const togglePanel = (current, which) => (normalizePanel(which) && current === which ? null : normalizePanel(which));
// The hidden flags of the two asides for a panel: exactly one is shown, or neither.
export const panelHidden = panel => ({ board: panel !== 'board', git: panel !== 'git' });
