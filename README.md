# Rspack Bundle Optimization Skill

A Codex skill for finding and reducing JavaScript emitted or loaded by Rspack,
Rsbuild, and Rspeedy projects.

Includes build capture, Chrome CDP coverage recording, source-map analysis, and
bounded evidence queries in the skill's `scripts/` directory.

## Install

```bash
npx skills add jserfeng/rspack-bundle-size-optimization-skills \
  --skill rspack-bundle-optimization
```

Add `--global` only for a global installation.

## Compare page bundles

The skill provides `rsdoctor optimize` for testing SplitChunks settings and
tree-shaking assumptions in one build. It requires Node.js 22.13+ and matching
Rspack JS and Node binding packages with [Rspack #18123](https://github.com/web-infra-dev/rspack/pull/18123).
The skill taps `RsdoctorPlugin.getCompilerHooks(compiler).optimizationTrial`.
The usual `RsdoctorPlugin` options and reporting hooks stay unchanged.

The baseline goes through the full production pipeline first. When `start`
returns, `emitted.outputPath` already contains its files. The response includes
raw, gzip and Brotli sizes for the known groups and a comparison of the replay
with the real pre-concatenation graph. Each candidate reuses native graph state.
`close` releases the hook and lets the compiler finish. `verify` also builds and
checks the selected candidate.

Run from the application directory. Set `skill` to the installed skill directory
and use its CLI in the current shell. Replace the example entry and imports
with the ones loaded by your page.

```sh
export PATH="$skill/scripts/bin:$PATH"
rsdoctor optimize --help
rsdoctor optimize start --entry main --groups './alpha,./beta'
```

Set `session` to the path returned by `start`. Inspect the baseline, compare
candidates and close the session when finished.

```sh
rsdoctor optimize config --session "$session"
rsdoctor optimize search --session "$session" --sizes 10000,20000 --format text
rsdoctor optimize close --session "$session"
```

To compare complete `optimization.splitChunks` replacements, run
`rsdoctor optimize search --session "$session" --splitChunks a.cjs --splitChunks b.json --format text`
before closing the session. Each file supplies an options object or `false`.
Omitted fields use Rspack defaults. Use a trusted CommonJS file for callbacks
and regular expressions. Keep the file unchanged until `verify` finishes.

Use one `search` per set of tree-shaking assumptions. The text table shows
page-level changes in pre-concatenation module bytes, duplicate bytes, chunk
and module counts, plus the internal round-trip time and candidate ID.
Use `rsdoctor optimize show --session "$session" --id "$candidate"` for details.
Both `search` and `fork` still return JSON when `--format` is omitted or set to `json`.

See the [command guide](rspack-bundle-optimization/references/rsdoctor.md) for
candidate export, page verification and inspecting each trial in your own script.

## License

[MIT](LICENSE).
