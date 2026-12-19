// `import x from "./a.wasm" with { type: "file" }` gives the embedded file's path.
declare module "*.wasm" {
  const path: string;
  export default path;
}
declare module "*.ttf" {
  const path: string;
  export default path;
}
declare module "*.gif" {
  const path: string;
  export default path;
}
declare module "*.webp" {
  const path: string;
  export default path;
}
declare module "*.png" {
  const path: string;
  export default path;
}
declare module "*.svg" {
  const path: string;
  export default path;
}

declare module "*.wav" {
  /** The file's path (embedded in the compiled daemon): read it with Bun.file. */
  const path: string;
  export default path;
}
