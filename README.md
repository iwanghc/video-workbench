# Frame · 视频编辑工作台

浏览器视频编辑工作台，支持多视频剪切与拼接、图片插入和叠加、封面、画面文字、分段倍速和字幕。字幕可以上传、手动转录或在本机自动识别，预览和导出使用同一套文字样式。没有数据库、账号、项目保存或历史列表。

开发者：wanghucheng。

## 部署教程

除安装系统工具、克隆仓库外，其余命令均在仓库根目录执行。前端、视频处理和本地字幕识别共用一个 HTTP 服务，默认监听 **`0.0.0.0:8001`**，无需单独启动前端，也无需 Node.js、数据库、云端模型账号或 API Key。

### 1. 运行环境

- **原生部署**：Linux、Python 3.11+，需要 Python 的 `venv` / `pip`。媒体处理依赖 Linux `memfd`；Windows、macOS 请使用下面的 Docker 方式。
- **视频工具**：FFmpeg 7+，包含 `ffprobe`、`libx264`；安装脚本可下载 Linux x86_64 / ARM64 静态版。其他架构请自行提供兼容 FFmpeg 及本地识别依赖。
- **首次安装需要联网**：下载 Python 依赖、FFmpeg、两款中文字体和识别模型。安装完成后，编辑和识别可以离线运行。
- **资源**：视频、提取音频和导出视频均在内存中处理；请按视频体积和并发任务预留内存。本地识别使用 CPU / int8，视频越长、CPU 越慢，识别耗时越长。

代码仓库不包含虚拟环境、FFmpeg 二进制、字体 TTF、识别模型、上传视频或测试产物；字体许可证保留在 `public/fonts/`。克隆代码后需要先执行安装脚本。

### 2. Linux 安装与首次启动

Ubuntu / Debian 可先安装基础工具；其他发行版请使用对应包管理器安装 Python 3.11+、venv、pip、Git 和 CA 证书。

```bash
sudo apt-get update
sudo apt-get install -y git python3 python3-venv python3-pip ca-certificates
python3 --version
```

确认 Python 版本至少为 3.11，然后克隆并安装。SSH 克隆需要当前账号已有仓库访问权限，也可将地址改为 `https://github.com/iwanghc/video-workbench.git`。

```bash
git clone git@github.com:iwanghc/video-workbench.git
cd video-workbench

# 安装 FFmpeg / FFprobe、思源黑体和思源宋体
python3 scripts/setup.py

# 创建项目 .venv、安装 faster-whisper、下载本地多语言 small 模型
python3 scripts/setup_asr.py

# 直接启动；整个工作台只需要此进程
python3 -m server.app --host 0.0.0.0 --port 8001
```

`setup_asr.py` 将依赖安装到 `.venv/`，将模型放在 `tools/asr-small/`，默认模型文件约 **484 MB**，首次下载可能较慢。不要在另一台机器直接复用 `.venv`，应重新执行安装脚本。服务用项目虚拟环境启动识别子进程，因此日常启动不必手动激活它。

启动后：

- 本机浏览器访问 **http://127.0.0.1:8001**。
- 局域网或其他设备访问 **http://服务器IP:8001**，请将占位文字换成服务器实际 IP。
- 检查服务：`curl http://127.0.0.1:8001/api/health`，正常返回包含 `"ready": true` 的 JSON。此接口检查 FFmpeg / FFprobe；识别模型是否可用需通过一次「自动识别」确认。
- 终端前台运行时按 `Ctrl+C` 停止。不要重复启动第二个进程占用其他端口；需要后台常驻时使用下面的 systemd 或 Docker。

自定义监听端口：

```bash
python3 -m server.app --host 0.0.0.0 --port 9000
```

监听所有网卡后，还需要在服务器防火墙和云安全组中放行**实际使用的 TCP 端口**。例如服务器已启用 UFW 时，可以执行 `sudo ufw allow 8001/tcp`。`0.0.0.0` 是监听地址，浏览器应访问实际 IP。

