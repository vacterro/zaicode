// Resolution hook for the owned oracle. It maps the one package specifier the
// subject imports to a sibling stub, so the sandboxed run does not need the
// workspace's node_modules. Everything else resolves normally.
const CONTRACTS = new URL("./T529-contracts-stub.mjs", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@zcode/contracts") {
    return { url: CONTRACTS, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}