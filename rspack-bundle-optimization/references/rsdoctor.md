# 用 Rsdoctor 比较已知页面场景

## 启动条件

在应用目录运行，使用 Node 22.13+ 和本 Skill 的脚本依赖。将 `skill` 设为本 Skill 的绝对路径，在当前 shell 中优先使用随 Skill 提供的命令。

```sh
export PATH="$skill/scripts/bin:$PATH"
rsdoctor optimize --help
```

若 shell 不保留环境变量，可将下文的 `rsdoctor` 替换为 `node "$skill/scripts/bin/rsdoctor"`。先检查构建命令及 pre/post 脚本，避免上传、发布、清理或改写业务文件。工具重定向编译输出，无法隔离其他脚本或插件的副作用。

快速搜索依赖包含 [Rspack #18123](https://github.com/web-infra-dev/rspack/pull/18123) 的配套 JS 包与标准 Node binding。Skill 通过 `RsdoctorPlugin.getCompilerHooks(compiler).optimizationTrial` 提交假设，沿用原有报告 hooks 和选项。会话使用生产构建，关闭持久化缓存与增量编译，并自动挂载本 Skill 的 `BundleEvidencePlugin`。避免重复配置该插件。多编译器用 `--compiler client` 选中一个浏览器编译器。

优先通过临时 Rspack 配置注册普通插件。给同一次构建中的每个配置追加下列插件，保留原生产配置和插件。`skill` 是本 Skill 的绝对路径。

```js
const path = require('node:path');
(config.plugins ??= []).push(require(path.join(skill, 'scripts/lib/rsdoctor/probe.cjs')));
```

用 `--config-plugin` 告知工具由配置注册，传入实际使用该配置的构建命令。保持临时配置可用直到验证结束。项目自带的 Rspack 已支持 hook 时，这条路径无需预加载脚本或修改编译器原型。

```sh
rsdoctor optimize start --config-plugin --entry main --groups './alpha,./beta' -- pnpm exec rspack build --config "$tempConfig"
```

构建工具无法传入临时配置时，省略 `--config-plugin`。此时 CLI 通过 `NODE_OPTIONS` 预加载脚本，在 `RspackOptionsApply.prototype.process` 处自动挂载插件。若要指定本地 Rspack，`--core /abs/path/to/rspack/dist/index.js` 在两种模式下都会额外预加载脚本，重定向构建进程的 CJS 与 ESM 导入。若构建脚本覆盖 `NODE_OPTIONS`，可在 `--` 后直接传底层构建命令并把内存参数放到外层 `NODE_OPTIONS`。失败时读返回路径下的 `build.log`，缺少接口时回到常规审计。

## 选择一种输入启动一次

已有确定的场景时，可用 group 名、唯一 import 请求或稳定键。入口可在数组中或单独用 `--entry` 指定。列表很长或包含逗号时改用 `--groupFile` 传入 JSON 字符串数组。以下命令中的应用名、阈值和选择器都要替换成当前项目的值。

```sh
rsdoctor optimize start --entry main --groups './alpha,./beta' --route / --ready '#ready'
```

默认从项目推断包管理器并执行 build 脚本。需要自定义命令时在最后追加 `-- pnpm run build:prod`。命令与构建日志会保存在本地，避免在参数中放密钥。

若已有 `query.cjs index` 生成的索引，可以直接用该索引中的 group ID 或名称启动。不要传原始构建库。先核对版本、入口、场景和就绪点。`chunks --loaded` 只说明可能加载，多个 group 可能共用相同文件。工具通过项目目录、compiler、名称和 import origins 对应新图，不沿用旧 chunk ID。这些检查不能证明两次构建的输入完全一致。

```sh
node "$skill/scripts/query.cjs" status --db "$index"
node "$skill/scripts/query.cjs" chunks --db "$index"
rsdoctor optimize start --db "$index" --groups "$knownGroupIds" --ready "$ready"
```

保存响应里的 `session`。Rsdoctor 在分包前保留一份图快照，让基线正常经过分包、拼接、代码生成和写盘。`afterEmit` 中才开始实验，此时可以直接使用基线文件。先看 `start` 的三个字段。

- `emitted.outputPath` 是基线产物目录。`emitted.measurement` 按已知组对实际 JS/CSS 文件去重，给出 `files`、`raw`、`gzip` 和 `br`。这些数值取决于给定场景，未采集浏览器请求。
- `graph` 是在独立实验图上按原配置重跑得到的分数。候选始终与同阶段基线比较。
- `emitted.graphError` 对照实验基线和正常构建在拼接前的场景分数。若差值非零，先定位未参与重跑的插件或组映射差异，再判断是否能用于排序。

构建进程在实验 hook 中等待，`done` 和索引收尾尚未执行。十分钟无操作会释放会话，不能再添加新实验。只使用本次任务创建的私有目录。源码、配置、依赖、插件或环境变化后重新开始，工具只检查部分本地文件的大小和修改时间。

## 导出当前分包配置

在原项目目录运行。默认导出本次构建的基线，指定 `--id` 后导出该候选继承并修改后的配置。可以在 `close` 之后使用，无需再次编译。旧会话如果没有配置快照，需要重新 `start` 才能导出。

```sh
rsdoctor optimize config --session "$session"
rsdoctor optimize config --session "$session" --id "$candidate" --out splitChunks.json
rsdoctor optimize config --session "$session" --id "$candidate" --out splitChunks.cjs
```

默认 JSON 提供 `id`、`compiler` 和 `splitChunks`。快照取自编译器补齐默认值后的 JS 配置，保留原有 cacheGroups、禁用项和显式的组内阈值。指定 `--id` 可以检查整份替代配置和当前生效的阈值。标纯假设单独看 `show` 的 `settings.pure`。

JSON 用 `$type` 标记正则、函数、非有限数值和 undefined。函数源码仅用于阅读，导出文件可能含项目代码，请保留在私有目录。`--out` 只创建新文件，扩展名为 `.cjs` 时默认生成 CommonJS。也可用 `--format json` 或 `--format cjs` 指定格式，不传 `--out` 时写到标准输出。

要把 CJS 用于独立构建，在项目配置已具备原回调时调用导出的函数。它按原位置复用回调及其闭包，缺少回调时会报错。

```js
const applySplitChunks = require('./splitChunks.cjs');
config.optimization.splitChunks = applySplitChunks(config.optimization.splitChunks);
```

## 替换完整的 splitChunks

`--splitChunks` 接收文件路径。文件内容是完整的 `optimization.splitChunks` 值。传入新文件时丢弃此前的分包设置，包括未列出的业务 cache group 和父候选的全局阈值覆盖。缺省字段使用当前 Rspack 的默认值。传 `{}` 恢复 Rspack 默认分包规则，传 `false` 关闭分包。即使基线关闭了分包，也能试启用分包的候选。

例如将下面的方案保存为 `shared.cjs`，其中的路径和阈值按页面重复模块调整。

```js
module.exports = {
  chunks: 'all',
  minSize: { javascript: 12000, css: 0 },
  cacheGroups: {
    default: false,
    defaultVendors: false,
    shared: {
      test: /[\\/]shared[\\/]/,
      minChunks: 2,
      name: (_module, _chunks, key) => 'page-' + key,
    },
  },
};
```

```sh
printf 'false\n' > "$session/off.json"
rsdoctor optimize search --session "$session" --splitChunks shared.cjs --splitChunks "$session/off.json" --format text
rsdoctor optimize fork --session "$session" --from "$treeId" --splitChunks shared.cjs --format text
rsdoctor optimize search --session "$session" --from "$candidate" --sizes 8000,12000 --format text
rsdoctor optimize config --session "$session" --id "$candidate"
```

- `search` 可以重复传入 `--splitChunks`，加上 `--sizes` 时逐个配置测试每个阈值。`fork` 只接收一份配置，可用 `--minSize` 覆盖该配置的全局阈值。关闭分包的候选不能再指定阈值。表格里的 `typed` 表示按资源类型设置了阈值，`off` 表示关闭分包。
- `--from` 保留父候选的标纯列表。省略 `--splitChunks` 时继承父候选的分包设置。要在原项目配置上局部修改，可以使用 `config --out candidate.cjs` 后编辑，或导出同步函数 `module.exports = base => ({ ...base, chunks: 'all' })`。函数收到原始基线配置的副本。
- 纯数据可用 `.json`，也可直接传 `config` 导出的 JSON。JSON 里的函数仅在原基线的同一位置存在相同源码时复用，不执行函数字符串。新回调用可信的 `.cjs`，在编译进程里执行。导出的 CJS 若依赖候选文件里的回调，会引用原文件以保留闭包。
- 保留候选文件直到 `verify` 结束。改动文件后重新提交会得到新 ID。缓存校验候选文件本身，依赖文件和环境变化需要重新启动会话。避免在配置中依赖随机值或有状态的回调。

## 批量搜索和复用

同一组 Tree Shaking 假设下，一次传入多个 `minSize`。Agent 优先使用 `--format text`，每个阈值占一行。工具按传入顺序串行计算，复用分包前的图。只在需要解释收益、排查退化或查看分阶段计时时展开候选。

```sh
rsdoctor optimize search --session "$session" --sizes 10000,20000,30000 --format text
rsdoctor optimize show --session "$session" --id "$candidate"
rsdoctor optimize replay --session "$session" --id "$candidate" --entry main --groups './alpha'
```

表头中的 `pure` 是当前假定无副作用的文件数。`minSize` 单位为字节。`ΔsourceB`、`ΔdupB`、`Δchunks` 和 `Δmodules` 分别表示当前场景的模块总字节、重复字节、chunk 数和去重模块数相对基线的增量。差值为候选减对照，负值表示减少。传入非基线 `--from` 时，`vsParent` 各列给出相对该父候选的增量。`roundTripMs` 是内部请求往返毫秒数，命中缓存显示 `cached`。末列 `id` 可直接传给 `--from` 或 `--id`。

`search` 和 `fork` 省略 `--format` 或传 `--format json` 时保留原有 JSON 输出。文本模式保留完整的本地实验记录。`show` 查看具体模块和重复来源。`replay` 只在保存的图上换场景计分，也可传 `--db "$index" --groups "$otherGroupIds"`。不访问页面、不生成逐候选的产物或索引。

用 `module`、`refs`、`chain` 和 `source` 逐层检查导入者与初始化逻辑。下方的 `treeId` 是第一条命令返回的 ID。模块 ID 必须唯一匹配同一资源和 identifier。没有索引时可用 `--pure src/panel.js` 指定相对 compiler context 的精确路径。它只是假设实验，显式包元数据或规则可能使真实结果不同。

```sh
rsdoctor optimize fork --session "$session" --db "$index" --pureModule "$moduleId" --format text
rsdoctor optimize search --session "$session" --from "$treeId" --sizes 10000,20000 --format text
rsdoctor optimize fork --session "$session" --from "$treeId" --minSize 15000 --format text
```

`--from` 继承父配置，纯模块列表累加。回到未标纯的配置从 `base` 开始。完全相同的配置返回已保存结果，`reused` 为真时耗时属于首次计算。按同一组纯模块连续试不同分包方案可复用分包前快照，切换到另一组可能需要重建。首次保存快照的耗时记入 `timingsMs.snapshot`。分别列出 `restore`、`treeShaking`、`buildChunkGraph`、`optimizeChunks` 和 `extract`，再列 `roundTripMs`。初次建图已在进入实验前完成，零值表示本轮未重跑。

独立驱动执行 EnsureChunkConditions、按配置启用的 MergeDuplicateChunks、SplitChunks 和按配置启用的 RemoveEmptyChunks。其他优化器可能改变最终图。分包采用与项目配套的 Rspack 所支持的 `splitChunks` 选项。Tree Shaking 仍只支持明确的标纯假设。不能用试验图声称已经实测 concat、压缩或网络传输。

## 结束或验证

没有胜出候选时运行 `rsdoctor optimize close --session "$session"`，释放实验图并等待 `done`，返回 `bundle.index`，不启动浏览器。有候选时直接执行下列命令。

```sh
rsdoctor optimize verify --session "$session" --id "$candidate"
```

工具复用已经写出的基线产物，关闭会话后只为入选配置独立构建一次。用 `graphError.before`、`graphError.after` 分别检查两张实验图与对应真实构建同阶段的计分差异。差值非零先查原因，零值也只说明这些汇总指标相同。用本 Skill 的 `query.cjs` 查询 `bundle.before.index` 和 `bundle.after.index`。两者都只含构建数据。需要 coverage 或 FCP/LCP 时按[采集说明](data-capture.md)分开实测并匹配各自的构建。

默认在项目中解析 Playwright 并用隔离的本地 Chrome 分别加载两套产物，拦截外网。对于 `--route /chat` 这样的无扩展名页面路径，先找对应文件或目录下的 `index.html`，找不到时用产物根目录的 `index.html`，浏览器地址保留原路由。缺失的脚本、样式和接口请求不会回退到页面 HTML。

提供能代表业务就绪的 `--ready`。离线壳页面、network idle 均不足以证明登录后的业务可用。需要真实环境时，使用与这两份最终产物严格对应的 `--baseRequests` 和 `--requests`，均为去掉凭据和查询参数的 JSON 数组，如 `[["/assets/a.js",200]]`。已获授权且已打开的候选标签页也可用 `--cdp` 与 `--url` 替代第二份文件，Resource Timing 仅提供部分证据。不要改变浏览器设置。核对文件哈希、登录态、就绪点和首次受影响交互。

核对失败请求、页面错误、无法匹配或解释的资源、遗漏与新增文件。测量只累计匹配到的 JS/CSS 文件，每个文件只计一次，gzip 和 Brotli 都在本地逐文件按级别 6 计算。外部记录中的失败状态需另外核查。结果不能直接代表 CDN 传输量或页面耗时。若存在回退或行为风险，保留基线。会话可能包含路径、源码映射、构建日志和产物，保持私有。

## 在自己的脚本里读图

如果要自行选择候选和计分，可直接使用 Rspack 的实验 hook。Skill 的 [trials.cjs](../scripts/lib/rsdoctor/trials.cjs) 也通过这个 hook 工作。下面的例子在一次生产构建里先读取基线，再尝试一份独立分包配置。保留应用原有配置和插件。自定义脚本与 CLI 各自管理一次实验，同一编译器只挂载一次。

```js
config.incremental = false;
(config.plugins ??= []).push((compiler) => {
  let first = true;
  const { RsdoctorPlugin } = compiler.webpack.experiments;
  const { optimizationTrial } = RsdoctorPlugin.getCompilerHooks(compiler);
  optimizationTrial.tapPromise('PageTrial', async (compilation, timings) => {
    const chunks = [...compilation.chunks].map((chunk) => ({
      name: chunk.name,
      modules: compilation.chunkGraph.getChunkModules(chunk).map((m) => m.identifier()),
    }));
    console.log({ timings, chunks });
    if (first) {
      first = false;
      return { splitChunks: { chunks: 'all', minSize: 15000, maxInitialRequests: 12 } };
    }
    // 返回 undefined 时恢复最终图，随后执行 done。
  });
});
```

`config` 是应用的 Rspack 配置。第一次回调发生在基线写盘之后。回调可以异步返回完整的下一轮请求。返回 `{ splitChunks: options }` 整份替换，`{ splitChunks: false }` 关闭，`{}` 复用项目基线。快捷写法 `{ minSize: 15000 }` 仅修改基线全局阈值。直接使用 hook 时，这两个字段互斥。省略 `pure` 使用原副作用分析。标纯时提供模块的绝对路径数组。需要继承上一轮设置时，由脚本保留并再次传入。相同标纯列表可复用分包前的图。只在回调期间读取图，后续分析使用复制出的普通数据，不要保留 `Compilation`、`Chunk` 或 `Module` 对象。
