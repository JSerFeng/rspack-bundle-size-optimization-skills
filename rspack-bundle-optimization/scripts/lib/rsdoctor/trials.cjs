// The compiler owns the lifetime of each trial. Only inspect its graph inside
// this awaited tap. Returning undefined releases the emitted compilation.
function applyTrials(compiler, inspect) {
  const hooks = compiler.webpack.experiments?.RsdoctorPlugin?.getCompilerHooks?.(compiler);
  if (!hooks?.optimizationTrial)
    throw Error('This Rspack build does not support the Rsdoctor optimizationTrial hook');
  hooks.optimizationTrial.tapPromise('RspackPageExperiment', async (compilation, timings) =>
    inspect(compilation, timings),
  );
}

module.exports = { applyTrials };
