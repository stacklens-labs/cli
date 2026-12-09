/** `import text from "../skill/SKILL.md?raw"`: vitest reads it natively, build.mjs inlines it. */
declare module "*?raw" {
  const text: string;
  export default text;
}
