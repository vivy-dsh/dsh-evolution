# retired：Evolution 的旧精炼引擎（只读归档）

2026-12-03 全量切换后，进化（refinement）只有一个引擎：`plugins/dsh-continual-harness` 的
native planner 加自动 gate。本目录只是**可回滚的档案**，没有任何代码从 `src/` 引用它，插件加载时
不会执行其中任何文件。

## 为什么退役

- 旧实现把「精炼」拆成两套自造调度：AutoDream 请求/会话（`dream.mjs`、`dream-session.mjs`、
  `dream-tool.mjs`）与白日梦窗口（`daydream.mjs`）。两者各自冻结快照、各自 stage 候选、各自
  维护生命周期，与 continual-harness 的 planner/审批/回滚形成两条真相。
- 2026-12-03 主人决定「全量切换，重新开始，别残留现在的老实现了」：引擎归
  `dsh-continual-harness`，Evolution 降级为只读观测 + 聚合审批。旧路由 `/dream/*` 和窗口调度
  同日移除，不再发布。
- 历史数据没有删除：`$DSH_HOME/evolution/dream/` 与 `$DSH_HOME/evolution/daydream/` 的 manifest
  仍被面板的「白日梦」页只读统计（归档条数/最后时间）。

## 原路径清单

| 归档文件 | 原路径 |
| --- | --- |
| `autodream/dream.mjs` | `plugins/dsh-evolution/src/dream.mjs` |
| `autodream/dream-session.mjs` | `plugins/dsh-evolution/src/dream-session.mjs` |
| `autodream/dream-tool.mjs` | `plugins/dsh-evolution/src/dream-tool.mjs` |
| `autodream/dream.test.mjs` | `plugins/dsh-evolution/tests/dream.test.mjs` |
| `autodream/dream-tool.test.mjs` | `plugins/dsh-evolution/tests/dream-tool.test.mjs` |
| `daydream/daydream.mjs` | `plugins/dsh-evolution/src/daydream.mjs` |
| `daydream/daydream.test.mjs` | `plugins/dsh-evolution/tests/daydream.test.mjs` |

归档的测试仍按原目录布局写死相对导入（`../src/...`），不能直接在当前位置运行。

同时退役的还有：`plugins/dsh-evolution/src/index.mjs` 里的创建/调度/dispose 接线、
`registerEvolutionHttp` / `registerEvolutionInternal` 的 `dream`/`daydream` 参数、
`cordis.patch.yml` 的 `dsh-autodream-preset` 行、根仓 `scripts/dream-refine.mjs`
（→ `scripts/retired/`）以及根仓 `tests/{dream-evolution,daydream-evolution,dream-preset,
dream-tool,dream-skill-install}.test.mjs`（→ `tests/retired/`）。

## 如何复活

1. 从备份分支取回文件（根仓与插件仓都有该分支/tag）：

   ```powershell
   git -C plugins/dsh-evolution checkout backup/pre-native-switch-20261203 -- src/dream.mjs src/dream-session.mjs src/dream-tool.mjs src/daydream.mjs tests/dream.test.mjs tests/dream-tool.test.mjs tests/daydream.test.mjs
   ```

2. 同时恢复 `src/index.mjs` 的创建/调度、`http.mjs`/`internal.mjs` 的参数、`cordis.patch.yml` 的
   preset 行，否则引擎没有入口。
3. 旧数据留在 `$DSH_HOME/evolution/{dream,daydream}/`，位置与格式未变；`/dream/*` 路由不再存在，
   需要一并恢复。
