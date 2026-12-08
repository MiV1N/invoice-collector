# invoice-collector（Cloudflare Worker + R2 版本）

原 Flask 版本已改造为 Cloudflare Worker：

- `worker.js`：全部 API（`/records`、`/record/:id`、`/upload`、`/delete-file`、`/delete-record`、`/update-info`、`/file/:recordId/:filename`、`/download-record/:id`、`/mark-used`、`/admin/status`、`/admin/unlock`）
- `static/index.html`：通过 Workers Static Assets 托管
- R2 对象存储：文件放在 `archive/<recordId>/` 下，记录信息放在同目录的 `info.txt`
- 已支持：总金额 / 分组总金额 / 条目姓名、金额筛选（>= 目标值并升序）、管理图标解锁、手机端侧边栏抽屉、整单 ZIP 下载、已使用标记与使用备注
- 依赖 `fflate` 用于 Worker 内生成 ZIP，Wrangler 会自动打包

## 一、Cloudflare 后台需要配置什么

1. **创建 R2 存储桶**
   - 控制台：Cloudflare Dashboard → R2 Object Storage → Create bucket
   - 名称建议：`invoice-collector`（若改名，同步修改 `wrangler.toml` 里的 `bucket_name`）
   - 免费额度：10 GB·月存储；本项目用量通常够用

2. **创建 Worker 并绑定 R2**
   - 用 `wrangler` 部署时，`wrangler.toml` 会自动完成绑定，无需在控制台手动加
   - 如果手动在控制台建 Worker，则进入：Worker → Settings → Bindings → Add binding → R2 Bucket
     - Variable name 必须是 `BUCKET`
     - 选择第 1 步创建的 bucket

3. **配置静态资源**
   - 已在 `wrangler.toml` 中配置 `assets.directory = "./static"`，部署时自动上传
   - `run_worker_first = true`：所有请求先过 Worker，便于统一鉴权

4. **设置访问密码**
   - 当前默认访问密码为 `unisinsight`
   - 未登录访问会跳转到 `/login` 页面，页面按你的要求显示提示：`密码为:公司英文名u....t`
   - 登录成功写入 7 天有效的 HttpOnly 签名 Cookie；Basic Auth 仍可作为 API 回退（用户名 `invoice`）
   - 正式使用建议覆盖：`npx wrangler secret put ACCESS_PASSWORD`，输入新密码；默认密码写在代码里，公开仓库务必覆盖

5. **设置管理密码（解锁下载 / 删除 / 使用标记）**
   - 页面右上角锁形小图标点击后输入管理密码
   - 未解锁时只能查看记录、上传文件；解锁后可下载文件、整单 ZIP、删除文件、删除记录、标记已使用
   - 未配置 `ADMIN_PASSWORD` 时，管理密码复用访问密码（`unisinsight`）
   - 建议单独设置：`npx wrangler secret put ADMIN_PASSWORD`
   - 解锁后写入 8 小时有效的 HttpOnly 签名 Cookie，刷新页面仍保持解锁

6. **（可选）绑定自定义域名**
   - Worker → Settings → Domains & Routes → Add Custom Domain
   - 或在 `wrangler.toml` 里取消 `routes` 注释并填写你的域名（域名需托管在 Cloudflare）

## 二、本地部署命令

```bash
npm install
npx wrangler login
npx wrangler r2 bucket create invoice-collector   # 若控制台已创建可跳过
npx wrangler secret put ACCESS_PASSWORD           # 覆盖默认 unisinsight
npx wrangler secret put ADMIN_PASSWORD            # 可选：单独设置管理密码
npm run deploy
```

部署完成后终端会输出 Worker URL（如 `https://invoice-collector.<账号>.workers.dev`）。

本地调试：

```bash
npm run dev        # 默认使用本地模拟 R2
npx wrangler tail  # 查看线上日志
```

## 三、GitHub 自动部署（Workers Builds）

仓库已支持 Cloudflare Workers Builds：Dashboard → Workers & Pages → 你的 Worker → Settings → Builds → Connect GitHub 仓库即可。

配置建议：

- Branch：`main`
- Root directory：留空
- Build command：留空
- Deploy command：`npx wrangler deploy`
- Worker 名称必须是 `invoice-collector`（与 `wrangler.toml` 一致）

**必须提交到 Git 的文件**（缺 `static/` 会报 `Could not detect a directory containing static files`，缺 `package.json` 会导致 `npx` 现场下载 wrangler）：

```bash
git add README.md .gitignore worker.js wrangler.toml package.json package-lock.json static/index.html
git commit -m "Migrate to Cloudflare Worker with R2"
git push origin main
```

`ACCESS_PASSWORD` 等 secret 只放在 Cloudflare 后台，不要提交。

## 四、从旧版本地 archive 迁移（如有历史数据）

旧目录结构是 `archive/<recordId>/<文件名>` 和 `archive/<recordId>/信息.txt`，可按如下方式上传：

```bash
BUCKET=invoice-collector
find archive -mindepth 2 -type f -print0 | while IFS= read -r -d '' f; do
  rel="${f#archive/}"
  npx wrangler r2 object put "${BUCKET}/archive/${rel}" --file "$f"
done
```

`信息.txt` 会被上传为 `info.txt` 之外的内容也没关系：Worker 读取时若发现没有 `customMetadata`，会自动回退读取对象正文并解析，因此旧数据可直接显示。

## 五、限制与注意事项

- 单文件上限 20 MB、单次上传总大小 50 MB（Workers 免费版 128 MB 内存 + FormData 需整体驻留内存）。可在 `worker.js` 顶部调整 `MAX_FILE_BYTES` / `MAX_TOTAL_BYTES`。
- Workers 免费版：10 万请求/天、50 次子请求/请求；`getAllRecords` 用一次 R2 list（分页）拿到全部记录，不会随记录数增加子请求数。
- 记录信息中的 `remark` 在 metadata 里最多保存 1000 字符，完整内容仍写入 `info.txt`。
- 编辑已有记录时不允许修改「开票方名称」和「金额」（它们编码在记录 ID 里）；需要改就新建一条记录。
- 默认访问密码 `unisinsight` 写在 `worker.js` 中，仅为了方便开箱使用；部署到公网前请务必用 secret 覆盖。
- 管理解锁 Cookie 有效期 8 小时，过期后需重新输入管理密码。
- 整单 ZIP 下载会打包该记录下所有文件，并把记录信息 `info.txt` 以 `信息.txt` 名称一并放入。
- 手机上点左上角「📋 记录」展开侧边栏抽屉，点击条目后会自动收起并回到表单；已使用标记与使用备注保存在 `info.txt` 的 customMetadata 中。
- 旧的 `Dockerfile` / `compose.yml` / `requirements.txt` 已不再使用，保留仅供参考。
