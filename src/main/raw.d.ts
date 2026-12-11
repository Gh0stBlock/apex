/** Vite inlines `?raw` imports as strings (vendored assets served by the main process). */
declare module '*?raw' {
  const content: string
  export default content
}
