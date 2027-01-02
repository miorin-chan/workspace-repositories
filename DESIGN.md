# `@miorin/workspace-repositories` 产品设计

## 要解决的问题

在多仓库工作区（例如根目录通过 `.gitignore` 忽略独立子仓集合 `plugins/`、`packages/` 的工作区）中，
版本工作台（Repo Atelier）与代码量面板（冰山一角）等插件都需要回答同一个基础问题：
**当前工作区里有哪些受控的 Git / Jujutsu 仓库，应该在哪里发现它们，用户如何显式增删这些规则？**

如果每个插件各自维护一份仓库配置文件与一套管理弹窗，用户在多仓工作区里就不得不重复配置多遍，
还会出现「A 面板认出了这 84 个仓库，B 面板却看不见」的口径割裂。
本包将工作区仓库发现规则、`.kanon/repositories.json` 持久化、纯文件系统未纳入探测/深扫，
以及共享的「管理仓库」React 弹窗抽离为宿主无关的基础层，同时原生支持 Git（`.git`）与 Jujutsu（`.jj`）。

## 目标体验与边界

- **单一真源 `.kanon/repositories.json`**：
  - 存放于工作区 `<cwd>/.kanon/repositories.json`，保存 `scanDirectories`、`repositories`、
    可选的 `repositoryLimit`（1–1,000 或 `"unlimited"`，默认 50，默认值省略）。
  - 宿主插件专属的设置（例如版本工作台的 `batchScope`、`batchConcurrency`）留在各插件自己的配置文件中，不混入本文件。
  - 读写严格校验工作区路径包含边界，拒绝绝对路径、`..` 逃逸、符号链接别名，并用版本号守卫防止覆盖并发修改。
- **从目录识别工具**
  - 仓库管理只决定在哪里找仓库。同一目录从外层工作区、仓库根或子目录进入，工具始终一致。
    只有 `.git` 时使用 Git。有 `.jj` 时使用 Jujutsu，包括两种标记共存的仓库。
    列表、最近外围仓、直接定位、规则预览和手动深扫共用这一顺序。
  - 共置仓保留两种标记信息，方便宿主提供临时的 Git 只读视图。
    Jujutsu 无法运行时由宿主提示故障，禁止自动改用 Git 写入。
- **迁移旧工具偏好**
  - 仅读取旧配置时识别 `backends`。按旧格式严格校验每项的相对路径和工具名，拒绝重复路径或未知字段。
    旧值不参与工具选择，读取不改盘。
  - 管理窗口解释共置仓统一使用 Jujutsu，列出当前配置原选 Git 且现已共置的路径，`.` 表示工作区根。
    确认迁移前，宿主暂停这些仓库的自动记录。
    其他工作区独立读取自己的配置。
  - 用户勾选移除旧偏好后即可直接保存，也可同时修改发现规则。
    未确认时，修改宿主扩展设置也不能触发迁移。空列表和只含 Jujutsu 的旧配置同样需要确认。
    保存核对原版本，移除旧字段并保留其余规则。
- **轻量自动发现与递归深度 1 规则**：
  - 默认发现包含当前工作目录的最近外围仓、`cwd` 下直属深度 1 仓库，
    以及配置中 `scanDirectories` 的自身和直属深度 1 仓库、`repositories` 登记的精确路径。
  - 对位于工作区内的每一个已发现仓库，继续递归检查其自身的直属深度 1 子目录：
    若直属子目录本身也是 Git/JJ 仓库则纳入并继续向下，遇到非仓库目录立刻停止，绝不递归遍历源码树。
  - 顶层规则优先占用预算（`DIRECTORY_CHECK_MAX = 1,000`），
    递归深度 1 扩展使用独立有界预算（`NESTED_DIRECTORY_CHECK_MAX = 4,000`）与防环访问集，
    确保顶层规则不会被嵌套检查挤占。
  - **单目录自动扇出上限**：自动扫描工作区根目录或深度 2 提示探针检查未配置容器时，
    若单目录直属候选子目录超过 `AUTO_DIR_CHILDREN_MAX`（128），
    直接零 `lstat` 熔断跳过（工作区根自动发现熔断时复用 `truncation = 'directory-limit'` 引导用户手动配置或深扫，
    提示探针则安静跳过该超大容器以免饿死相邻目录）；
    已发现仓库内自动递归深度 1 展开时单目录上限为 `NESTED_DIR_CHILDREN_MAX`（64）。
    用户显式配置的 `scanDirectories` 与手动深扫不受该自动小阈值限制。
  - 通过纯文件系统读取 `.git` 文件指针与 `.jj/repo` 指针识别主仓、子模块与 linked worktree，
    无需启动 `git` / `jj` 子进程。
