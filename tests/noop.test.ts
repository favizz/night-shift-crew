import { describe, it, expect } from 'vitest';
import { isNoOpDiff } from '../src/noop.js';

describe('isNoOpDiff', () => {
  it('returns true for a diff adding condition, comment, and closing brace', () => {
    const diff = `
diff --git a/file.ts b/file.ts
--- a/file.ts
+++ b/file.ts
@@ -10,1 +10,3 @@
+if (eagerDefaultPopup === null) {
+// Ignore popup blocking
+}
`;
    expect(isNoOpDiff(diff)).toBe(true);
  });

  it('returns true for a diff adding only a comment line', () => {
    const diff = `
+ // comment
`;
    expect(isNoOpDiff(diff)).toBe(true);
  });

  it('returns false for a diff removing a real import line', () => {
    const diff = `
--- a/file.ts
+++ b/file.ts
@@ -1,1 +0,0 @@
-import { unused } from "./x";
`;
    expect(isNoOpDiff(diff)).toBe(false);
  });

  it('returns false for a diff adding an if condition and return statement', () => {
    const diff = `
+if (x) {
+return;
+}
`;
    expect(isNoOpDiff(diff)).toBe(false);
  });

  it('returns false for an empty string', () => {
    expect(isNoOpDiff('')).toBe(false);
  });
});
