// doubleyoup#239: the signed R2 read passes `cache: "no-store"` to fetch. The Workers runtime
// accepts the fetch `cache` option only from compatibility_date 2024-11-11; an older date
// would make every R2 read fail. Guard both deploy configs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const MINIMUM_COMPATIBILITY_DATE = "2024-11-11";
const CONFIG_FILES = ["wrangler.toml", "wrangler.agency.toml.example"];

function compatibilityDateOf(configPath) {
  const configText = readFileSync(new URL(`../${configPath}`, import.meta.url), "utf8");
  const match = configText.match(/^compatibility_date\s*=\s*"(\d{4}-\d{2}-\d{2})"/m);
  assert.ok(match, `${configPath} has no compatibility_date`);
  return match[1];
}

for (const configPath of CONFIG_FILES) {
  test(`${configPath} compatibility_date allows the fetch cache option`, () => {
    const compatibilityDate = compatibilityDateOf(configPath);
    // ISO dates compare correctly as strings.
    assert.ok(
      compatibilityDate >= MINIMUM_COMPATIBILITY_DATE,
      `${configPath} compatibility_date ${compatibilityDate} is older than ${MINIMUM_COMPATIBILITY_DATE}`,
    );
  });
}
