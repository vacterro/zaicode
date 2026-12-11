// Test-only ESM loader.
//
// The UI imports image assets (`import url from "@/assets/x.png"`), which the Vite
// bundler resolves to a URL string. Plain `node --import tsx` has no such rule and
// throws ERR_UNKNOWN_FILE_EXTENSION, so any component test that mounts a real
// component reaching one of those imports could not run at all. Resolve image
// assets to an opaque data URL instead of skipping or stubbing the component.
const IMAGE = /\.(png|jpe?g|gif|svg|webp|avif|ico)$/i;

export async function load(url, context, nextLoad) {
  if (IMAGE.test(new URL(url).pathname)) {
    return {
      format: "module",
      shortCircuit: true,
      source: 'export default "data:image/png;base64,";',
    };
  }
  return nextLoad(url, context);
}
