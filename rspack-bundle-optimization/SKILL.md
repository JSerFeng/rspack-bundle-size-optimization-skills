---
name: rspack-bundle-optimization
description: Optimize JavaScript emitted or loaded by Rspack, Rsbuild, or Rspeedy. Use for bundle-size audits, optimization changes, tree-shaking, splitChunks, ECMAScript targets, browser loading analysis, FCP/LCP verification, or comparing page scenarios from known ChunkGroups with Rsdoctor.
---

# 优化 Rspack 页面与产物体积

从用户要优化的页面和动作开始。例如「进入会话到输入框可用」和「首次打开文档」是两个场景。先确认各自的完成条件、已有证据和目标指标。如果用户只给了页面、路由或笼统的优化目标，由 Agent 自己查看项目路由、动态加载代码和构建配置，找出对应的入口与异步加载模块（缺少真实页面加载记录时在结论中注明为静态路径假设），不要反过来让用户提供打包器内部参数。由 Agent 找到项目的生产构建命令，管理实验和清理工作。用户无需启动服务或操作会话。只讨论方案时不改代码。

## 用已知页面场景筛选候选

优化 SplitChunks 或验证 Tree Shaking 假设时，优先读已有场景清单和构建索引。已知加载的 ChunkGroup 且项目使用的 Rspack JS 包和 Node binding 支持 Rsdoctor 实验时，按 [Rsdoctor 实验命令](references/rsdoctor.md) 将本 Skill 的 `scripts/bin` 加到当前 shell 的 `PATH` 开头，使用 `rsdoctor optimize`。确定候选之前不访问网页、不录制请求、不注入页面 runtime。优先通过临时配置注册插件并传 `--config-plugin`。保留生产优化配置，启动一次构建，后续在同一次编译中搜索。`start` 返回时基线已写到 `emitted.outputPath`。先核对 `emitted.graphError`，差异不为零时查清原因再解释收益。`emitted.measurement` 给出已知组对应文件的实际体积，不能当作浏览器加载记录。

