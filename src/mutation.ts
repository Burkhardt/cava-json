// Kept outside the public protocol exports. Live deletions need an explicit owner.
export const removeProperty = new WeakMap<object, (keys: string[]) => void>();