### 3. systemd 后台运行（Linux 服务器）

完成上面的安装后，先停止同端口的前台进程，再在仓库根目录执行以下命令。示例以当前登录用户运行服务；用户和项目绝对路径会写入服务配置，依赖项目安装好的 `.venv`。

```bash
WORKBENCH_DIR="$(pwd)"
WORKBENCH_USER="$(id -un)"

sudo tee /etc/systemd/system/video-workbench.service >/dev/null <<EOF
[Unit]
Description=Frame video editing workbench
After=network.target

[Service]
Type=simple
User=${WORKBENCH_USER}
WorkingDirectory=${WORKBENCH_DIR}
ExecStart=${WORKBENCH_DIR}/.venv/bin/python -m server.app --host 0.0.0.0 --port 8001
Environment=PYTHONUNBUFFERED=1
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now video-workbench
sudo systemctl status video-workbench --no-pager
```

日常管理：

```bash
sudo systemctl restart video-workbench      # 重启
sudo systemctl stop video-workbench         # 停止
sudo journalctl -u video-workbench -n 50 --no-pager
```

修改端口时编辑 `/etc/systemd/system/video-workbench.service` 中 `ExecStart` 的 `--port`，再执行 `sudo systemctl daemon-reload` 和 `sudo systemctl restart video-workbench`。systemd 保存的是服务启动/运行消息；应用不会记录请求、字幕或视频内容。

### 4. Docker 部署（Linux / Windows / macOS）

安装好 Docker Engine 或 Docker Desktop 后，在仓库根目录构建。镜像构建会下载字体、Python 依赖和本地模型，首次构建需要联网；启动容器后不再下载模型。

```bash
git clone git@github.com:iwanghc/video-workbench.git
cd video-workbench

docker build -t video-workbench:latest .
docker run -d \
  --name video-workbench \
  --restart unless-stopped \
  -p 8001:8001 \
  video-workbench:latest
```

访问 **http://服务器IP:8001**，Windows / macOS 本机使用 **http://localhost:8001**。不需要挂载视频目录或数据库卷；模型已经包含在镜像中。Docker Desktop 需要分配足够内存给其 Linux 虚拟机。

