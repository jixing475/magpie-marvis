# 发版 SOP（Release SOP）

> 适用：本仓库的每一次版本发布。目标是「一处改动 → 一个 PR → 一次 tag → 自动发包」，不手工上 npm。
> 版本号规则：修 bug / 行为修正 = patch；新增能力 = minor；破坏契约 = major。

## 一、准备

1. 从最新主干开分支：`git fetch origin && git switch -c <fix|feat|docs>/<slug> origin/main`
2. 确认本地能跑通门槛（见第三节）。

## 二、改动

1. 只改必要文件；`src/` 改动要配对应 `tests/`。
2. `CHANGELOG.md` 顶部的 `Unreleased`（或最新段）写清楚：现象 / 根因 / 改动 / 影响面。
3. `package.json` 版本号按第一节的规则 +1（`npm version patch --no-git-tag-version` 即可，不要用它会自动打 tag 的形式）。
4. 涉及上游行为变化（如内容过滤、鉴权）时，在 `docs/incidents/` 留一份记录，PR 里引用。

## 三、本地门槛（缺一不可）

```bash
npm test                 # node --test，全绿
npm run check            # 仓库自带校验
node scripts/release.mjs --dry-run   # 打包内容体检：无多余文件、无本地绝对路径
```

`release.mjs` 的预演结果要贴进 PR，证明发包内容干净。

## 四、提交与 PR

1. `git push -u origin <branch>`
2. `gh pr create --base main`，描述包含：现象、根因、改动清单、测试输出、影响面与回滚方式。
3. 等 CI 全绿（本仓库四项：lint / test / check / 打包预演）。
4. **合并需要仓库负责人点头**；合并方式统一 squash。

## 五、发布

1. `git switch main && git pull --ff-only`
2. 再跑一次 `node scripts/release.mjs --dry-run` 预演（防止合并引入差异）
3. `git tag vX.Y.Z && git push origin vX.Y.Z`
4. tag 推送会触发 `.github/workflows/release.yml`：创建 GitHub Release（非草稿）+ 发布到 npm。

## 六、发布后核验

```bash
gh release view vX.Y.Z        # 非 draft
curl -s https://registry.npmjs.org/<pkg>/latest   # version 与 tag 一致
```

再核对一处：把发布包内 `src/hooks/loader.mjs` 的 sha256 与本地安装目录中同一文件的 sha256 比对，一致即说明分发包与仓库一致（防止打包漏文件或带进本地改动）。

## 七、硬规则

- 不在任何插件的安装目录（`node_modules/...`）里做长期修改：安装目录是发布产物，下一次更新会被覆盖；所有修复必须回流本仓库再发版。
- 不自行合并 PR、不自行扩大发布范围；发版前先出方案。
- 每次发布前备份上一版安装目录与配置（含校验和清单），作为回滚依据。
- `docs/incidents/` 的记录不发布到 npm 包内（`release.mjs` 打包白名单为准）。
