const ASSET = /\.(png|jpe?g|gif|webp|svg)$/i;

export async function load(url, context, nextLoad) {
  if (ASSET.test(new URL(url).pathname)) {
    return { format: "module", source: 'export default "";', shortCircuit: true };
  }
  return nextLoad(url, context);
}
