# @miorin/workspace-repositories

[English](README.md) | 中文

宿主无关的工作区仓库发现、`.dsh/repositories.json` 读写、纯文件系统未纳入探测/深扫，
以及面向 Git 与 Jujutsu 的共享「管理仓库」React 弹窗。

## 子路径

- `@miorin/workspace-repositories/core`：纯类型、上限常量、路径校验、错误码与深扫容器分组（零 Node/DOM/React）。
- `@miorin/workspace-repositories/node`：`.dsh/repositories.json` 原子读写、递归深度 1 Git/Jujutsu 仓库发现、
  纯 FS worktree 识别、极轻量深度 2 提示探针与按容器聚合的手动深扫。
- `@miorin/workspace-repositories/react`：可插拔 `<RepositoryConfigDialog>`、样式表工具、原语适配与八语词条。

## 开发与校验

```sh
pnpm install --frozen-lockfile
npm test
npm run check
```

设计边界与成功标准见 [DESIGN.md](DESIGN.md)。
