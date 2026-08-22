import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// -----------------------------------------------------------------------
// A bare toLocaleString() formats against the SERVER's locale during SSR and
// the BROWSER's during hydration. Those disagree, "25,000" versus "25.000",
// which is both a React hydration mismatch and a number the merchant did not
// ask for in their own currency-neutral count. Every formatter in this app
// pins "en-US" for that reason (app/lib/format.ts, the inventory totals on the
// Catalog and Square pages), and the two "first N variants" ceiling banners
// added with the 25,000-variant crawl cap did not. This keeps that from
// drifting again, because it is invisible in review.
// -----------------------------------------------------------------------

const APP_DIR = path.join(process.cwd(), "app");
const BARE_TO_LOCALE_STRING = /\.toLocale(String|DateString|TimeString)\(\s*\)/;

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      found.push(...sourceFiles(full));
    } else if (/\.tsx?$/.test(entry)) {
      found.push(full);
    }
  }
  return found;
}

describe("locale-dependent formatting", () => {
  it("never calls toLocaleString without an explicit locale", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(APP_DIR)) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, index) => {
        if (BARE_TO_LOCALE_STRING.test(line)) {
          offenders.push(`${path.relative(process.cwd(), file)}:${index + 1}`);
        }
      });
    }

    expect(offenders).toEqual([]);
  });
});