- **极轻量未纳入提示（`probeUnlistedHint`）**：
  - 仅窥探工作区根下未配置、非隐藏、非构建缓存的深度 1 容器目录（上限 32 个容器、总计最多 256 次标记检查），
    每个容器只要发现 1 个未纳入的深度 2 主仓即刻短路，耗时控制在毫秒级，供上层插件在面板中给出安静的非阻塞提示。
- **按容器目录聚合的手动深扫（`scanUnlistedRepositories`）**：
  - 仅在用户点击「管理仓库」弹窗中的「扫描未纳入的仓库」时按需运行。
  - 纯文件系统有界 BFS（跳过 `node_modules`、`.pnpm-store`、`target`、`dist`、`build`、
    `.next`、`.venv`、`.cache` 等噪音目录），在深度 ≥ 1 命中子仓根时停止继续钻入其源码树，
    自动去重与已纳入仓共享 `commonDir` 的 linked worktree，
    并将同一父目录下拥有 ≥ 2 个直属未纳入仓的路径聚合为容器目录建议，支持一键加入 `scanDirectories`。
- **宿主无关三层架构**：
  - `./core`（零 Node/DOM/React）、`./node`（窄文件系统端口 + 标准 `node:fs` 适配）、
    `./react`（基于 `@miorin/workbench-ui` 复用的可插拔 UI 原语与 IME 安全的 `ModalDialog` 外壳、
    可替换主题 token 前缀与轻量英语回退）；
    完整八语词典聚合器与单语词典分别位于 `./react/locales` 与 `./react/locales/<lang>`，
    使仅引入 `<RepositoryConfigDialog>` 的宿主不会被动打包其余语言。
    零 `@deepseek-ai/*` 依赖。
  - 共享 `<RepositoryConfigDialog>` 默认呈现统一的仓库规则、预览、加载上限、
    已发现仓库列表与手动深扫；支持通过 `primitives` 属性局部覆盖宿主 UI 原语（`null` 恢复本地回退），
    并通过 `renderExtra` 插槽承载宿主专属扩展控件。

## 成功标准

| 场景 | 可观察结果 |
| --- | --- |
| 配置文件校验与并发保护 | 仅接受工作区内的相对路径与合法字段；符号链接、越界路径、未知字段与过期版本写入均被拒绝并给出明确错误码。 |
| 递归深度 1 发现 | 当 `A`、`A/B`、`A/B/C` 均为 Git 或 JJ 仓库时全部发现；`A/src` 非仓库则立即停止；`resolveWorkspaceRepository` 与列表口径完全一致。 |
| 纯 FS worktree 与子模块区分 | Git linked worktree 与 JJ 链接工作区标记为 `linkedWorktree: true` 并解析到共享 `commonDir`；Git submodule 保持独立主仓口径。 |
| 极轻量提示与手动深扫 | 未配置 `plugins`/`packages` 时，`probeUnlistedHint` 以极少检查返回容器名；手动深扫跳过构建缓存，将多仓容器聚合为可一键加入 `scanDirectories` 的建议。 |
| 共置仓库 | 从不同入口识别到同一目录时均使用 Jujutsu，仓库列表没有工具选择器。 |
| 迁移旧配置 | 两个插件列出相同的受影响仓库。取消、未确认、格式错误或版本冲突时保留原文件。确认保存后，原有扫描目录、显式仓库与加载上限仍有效。 |
| 共享弹窗与零宿主耦合 | 版本工作台与冰山一角复用同一 `<RepositoryConfigDialog>`。`./core` 与 `./react` 无 Node 或 `@deepseek-ai/*` 依赖。 |
