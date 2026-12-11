// `import x from "./a.md" with { type: "text" }` gives the file's text (embedded when compiled).
declare module "*.md" {
  const text: string;
  export default text;
}
