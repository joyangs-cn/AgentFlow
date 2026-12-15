export const RELEASE_NOTES = [
  {
    version: '0.2.29',
    date: '2026-12-15',
    tag: 'v0.2.29',
    summary: '桌面端首次启动即自动连接已检测 AI 工具，并首次自动扫描同步近 30 天全量本地会话',
    highlights: [
      { type: 'feat', text: '桌面端首次启动时自动检测并连接本地已安装的 AI 编程工具（尊重用户手动断开设置），并持久化 InitialConnectDone 状态' },
      { type: 'feat', text: '新安装完成授权登录或已登录老用户首次升级启动（InitialSyncAt 为空）时，自动并行扫描并脱敏同步近 30 天内所有启用工具的历史会话（仅自动执行一次，遵守拒绝/屏蔽/手动模式策略）' },
      { type: 'ux', text: '桌面端实时接收 initial_sync_started / initial_sync_done SSE 进度通知，完成后自动弹出提示并刷新会话列表与近 7 天统计' }
    ]
  },
  {
    version: '0.2.28',
    date: '2026-12-15',
    tag: 'v0.2.28',
    summary: '新增 npm run update 一键在线升级服务端与 launcher 零停机 SIGHUP 自动重载能力',
    highlights: [
      { type: 'feat', text: '新增 npm run update（scripts/upgrade-server.js apply）命令，默认优先读取 releases/current 软链实时运行版本并完成检查、热备、升级与客户端下载同步' },
      { type: 'feat', text: 'launcher.js 新增 data/releases/launcher.pid 托管与 SIGHUP 零停机重载，CLI 执行升级或回滚后自动发信号触发重载并轮询 /api/health 校验新版本生效' },
      { type: 'fix', text: 'server.js 优雅退出前主动关闭空闲 HTTP keep-alive 连接（closeIdleConnections），加速服务端切换与重启响应' }
    ]
  },
  {
    version: '0.2.27',
    date: '2026-12-15',
    tag: 'v0.2.27',
    summary: '大幅优化全平台本地会话扫描速度，冷扫最高提速 10 倍以上并降低大图/高历史机器卡顿',
    highlights: [
      { type: 'perf', text: 'Antigravity、Codex、Claude Code、WorkBuddy 与 Cursor 改用定向目录发现与流式预过滤解析，跳过无关产物目录及大体积工具输出行' },
      { type: 'perf', text: 'Codex SQLite 历史回填启用按时间窗口过滤、JSON1 字段裁剪投影及百条批处理，显著降低超大数据库查询与反序列化开销' },
      { type: 'perf', text: '引入项目识别缓存、脱敏快路径、多 Agent / 多文件并发解析、(mtime, size) 内存缓存、单会话定向预览/同步及 GUI 扫描请求合并（skip app discovery）' }
    ]
  },
  {
    version: '0.2.26',
    date: '2026-12-14',
    tag: 'v0.2.26',
    summary: '修复接力产物识别「停止识别」按钮无响应问题并优化本地 Agent 进程树终止机制',
    highlights: [
      { type: 'fix', text: '修复本地 Agent 执行产物识别或对话时取消任务后子进程持有管道导致卡死的问题，macOS/Linux 使用独立进程组强杀、Windows 使用进程树终止并启用 WaitDelay' },
      { type: 'fix', text: '修复点击「停止识别」无即时反馈及在途启动请求的竞态问题，支持即时停止 UI 状态与中断目录扫描阶段' },
      { type: 'ux', text: '桌面端本地静态资源统一启用 Cache-Control: no-store，避免客户端升级后 WebView 命中旧版脚本缓存' }
    ]
  },
  {
    version: '0.2.25',
    date: '2026-12-14',
    tag: 'v0.2.25',
    summary: '桌面端发起接力升级为分步向导（预设阶段文案、手动智能识别产物、组织架构树选人）并修复员工编号复用风险',
    highlights: [
      { type: 'feat', text: '发起/继续接力重构为 3 步向导（选择只读外链时自动折叠为 2 步）：第一步支持选择接力方式、阶段并自动填入 6 套可修改预设交接文案' },
      { type: 'feat', text: '第二步支持手动点击触发本地 Agent 只读识别本轮交付产物，自动置顶勾选并填充 AI 备注供人工核对后再上传，同时支持拖拽补充与未连接引导' },
      { type: 'ux', text: '第三步将选人列表升级为按部门层级的组织架构树，支持搜索自动展开、整部门勾选、成员归属提示与最近接力快捷选人' },
      { type: 'fix', text: '修复删除员工后新建账号可能复用旧 employee_id 导致历史云端会话串号的问题，启用单调递增编号与唯一性约束' }
    ]
  },
  {
    version: '0.2.24',
    date: '2026-12-14',
    tag: 'v0.2.24',
    summary: '团队流转新增「本地 Agent 分析并自动上传本轮移交产物」开关与未连接引导',
    highlights: [
      { type: 'feat', text: '发起/继续团队接力时新增「通过本地 Agent 分析并自动上传本轮产物」开关，默认记忆用户偏好并支持选择本地 AI 工具引擎' },
      { type: 'feat', text: '流转创建后以只读模式结合交接阶段、会话摘要与工作区文件识别关键交付产物，严格拦截 .env/私钥等敏感文件后自动上传并实时推送进度（支持后台继续）' },
      { type: 'ux', text: '本地尚未安装或未连接可用 Agent 工具时内联引导安装、一键连接或前往设置，未登录或过期时复用终端登录引导并支持一键重试' }
    ]
  },
  {
    version: '0.2.23',
    date: '2026-12-14',
    tag: 'v0.2.23',
    summary: 'AI 助手支持自动识别本地 CLI 未登录/凭证过期并一键拉起本地终端引导登录',
    highlights: [
      { type: 'feat', text: 'AI 助手对话与日/周报执行失败时自动识别未登录、凭证过期或 401 异常，弹出引导窗口并渲染内联登录卡片' },
      { type: 'feat', text: '支持 macOS Terminal.app、Windows Terminal / cmd 及 Linux 桌面终端一键拉起（自动执行 claude auth login / codex login / agy login / cursor-agent login / codebuddy）' },
      { type: 'ux', text: '工具栏新增直达「终端登录」按钮，未登录 AgentFlow 账号时在 MCP 状态旁补充「去登录账号」快捷入口，登录完成后支持一键原样重试' }
    ]
  },
  {
    version: '0.2.22',
    date: '2026-12-14',
    tag: 'v0.2.22',
    summary: '新增 Windows 独立补丁器、客户端逐版本增量差分升级与本地部署后台一键自升级能力',
    highlights: [
      { type: 'feat', text: 'Windows 升级改用独立 agent-flow-patch.exe 替换器：等待主进程优雅退出后执行原子替换并同步 GUI/CLI 二进制，异常时自动回滚并拉起原版本' },
      { type: 'feat', text: '新增纯 Go AFD1 单步差分引擎与客户端多跳链式增量升级（逐跳 SHA-256 严格校验，体积超阈值或断链时自动降级全量包）' },
      { type: 'feat', text: '私有化/本地部署后端新增自升级机制（launcher.js 守护切换、SQLite VACUUM INTO 一致性热备、健康检查失败自动回滚）' },
      { type: 'ux', text: '管理员后台顶部栏为平台超管新增直达「升级」按钮（自动检测新版本并亮起角标），支持在线一键升级、内网离线 .tar.gz 包上传升级、同步客户端下载包及版本回滚' }
    ]
  },
  {
    version: '0.2.21',
    date: '2026-12-09',
    tag: 'v0.2.21',
    summary: '修复会话同步状态与项目策略徽标不一致问题，官网导航栏支持一键直链下载',
    highlights: [
      { type: 'fix', text: '分离真实已同步轮数（synced_turns）与本地解析游标，被忽略、待确认或已删除远端的会话不再误报「已同步」，并准确展示「已忽略」徽标' },
      { type: 'fix', text: '修复单条会话的忽略策略泄露到整个项目标题栏的问题，项目头仅反映显式配置的目录规则' },
      { type: 'ux', text: 'Web 首页右上角「立即下载」按钮改为自动识别访客系统并直接触发对应平台安装包下载' }
    ]
  },
  {
    version: '0.2.20',
    date: '2026-12-09',
    tag: 'v0.2.20',
    summary: '全链路零配置上手体验升级：一步登录、Deeplink 自动回跳、自动扫连工具与更新日志预览',
    highlights: [
      { type: 'feat', text: '登录后自动扫描并连接本地已安装 AI 工具；手动断开的工具不再出现在本地会话扫描与刷新列表中（保留远端已同步记录）' },
      { type: 'feat', text: '新安装客户端默认启用自动同步，首次引导精简为一步登录，支持网页登录自动确认、agentflow:// Deeplink 拉回客户端与一次性授权码兜底' },
      { type: 'feat', text: '设置页新增「系统桌面通知」开关、同步策略去重、空离线队列自动收起、目录选择器与新工具一键连接横幅' },
      { type: 'ux', text: 'AI 助手定时日/周报开关切换即自动保存并智能优选可用引擎，接力空态新增快捷引导与侧边栏账号状态胶囊' },
      { type: 'feat', text: 'Web 首页与桌面端设置页新增「更新日志」时间线及升级更新摘要预览' }
    ]
  },
  {
    version: '0.2.19',
    date: '2026-12-09',
    tag: 'v0.2.19',
    summary: '修复 Antigravity 会话项目名被识别为通用名称的问题，准确还原真实工作区名称',
    highlights: [
      { type: 'fix', text: '精准解析 Antigravity 会话绑定的工作区目录名，解决项目中大量会话显示为 CLI Project 的问题' },
      { type: 'ux', text: '优化本地会话树与接力选择列表的项目分组识别准确度' }
    ]
  },
  {
    version: '0.2.18',
    date: '2026-12-09',
    tag: 'v0.2.18',
    summary: '控制中心全面体验升级：全局快捷键、SSE 断线横幅、接力多选与账号切换',
    highlights: [
      { type: 'feat', text: '新增全局快捷键 Cmd+1..5 快速切 Tab、Cmd+K 聚焦搜索与统一 Esc 关闭弹窗支持' },
      { type: 'feat', text: '支持账号退出登录 / 切换账号，并在设置页提供一键打开团队控制台入口' },
      { type: 'ux', text: '团队接力选择器按项目分组并支持全项目整包一键接力与批量多选' },
      { type: 'ux', text: '统一高危操作确认弹窗、AI 助手记忆引擎与权限模式，新增 SSE 断线重连提示' },
      { type: 'perf', text: '会话搜索防抖与筛选空态一键重置，长列表过滤更流畅' }
    ]
  },
  {
    version: '0.2.17',
    date: '2026-12-09',
    tag: 'v0.2.17',
    summary: '接力交互闭环、AI 引擎安装引导、自定义服务端地址与 macOS 托盘加固',
    highlights: [
      { type: 'feat', text: '发起接力支持从空态直接选择本地会话，并优化创建成功后的跳转反馈' },
      { type: 'feat', text: 'AI 助手检测到所选本地 CLI 未安装时，弹出安装命令与引导面板' },
      { type: 'feat', text: '支持在设置与首次引导中自定义私有部署服务端地址并恢复官方默认' },
      { type: 'fix', text: '加固 macOS 原生菜单栏托盘生命周期与单实例窗口唤起可靠性' }
    ]
  },
  {
    version: '0.2.14',
    date: '2026-12-07',
    tag: 'v0.2.14',
    summary: '独立「接力」工作台、统一本地/云端「会话」树与 Antigravity 参数修复',
    highlights: [
      { type: 'feat', text: '新增独立「接力」主视图，集中管理待接力、我发起的与只读外链' },
      { type: 'feat', text: '统一「会话」视图合并本地待同步记录与云端已上报会话树' },
      { type: 'fix', text: '修复 Antigravity 启动参数解析与托盘 2 项精简菜单交互' }
    ]
  },
  {
    version: '0.2.13',
    date: '2026-12-07',
    tag: 'v0.2.13',
    summary: '升级品牌为 AgentFlow，内置本地 CLI AI 助手、只读 MCP、定时日/周报与客户端内自动更新',
    highlights: [
      { type: 'feat', text: '内置只读「AI 助手」工作台，支持调用本地 Claude/Codex/Antigravity/Cursor/WorkBuddy CLI 并自动挂载 MCP' },
      { type: 'feat', text: '支持配置每日日报、每周周报自动生成计划与一键立即生成' },
      { type: 'feat', text: '客户端设置页支持检查版本更新、查看进度并一键应用升级重启' }
    ]
  },
  {
    version: '0.2.12',
    date: '2026-12-07',
    tag: 'v0.2.12',
    summary: '临时会话目录规则隔离，防止父级规则误覆盖未绑定项目的会话',
    highlights: [
      { type: 'fix', text: '阻止用户主目录与上层祖先目录规则级联应用到临时/未绑定目录会话，保障隐私边界' }
    ]
  },
  {
    version: '0.2.11',
    date: '2026-12-07',
    tag: 'v0.2.11',
    summary: '新增本地会话交付产物发现上传与 get_shared_artifact MCP 工具',
    highlights: [
      { type: 'feat', text: '接力时支持自动扫描并附带本地会话关联交付产物，上游产出可随接力链传递' },
      { type: 'feat', text: '服务端 MCP 新增 get_shared_artifact 工具与产物流感知接力提示词' }
    ]
  },
  {
    version: '0.2.10',
    date: '2026-12-07',
    tag: 'v0.2.10',
    summary: '新增 Codex 会话监听器、自动启用 Codex hooks 并消除 Windows 控制台弹窗闪烁',
    highlights: [
      { type: 'feat', text: '支持 Codex 后台会话自动监听增量同步与 hooks 特性开关自动启用' },
      { type: 'fix', text: '隐藏 Windows 后台子进程命令行黑框闪烁问题' }
    ]
  },
  {
    version: '0.2.9',
    date: '2026-12-07',
    tag: 'v0.2.9',
    summary: '连接前智能检测本地工具、支持 WorkBuddy 国际版目录与桌面角落轻确认卡片',
    highlights: [
      { type: 'feat', text: '新增 WorkBuddy 国际版配置检测与自定义路径配置抽屉' },
      { type: 'ux', text: '使用桌面角落轻提示卡片替代阻塞弹窗进行新项目上传确认' }
    ]
  },
  {
    version: '0.2.8',
    date: '2026-12-07',
    tag: 'v0.2.8',
    summary: '推出 AgentFlow 桌面控制中心、团队接力交付物与跨平台托盘体验',
    highlights: [
      { type: 'feat', text: '上线图形化桌面控制中心，内置本地隐私脱敏、离线队列与企业团队协作同步' }
    ]
  }
];

export function normalizeReleaseVersion(version) {
  return String(version || '').trim().replace(/^v/i, '');
}

export function getReleaseNotesPayload(latestVersion) {
  return {
    latest_version: normalizeReleaseVersion(latestVersion) || RELEASE_NOTES[0]?.version || '0.2.29',
    releases: RELEASE_NOTES
  };
}
