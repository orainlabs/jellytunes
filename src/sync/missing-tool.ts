/**
 * What a real-binary test does when FFmpeg or FFprobe cannot be run.
 *
 * Locally the test is skipped with a warning, so a developer without the
 * binary can still run the suite. In CI (the `CI` env var is set) a missing
 * tool is a failure: a skipped test there hides the regressions it exists to
 * catch.
 */
export function reportMissingTool(
  name: string,
  path: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const ci = env.CI !== undefined && !['', '0', 'false'].includes(env.CI.toLowerCase());
  if (ci) {
    throw new Error(`${name} not available at ${path}. In CI a missing tool fails the run.`);
  }
  console.warn(`[skip] ${name} not available at ${path}`);
}
