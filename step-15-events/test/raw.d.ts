// Vite's "?raw" imports give a file's text, so tests in the Workers runtime (no
// file system) can read the policy documents the embed script loads.
declare module "*?raw" {
  const text: string;
  export default text;
}
