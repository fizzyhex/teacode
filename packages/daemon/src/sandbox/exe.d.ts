// `import x from "./a.exe" with { type: "file" }` gives the embedded file's path.
declare module "*.exe" {
  const path: string;
  export default path;
}
