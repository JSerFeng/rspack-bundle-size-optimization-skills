// Keep the trial protocol in the skill. The regular Rsdoctor report plugin
// and its hooks are independent of this compiler-local native plugin.
const name = 'rspack:rsdoctor/optimization';

function applyTrials(compiler, inspect) {
  const { createNativePlugin } = compiler.webpack.experiments;
  const { SplitChunksPlugin } = compiler.webpack.optimize;
  const Trials = createNativePlugin(name, (options) => options);
  let current;
  compiler.hooks.thisCompilation.tap(name, (compilation) => {
    current = compilation;
    compilation.hooks.optimizeTree.tap(name, () => { current = undefined; });
  });
  new Trials({
    // Resolve the final options after compiler defaults and user plugins.
    get splitChunks() {
      const split = compiler.options.optimization.splitChunks;
      if (!split) throw Error('Rsdoctor trials require splitChunks');
      return new SplitChunksPlugin(split).raw(compiler).options;
    },
    get mergeDuplicates() {
      return !!compiler.options.optimization.mergeDuplicateChunks;
    },
    get removeEmpty() {
      return !!compiler.options.optimization.removeEmptyChunks;
    },
    async onTrial(timings) {
      if (!current) throw Error('Rsdoctor trial outside the active compilation');
      return inspect(current, timings);
    },
  }).apply(compiler);
}

module.exports = { applyTrials };
