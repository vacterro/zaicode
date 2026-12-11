// Registration entry for the T-507 regression pair: maps workspace packages
// into the tree being measured and bare packages to the toolchain tree.
import { register } from "node:module";

register(new URL("./t507-regression-resolver.mjs", import.meta.url).href);
