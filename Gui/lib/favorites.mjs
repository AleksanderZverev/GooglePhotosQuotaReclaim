import { listFavoriteItems } from './rpc.mjs';

// Fetch the complete snapshot before changing any items. Unknown is not false.
export async function snapshotFavorites(cdp, tokens, items) {
  const originals = items.filter(item => !item.trashedAt && !item.reuploadComplete);
  if (!originals.length) return;
  const favorites = await listFavoriteItems(cdp, tokens);
  const mediaKeys = new Set(favorites.map(item => item[0]));
  const dedupKeys = new Set(favorites.map(item => item[3]));
  for (const item of originals) {
    item.isFavorite = mediaKeys.has(item.mediaKey) || Boolean(item.dedupKey && dedupKeys.has(item.dedupKey));
  }
}
