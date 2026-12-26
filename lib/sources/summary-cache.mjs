import { resolveCanonicalPath } from '../core/fs-browser.mjs';
import { SOURCE_EXTRACTOR_VERSIONS } from '../core/extractor-versions.mjs';

// One generation per scan. Never retain failed parses, full messages or deleted rows.
export function createSummaryCache(source) {
  const version = SOURCE_EXTRACTOR_VERSIONS[source] ?? '1';
  let records = new Map();
  return {
    snapshot: () => records,
    reset(seed = new Map()) { records = seed; },
    begin() {
      const previous = records;
      const next = new Map();
      records = next;
      return (file, stat, extract) => {
        const key = resolveCanonicalPath(file);
        const signature = JSON.stringify([version, file, stat.mtimeMs, stat.size, stat.dev, stat.ino, stat.ctimeMs]);
        const hit = previous.get(key);
        const value = hit?.signature === signature ? hit.value : extract();
        if (value && !value._skipped && !value._filtered && next.size < 8000) {
          next.set(key, { signature, value });
        }
        return value;
      };
    },
  };
}
