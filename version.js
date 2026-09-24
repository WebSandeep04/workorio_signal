// Single source of truth for "which build is this." A plain incrementing
// number, not semver — this is a single-deployment internal tool with no
// external API consumers to signal breaking-vs-non-breaking changes to,
// so a plain counter answers the only question that actually matters:
// "is what's running right now the same as what I just downloaded, or
// not." Bump BUILD_NUMBER by 1 and update BUILD_DATE on every zip
// actually handed over, no matter how small the change — the point is
// provable difference, not how big the release feels.
// build 20 is done by sandeep
export const BUILD_NUMBER = 20;
export const BUILD_DATE = "2026-09-15";