1. **固定页面范围。** 用截至业务就绪点实际触发的入口和异步 group 共同定义 `initialSize` 的范围。不能只取 initial chunks。不同场景单独计分。缺少加载证据时只能标为假设，不能从文件共用关系猜出唯一加载路径。缺失或匹配到多个 group 时停止给该场景打分。
2. **先解释浪费。** 用 `rsdoctor optimize config --session "$session"` 读取当前编译的 `splitChunks`，用 `--id` 选定候选。看 `duplicates` 中最大的重复模块，确认哪些 group 同时加载它。结合 `query.cjs chunks`、各 origin 的依赖和项目的 cacheGroups，区分重复打包和固定名称导致的无关代码加载。前者可试共享拆分，后者优先查合并原因，避免盲调阈值。
3. **批量比较分包方案。** 优先用 `rsdoctor optimize search --session "$session" --splitChunks a.cjs --splitChunks b.cjs --format text`。每个文件导出一份完整的 `optimization.splitChunks` 或 `false`，省略字段按 Rspack 默认值处理。要保留原有组，先用 `config --out a.cjs` 导出后再改。只试全局阈值时用 `--sizes 10000,20000`，也可在每份配置上批量试阈值。按体积和 chunk 增量筛选，用 `show --id` 和 `config --id` 分别查归因和生效配置。若分包不变，查组内覆盖、`minChunks`、`enforce` 和请求数限制。源码和 loader 变化需要新构建。详见[分包配置示例](references/rsdoctor.md#替换完整的-splitchunks)。
4. **单独检验 Tree Shaking。** `reviewSideEffects` 只提供调查线索。用下文的导出链和源码检查核实顶层初始化、样式、注册及传递副作用。仅对明确的 JS/TS 文件试验 `sideEffects: false`，先用 `fork --format text` 独立计分，再用 `search --from "$treeId" --sizes "$sizes" --format text` 批量试分包。依赖优化、重建 ChunkGraph、分包依次执行。同一组标纯假设下替换分包配置时复用分包前的图。绝不按低覆盖率或体积收益自动标纯。
5. **比较并淘汰。** 逐场景取 group 的 chunk 并集，模块在每个包含它的 chunk 中各计一次。比较相对原版和父候选的 `sourceBytes`、`duplicateBytes` 与 chunk 数，给首屏及首次交互分别做 `replay`。例如两个异步组共享一份依赖时，抽公共包可能让同时加载两组的页面少下一份，而单独访问任一组只会多一个请求。淘汰没有收益或有未解决行为风险的候选。体积和请求数相互冲突时说明取舍。
6. **只验证入选方案。** 图上字节是拼接前的 `module.size()`，chunk 数也只是请求数的近似。无合适候选就 `close`。选定后才用 `verify` 结束实验、独立构建入选方案并验证两版页面。检查图与同阶段真实构建的差异、就绪条件、缺失和新增文件、错误、逐文件 raw/gzip/Brotli 及交互回退。若将改动写入项目，还要验证落地配置。明确区分估计、产物测量和真实页面结果。

如果当前 Rspack 缺少 `RsdoctorPlugin.getCompilerHooks(compiler).optimizationTrial` 或配套的 Node binding，沿用下文的构建索引与源码分析，注明跳过的实验。不要为每个猜想发起完整构建。针对单项实验，按用户指定范围报告依据、收益、代价和未验证项。完整审计仍需逐项执行下文所有检查和交付要求，实验评分不能替代导出链、源码或覆盖率证据。

## 完整审计与实测

按项目需要接入[数据收集插件](references/data-capture.md)。默认使用本 Skill 的 `scripts/capture-plugin.cjs` 保存构建，`scripts/record.cjs` 连接 Chrome 录制 coverage，再用 `scripts/query.cjs index` 完成 sourcemap 分析和建库。通过 `status`、`chunks`、`modules`、`module`、`source`、`refs`、`chain` 按需查询，详见 [query-cli.md](references/query-cli.md)。检查失败时尝试修复后重试。

在生产条件下开启 `providedExports`、`usedExports` 和 `innerGraph`。单独分析 export usage 时关闭 `concatenateModules` 以保留模块边界。诊断构建与生产测量分开，不能混用两者的索引或产物。

如果改动影响首屏，在选定候选后、落地修改前，先用原版生产产物跑 `scripts/scan.cjs` 留下 FCP/LCP 基线。优化后在相同生产条件、页面和就绪点加 `--against` 复测，见[首屏耗时对比](references/data-capture.md#首屏耗时对比)。耗时测试和 coverage 录制分开跑。若无法访问页面或取得基线，照常输出体积和归因分析，并注明未实测的指标。

## 检查 Chunk 是否包含非必要 Module

由 SplitChunks 的 `name` 配置或 `webpackChunkName` 注释产生的 Chunk 可能是由多个 Chunk 的 Module 聚合，这种 Chunk 可能包含有不必要的体积加载。
设法访问到 Rspack 配置，给 Rspack 配置中增加一个插件访问所有的 Chunk Group 中所有的 chunks，收集到他们包含的所有 modules。
一个 Chunk Group 可能有多个 origins，每一个 origin 代表一个入口 module，如果是由 `name` 或 `webpackChunkName` 形成的 Chunk Group，他们的 origins 就可能有多个，分别分析各个 origin 的静态依赖 module，会分别形成不同的 module 图，页面真正需要的 module 取决于页面是从哪一个 origin 开始执行的。例如 entry 用 `import()` 依赖了 A、B，然后用 `webpackChunkName` 或者 `cacheGroup.name`，生成了一个包含 A、B 所有 modules 的 Chunk，假设从 A 开始执行的话，那 B 的 modules 就是非必要的，可以从 coverage 数据中看到所有被执行的 origin 对应的 module factory，然后就能发现哪些 chunk 的哪些 module 是某次启动实际需要的，哪些是不需要的，把这些收集起来报告给用户，可以让用户通过删掉 `__webpack_chunk_name__` 或 `cacheGroup.name` 来优化这部分。

实现上可以直接运行 `scripts/query.cjs chunks --db <index.sqlite>` 识别标有 `[MULTI]` 的多 origin Chunk Group，再用 `chunks --group <groupId>` 查看每个 origin 的执行状态以及仅从“未执行 origin”静态可达的候选非必要 module。确认是非必要 module 后，再排查原因（如 `__webpack_chunk_name__` 或 `cacheGroup.name` 配置），报告给用户。

## 分析 export usage

拿到页面执行的 coverage 后，分析各个模块的执行覆盖率情况，分析：

- 完全没有执行的 module
- 覆盖率较低的 module

可以按照覆盖率从低到高的顺序依次分析，优先处理完全没有执行的 module，然后再处理覆盖率较低的 module，用 cli 查询他的 export usage 数据，查询已使用的导出，然后查询对应的使用链，分析出是否是真的被使用。

除此以外还可以按照导出影响面范围排序依次分析，什么叫导出影响面，就是导出的使用链影响到的下游模块数量，将影响面大的模块全部分析完，结合 coverage 分析。

### 如何分析

在判断导出是否真的被使用，你需要去查询该导出所有的使用方，使用方可能会有非常多层级，每一层都要分析，是否当前层真的用到了对应的导出，怎样界定用到？以用户的视角去看，是用户的逻辑中就是想要以这样的方式去使用，而不是因为编译器或打包器的分析结果而误判、或是因为降级 polyfill 等代码会导致意外的编译器无法识别的访问等。

拿到 export usage 的 reference 中的每一层所有的 importer 都要分析，并且分析到每一条入边的根，所有根都分析好才算做这一个导出分析，要对所有可疑 module 的所有导出都进行分析。分析每一层的时候，你会得到 module 到 symbol 的信息，用 coverage 和 sourcemap 映射回源码，拿到这个源码然后去分析这个 symbol 是否是用户期望使用到的，才算做这一层的这一个 symbol 分析完。

当某个导出的 originExport 为 null 时，有下面几种情况：
- 正常的模块级使用	比如顶层初始化调用，不依赖某个具名导出是否被使用
- 没有导出归属分析结果	比如 innerGraph 关闭，或该模块因 eval 退出分析
- 因潜在副作用而保留	即使没有具名导出使用，初始化中的调用仍可能需要保留
- 无法确定 export * 的导出名称	按整个转导出关系保守记录
- 转导出的所属模块关联缺失	找不到对应模块时的保守记录，属于需要排查的异常情况
那你就需要去找到对应的源码的位置，然后检查是否是用户预期的被使用。只有所有的 root importer 和每一层的源码全部都分析完，才算完成对这一个导出的分析。你需要对所有低覆盖率的模块的所有导出都进行类似的分析，并且分析的时候要确认也去看每一层 importer 的源码，确保每一层导出的使用情况全部都被彻底验证后才算单个 export 的完成，单个module的所有 export 都被分析完才算这一个 module 分析完。要对所有低覆盖率的module都进行分析。没有分析完就不要停下工作，不要提前报告用户说已完成。

### 分析边界

仅使用本 Skill 提供的采集、查询和分析工具。
不得自行编写或运行替代逐条源码分析的归类、评分、判定脚本。
不得根据导出名、函数名、关键词或语法节点匹配，每条引用是否符合业务预期，必须由 Agent 阅读实际源码、结合原生 exportUsageGraph 逐层判断，并说明证据与理由。批量查询、遍历数量、名称匹配和自动标签均不能代替这个过程。

### 分析数量

覆盖率很低的所有 module 都需要走完这一套分析，但优先级你可以自行决定。

如果有任何入边没分析完，遇到了错误，都需要报告出来给用户，需要用户协助的时候询问用户，但仍要继续剩下的分析。如果你想要优化某个 module，先不要停止当前的分析过程，记录下优化的思路和待处理的模块，待所有需要分析的 module 全部分析完成后再进行优化。最终要让所有低覆盖且占用体积较大的 module 都做完所有的分析，并记录下所有的优化思路，最后尝试一个一个去优化，列一个表格记录下所有的分析结果，和改动 diff。

## namespace star export

观察是否有些导出的使用来自上游打包器对 `export * as ns from '@pkg'` 等 namespace 语义的提前物化。Rollup 可能生成 `Object.freeze({ __proto__: null, foo, bar })`，esbuild 可能生成结构化 export helper 加 getter map；Rspack 此时看到的是普通运行时对象，并且 Rspack 没有对象 tree shaking 能力，会导致整个包被使用，这种情况尝试获取该包的源码，从源码中引入对应导出也许有帮助。


## 纯副作用引入

查看是否有模块是纯因为 side effects 而被引入，这种模块的 exports 都没有被 used 或者 used unknown，这种模块也许可以完全删除。

所有的分析要结合真实 export usage graph 的数据，数据会提供某模块的导出所有上游的分支，某个export fn被上游class用到，而上游 class 又被 上游实例化，都可以通过这个数据得知。分析的时候是直接去分析该模块的源码，分析 export 是否真的确实被导出。

分析出有未使用的被误判时，想办法解决，例如 `@__PURE__` `@__NO_SIDE_EFFECTS__` 或者 `pure_functions` 等等，如果没有合适的办法解决，也想办法验证解决后的收益。

## 语法降级造成的优化效果不佳

通过将 swc-loader 或 babel-loader 的 target 配置成最新的 ecma 版本（需要注意如果配置了 env，swc-loader 会忽略 target），然后执行一次正常的构建，构建后查看体积是否明显降低，如果降幅明显，则继续检查是否有 module 数量的降低，因为更高级别的 ecma 等级可能让某些语法不再被 bundler 视为有副作用。如果发现 module 数量有降低，则记录下所有减少的 module，然后通过上一步的 export 和源码信息分析是什么语法降级导致优化没有了。

重点检查 dynamic import：比较转换前后 `import()` 结果的消费方式，确认 namespace
成员读取是否变成编译器无法识别的普通对象访问。根据当前版本支持的语法或导出提示，
优先尝试局部源码修改；需要批量处理时，再由 agent 编写适合当前项目的 loader。
只有能确认完整使用的导出集合时才添加导出限制，namespace 作为完整对象传递或动态取值
时不能仅凭局部读取推断。对转换后的代码验证行为，并通过生产 A/B 构建确认收益。

提高 target 的实验用于定位原因。调查结束后恢复项目原本的 target，再优化调查出的
模块，并通过生产构建验证最终修改满足实际支持的运行环境。

## 交付要求

交付前，先确认所有低覆盖率且占体积的模块都已查完：每个被用到的导出都要通过 `query.cjs` 追到最上层的引用位置，逐层看源码确认是否符合业务本意；记录下来的优化点也都要逐个验证完。若改动影响首屏，还需确认生产构建的压缩体积和 FCP/LCP 没有回退（任一项有回退先排查原因，不能直接算作收益）、相关交互正常。

把逐个模块的覆盖率、导出引用链和全部实验记录整理到单独的详细报告文件中，并同步保存一份结构化 `report.json`（包含结论状态、测量级别、各场景前后数据、推荐修改项与文件、已排除方案及原因、详细报告与索引文件路径）供其他 Agent 读取，不要把长篇模块排查过程直接堆在回复正文里。

直接回复给用户的内容要面向不熟悉打包底层的业务开发，用页面和业务代码的说法代替打包器内部术语（例如用具体的页面和操作代替 ChunkGroup，用页面加载的 JS/CSS 请求数代替 chunk 数，用文件之间的实际引用关系解释为什么某个大模块被带了进来、为什么改了不会坏），按以下四部分输出：

1. **结论**：直接说明建议修改哪几处（或建议保持现状），并注明当前数字是构建图估算、构建产物压缩后实测，还是浏览器首屏 FCP/LCP 实测。
2. **对页面的影响**：按具体页面和操作列出体积变化、JS/CSS 请求数变化（以及实测的 FCP/LCP 中位数变化），同时写明对其他页面的代价或取舍。
3. **具体修改与原因**：给出具体到文件的配置或代码 diff，用一两句话讲清楚代码引用上的原因，以及为什么这样改不影响现有功能。
4. **验证与排除项**：列出合入前需要检查的 1～2 个页面功能点；用两三行简述试过但被排除的方案和原因，避免重复尝试；最后附上详细报告文件和 `report.json` 的路径。
