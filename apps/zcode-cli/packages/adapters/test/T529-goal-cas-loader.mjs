// Registration entry: `--import` this file before the oracle runs.
import { register } from "node:module";

register(new URL("./T529-goal-cas-resolver.mjs", import.meta.url).href);