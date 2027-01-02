# @miorin/workspace-repositories

[English](README.md) | 中文

宿主无关的工作区仓库发现、`.kanon/repositories.json` 读写、纯文件系统未纳入探测/深扫，
以及面向 Git 与 Jujutsu 的共享「管理仓库」React 弹窗。

## 子路径

- `@miorin/workspace-repositories/core`：纯类型、上限常量、路径校验、错误码与深扫容器分组（零 Node/DOM/React）。
- `@miorin/workspace-repositories/node`：`.kanon/repositories.json` 原子读写、递归深度 1 Git/Jujutsu 仓库发现、
  纯 FS worktree 识别、极轻量深度 2 提示探针与按容器聚合的手动深扫。
- `@miorin/workspace-repositories/react`：可插拔 `<RepositoryConfigDialog>`、
  样式表工具、React Context 原语（`WorkspaceRepositoriesProvider`、
  `useWorkspaceRepositoryPrimitives`）与本地化格式化辅助函数（未传 `t` 时默认仅回退英语词条）。
- `@miorin/workspace-repositories/react/locales`：完整的八语词典聚合器与 `createWorkspaceRepoTranslator`。
- `@miorin/workspace-repositories/react/locales/<lang>`：按语言拆分的独立词典模块（`en`、
  `zh`、`ja`、`de`、`es`、`fr`、`pt`、`ru`）。

## 接入仓库设置

用 `vcs` 决定命令工具，用 `availableVcs` 判断能否提供只读 Git 视图。
对标有 `pendingGitMigration` 的仓库暂停自动记录。

将 `describeRepositoriesConfig` 的结果交给弹窗，保留其中的 `migration`。
将版本号和弹窗提交的规则传给 `saveRepositoriesConfig`。
用户明确确认后才发送 `migrate: true`，即使 `migration.gitPaths` 为空也需要确认。
保存后重新发现仓库。

通过 `<WorkspaceRepositoriesProvider primitives={...}>` 包裹 `<RepositoryConfigDialog>`，
或直接传入 `primitives` 属性来注入宿主 UI 原语，无需全局可变状态。
需要非英语文案时，请传入 `t`（例如从 `./react/locales` 导入 `createWorkspaceRepoTranslator(locale)`，
或基于 `./react/locales/<lang>` 构造宿主翻译函数）。

## 开发与校验

```sh
pnpm install --frozen-lockfile
npm test
npm run check
```

设计边界与成功标准见 [DESIGN.md](DESIGN.md)。
