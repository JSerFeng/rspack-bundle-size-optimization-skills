let coreUrl = null;
let pkgUrl = null;

export async function initialize(data) {
  coreUrl = data?.coreUrl ?? null;
  pkgUrl = data?.pkgUrl ?? null;
}

export async function resolve(specifier, context, nextResolve) {
  if (coreUrl && specifier === '@rspack/core') {
    return { url: coreUrl, shortCircuit: true };
  }
  if (pkgUrl && specifier === '@rspack/core/package.json') {
    return { url: pkgUrl, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
