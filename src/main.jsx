// Entry point. Swap the browser's small localStorage (~5 MB cap) for the
// IndexedDB-backed store BEFORE any app module loads, so every read and write in
// the app (and the cloud sync) goes through it. See src/storage/bigStorage.js.
import { installBigStorage } from './storage/bigStorage';

installBigStorage()
  .catch(() => ({ mode: 'native' }))
  .then(() => import('./boot.jsx'));