对外使用 9000 端口时，将映射改为 `-p 9000:8001`，然后访问 `http://服务器IP:9000`；容器内仍使用 8001。Docker 参数与行为可参阅[官方容器运行文档](https://docs.docker.com/engine/containers/run/)。

```bash
docker logs --tail 50 video-workbench
docker stop video-workbench
docker start video-workbench
# 删除容器后可用上面的 docker run 命令重新创建
docker rm -f video-workbench
```

### 5. 更新已部署版本

Linux / systemd 部署，在项目目录执行：

```bash
git pull --ff-only
python3 scripts/setup.py
python3 scripts/setup_asr.py
sudo systemctl restart video-workbench
```

安装脚本会复用已安装的字体、FFmpeg 和同版本模型；依赖或模型需要更新时会联网。前台部署用 `Ctrl+C` 停止旧进程，再重新运行启动命令。更新或重启前请先导出正在编辑的作品，当前会话没有项目保存。

Docker 部署：

```bash
git pull --ff-only
docker build -t video-workbench:latest .
docker rm -f video-workbench
docker run -d --name video-workbench --restart unless-stopped -p 8001:8001 video-workbench:latest
```

使用自定义端口时，重建容器仍需保留之前的端口映射。

### 6. 可选配置与故障排查

已有 FFmpeg 时可指定工具路径；本地已有兼容 faster-whisper 的模型目录时可指定模型：

```bash
FFMPEG_BIN=/path/to/ffmpeg FFPROBE_BIN=/path/to/ffprobe python3 -m server.app --port 8001
WORKBENCH_ASR_MODEL=/path/to/local-model python3 -m server.app --port 8001
```

这些是进程环境变量，程序不会自动读取 `.env` 文件。systemd 中可通过服务的 `Environment=` 配置，Docker 中可通过 `-e` 配置；容器外的模型目录还需挂载到容器内的指定路径。

也可用 `python3 scripts/setup_asr.py --model base` 安装较小的多语言模型；可选 `tiny`、`base`、`small`、`medium`，均安装到默认的 `tools/asr-small/` 目录。替换模型后重新开始识别即可，识别质量和资源需求取决于所选模型。

| 情况 | 处理方法 |
| --- | --- |
| `Address already in use` | 用 `ss -ltnp` 检查端口占用，停止原工作台进程或修改端口，避免重复启动。 |
| 本机能访问，其他机器不能访问 | 确认监听地址为 `0.0.0.0`，检查实际 IP、防火墙、云安全组及 Docker 端口映射。 |
| FFmpeg / 中文字体未安装 | 在项目根目录重新运行 `python3 scripts/setup.py`；指定外部 FFmpeg 时需同时提供 FFprobe。 |
| 自动识别提示依赖或模型缺失 | 重新运行 `python3 scripts/setup_asr.py`，检查 `.venv/` 和 `tools/asr-small/model.bin`，并确认运行用户可读取。 |
| Python 提示没有 `venv` / `ensurepip` | 安装与所用 Python 版本匹配的 venv 包后，重新运行识别安装脚本。 |
| 字体 / 模型下载失败 | 检查 GitHub、Hugging Face 和 PyPI 网络连接及 CA 证书，再重试安装；没有安装完成时不要跳过该步骤。 |
| 视频没有音轨或没有可识别语音 | 使用手动字幕或字幕文件导入；有语音时可选择正确的语言重试。 |
| 长视频处理慢或进程被系统终止 | 检查 CPU、可用内存及系统运行日志，减少并发或先裁剪视频；媒体全程使用内存。 |

当前服务没有登录认证；若部署为公网服务，应通过已有的访问控制入口限制访问。只需内部使用时，可将网络访问范围限定在内网。使用反向代理时，需要按视频大小设置请求体上限，并为导出和字幕识别留出足够超时时间。

## 编辑

1. 点击「打开视频」或拖入 MP4。使用播放按钮播放/暂停，点击或拖动播放线定位；拖动时预览实时跟随。← / → 逐帧移动。
2. 时间轴保持固定刻度，长视频横向滚动；播放线接近视口右侧时自动滚动。拖动播放线、裁剪或倍速选区到边缘后，即使鼠标停住也会继续横移。仅渲染可见范围的缩略图和刻度。「适应」切换到整段总览。
3. 视频两端的黄色手柄裁剪首尾，画面与播放线随手柄移动。也可输入裁剪时间，至少保留一帧。播放、识别和导出处理保留区间。「恢复完整视频」可重新使用区间外的内容。
4. 「新建文本」在当前帧添加默认 3 秒的画面文字。左侧可修改字体、字号、字重、下划线、间距、颜色、描边、背景、透明度、位置、旋转和显示时间。思源宋体未提供斜体，选用宋体时斜体禁用。
5. 画面中拖动文字移动位置；角点缩放，侧边点改变文本框宽度，上方圆点旋转，按住 Shift 按 15° 对齐。双击文字可直接编辑，Ctrl+Enter 结束。
6. 时间轴可拖动文字/字幕片段和两端边界。重叠片段分行显示。支持 Ctrl+C / V、Delete、Ctrl+Z / Ctrl+Shift+Z；macOS 使用 Command。输入框内保留正常文字编辑行为。

### 素材、剪切与封面

- 多选 MP4 可按选择顺序建立主轨。已有编辑时，用「素材与剪辑 → 追加视频」继续添加。素材库里的同一份视频可以反复追加。
- 在标尺上定位，点「在播放头分割」（素材面板内也可用 Ctrl / Command+B）。要剪掉中间一段，在两端各分割一次，选中间片段后删除，后续片段自动靠拢。拖片段换序、拖左右边缘调整素材入点和出点，也可用面板按钮和秒数输入框操作。
- 通过「导入图片」添加 PNG 或 JPG。在素材卡片点「用作片头」，图片会插入主轨开头，默认播放 2 秒，可调整时长。「插入全屏片段」在播放头插入默认 3 秒静音画面。「叠加到画面」沿用视频原声，可拖动画面中的图片或右下角调整大小，在图片轨调整出现时间。选中图片后可「铺满画面」。字幕显示在贴图上方。
- 「封面」支持截取含文字、字幕和贴图的当前画面，或上传 PNG / JPG；可调整裁切位置、缩放、标题。「下载封面图（JPG）」单独下载图片。「将封面插入视频开头」在主轨开头插入默认 2 秒的静音片段，之后可调整时长。
- 多素材剪辑沿用首个视频的画幅。单段默认完整显示，也可选择「裁切铺满」。导出统一为 30 fps H.264 / AAC。普通单视频继续使用原来的逐帧导出流程。编辑素材与封面保存在当前页面会话。
- 单次序列导出按引用上传素材，合计最多 1 GiB，主轨最多 400 段，序列成片最长 2 小时；视频、图片和片段中间结果在服务器内存中处理。

### 分段倍速

1. 点击「选择倍速片段」，在视频轨道拖出区间；紫色选区两端可再次拖动，也可输入开始和结束时间。
2. 选择 **0.5x、1x、2x、4x 或 8x**，点击「应用倍速」。可对多个区间分别设置；重叠部分使用最后一次设置。
3. 时间轴总长、刻度位置、后续字幕的时间和预览速度立即同步。比如将 6 秒视频中的第 1～3 秒设为 2x，成片变为 5 秒；原第 3 秒的字幕移动到第 2 秒，仍对应原来的画面。
4. 点击视频轨道底部的倍速标记，可重新选中该段。对选区应用 1x 恢复原速，「全部恢复 1x」清除所有倍速。所有倍速编辑可撤销/重做。

倍速按原视频帧绑定，字幕和文字继续跟随相同画面；时间输入和字幕文件导入使用**当前编辑后时间轴**。裁剪区间外仍显示暗色源内容，便于重新拉长恢复。播放器总时间显示完整编辑时间轴，裁剪栏展示实际保留成片时长。

### 字幕

点击左侧「字幕」，选择一种添加方式：

- **上传字幕**：SRT 或 VTT，支持 UTF-8（含 BOM）及常见 GB18030 中文编码。导入后追加到当前字幕列表，不清空已有文字或字幕；可撤销。时间按当前编辑后的时间轴匹配，保留区间外条目不导入，跨边界条目截取交集。无效文件整体拒绝。
- **手动转录**：在左侧逐条填写字幕，修改每条开始/结束时间；点击「添加下一条字幕」继续。默认最多 3 秒，遇到已有字幕会寻找后面的可用区间。点击编号跳到对应画面，点击垃圾桶删除。
- **自动识别**：选择语言（也可自动检测），点击「开始识别」。使用保留片段的原始声音识别，已有倍速不会降低识别时的声音质量；结果再映射到编辑后的时间轴。识别结果追加为普通可编辑字幕，支持修改、拖动、删除和撤销。无音轨会提示；没有检测到可识别语音时不会创建空字幕。

「字幕内容」显示逐条编辑列表；「字幕样式」复用画面文字的全部样式控制。默认样式和画面位置应用到全部字幕；取消勾选后仅修改所选字幕，普通画面文字保持独立。字幕以蓝色片段显示在时间轴。

点击「导出视频」下载 MP4。字幕直接写入画面，成片播放器不能单独关闭字幕。导出失败时保留编辑，可重试。

## 数据与媒体处理

- 浏览器仅保留当前会话的文件引用、字幕、倍速和最多 100 步撤销状态；没有 LocalStorage、IndexedDB 或历史记录。刷新/关闭页面后清空。
- 视频、提取音频、字幕 PNG 和输出 MP4 在 Linux `memfd` 匿名内存文件中处理；没有上传目录、临时媒体文件、任务数据库或请求日志。每个请求结束时关闭相关内存文件。识别在独立子进程中运行，结束后释放模型、音频和结果；用户主动下载的文件由浏览器保存。
- 只将视频发送到当前启动的工作台服务。自动识别在服务器本机运行，不将音频发送到第三方。持久保留的仅是程序、依赖、字体和识别模型。
- FFprobe 提取真实帧时间戳，支持可变帧率；编辑用源帧索引，显示时间用各段倍速积分换算。字幕采用 `[开始帧, 结束帧)`，时间输入自动对齐最近的有效帧边界。
- 可变帧率视频在内存中生成保留时间戳、按显示顺序编码的预览，避免浏览器定位到错误的 B 帧。导出使用原始视频。
- 原分辨率 H.264 导出；视频仍会重新编码，像素不保证和原视频完全一致。没有裁剪/倍速时直接复制音轨；裁剪或倍速时按画面同步截取、变速并编码为 AAC，倍速保持声音音调。
- 限制：单个视频 1 GB、最高 4096 × 4096、文字和字幕合计最多 300 条、每条 5000 字符、最多 100 个倍速片段；单次自动识别最多 60 分钟。全内存处理的峰值内存随媒体大小增长。推荐使用当前 Chrome / Edge 和 H.264 / AAC MP4。

## 验证

```bash
npm install
npm test
# 首次浏览器测试安装 Chromium
npx playwright install chromium
# 保持服务运行，再执行
WORKBENCH_URL=http://127.0.0.1:8001 npm run test:browser
WORKBENCH_URL=http://127.0.0.1:8001 npm run test:features
WORKBENCH_URL=http://127.0.0.1:8001 npm run test:sequence
# 需要已安装本地识别模型；测试语音从 whisper.cpp 官方仓库读取到内存
WORKBENCH_URL=http://127.0.0.1:8001 npm run test:recognition
```

已有 Chromium 可用 `CHROMIUM_PATH=/path/to/chrome` 指定。没有 jsdom 或 FFmpeg 时对应测试明确跳过。

多素材浏览器用例覆盖 10 秒与 8 秒视频拼接、删除 3 秒中段、透明贴图、全屏插图、封面 JPG 和 2 秒片头，并解码验证 15、18、20 秒的 MP4。

测试包含帧对齐、撤销重做、分段倍速覆盖/合并、五档速度时间映射、SRT/VTT 解析、UTF-8 流拆包与错误、真实 FFmpeg 变速及音调、VFR + 裁剪 + 字幕组合、延迟首帧、音画时长，以及真实鼠标操作、逐条字幕/统一样式/导入/导出、自动识别和移动端布局。

浏览器截图及验证报告位于 `test-results/`，测试视频在内存中生成，下载的测试成片核验后删除。前两组浏览器报告为 `browser-verification.json` 和 `features-verification.json`，识别报告为 `recognition-verification.json`。

## 文件

```text
index.html                 工作台页面
src/app.js                 编辑、播放、字幕、倍速、时间轴和导出
src/core.js                帧对齐、速度映射、字幕导入和撤销
src/render.js              共用文字排版及 PNG 绘制
src/api.js                 进度、识别结果与 MP4 流解析
src/style.css              响应式样式
server/app.py              单端口无状态 HTTP 服务
server/media.py            内存视频解析、变速及合成
server/recognition.py      本地语音识别及临时子进程
scripts/setup.py           FFmpeg 和字体安装
scripts/setup_asr.py       识别依赖和模型安装
requirements-asr.txt       识别依赖版本
tests/                     单元、DOM、真实媒体和浏览器验证
```
