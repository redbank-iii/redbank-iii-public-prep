// 所有界面文案集中在这里。以后加英文：补全 en，并在 pickLang() 里返回 "en"。
// 写法：从"用户想知道什么"出发，第二人称、短句；术语只放在 *_term / *_hint 里（悬停/详情）。

const zh = {
  app_name: "0 号",
  app_tag: "天文出片",
  doc_title: "0号 · 天文出片",
  theme_night: "夜",
  theme_day: "昼",
  theme_label: "切换夜间 / 白天主题",
  how_link: "如何工作",

  // 01 空状态
  hero_title_1: "把一晚的星空，",
  hero_title_2: "变成一张照片。",
  hero_sub: "把相机拍的整个文件夹拖进来。不用分类、不用设置，几分钟出片。照片只在你的电脑上处理；想贡献给红岸网络时，只交叠加结果。",
  sample_before: "单张原片",
  sample_after: "0号出片",
  sample_credit: "样片原始数据：Peter Lieverdink，Everything Open 2026 Siril 教程公开数据，由 0号App 自动处理。",
  sample_credit_more: "完整声明",
  sample_try_hint: "拖动中间的线，对比一张原片和叠加后的成片",
  facts: [["0", "要安装的软件"], ["0", "需要注册的账号"], ["0", "上传的原始帧"], ["MIT", "开源，永久免费"]],
  drop_title: "把文件夹拖到这里",
  drop_title_hover: "松手，开始识别",
  drop_or: "或",
  drop_pick_folder: "选择文件夹",
  drop_pick_files: "选择多个文件",
  drop_try_sample: "没有数据？用合成数据体验一下",
  drop_get_data: "下载样片的原始数据（3.6 GB）",
  drop_get_data_title: "Everything Open 2026 教程公开数据，下载解压后把文件夹拖进来",
  drop_hint: "支持 .fit / .fits / .fts，星空、遮光、白光照片混在一起也没关系",
  drop_hint_mobile: "手机上可以看成片；处理一整晚的照片建议用电脑",

  // 识别中
  scan_title: "正在认照片…",
  scan_detail: (n, total) => `${n} / ${total}`,
  sample_making: "正在生成合成样例…",

  // 02 确认
  ready_kicker: "认出来了",
  ready_files: (n) => `共 ${n} 个文件`,
  ready_change: "换一批",
  ready_exposure: (s) => `星空照片总曝光 ${s}`,
  ready_ignored: (n) => `另有 ${n} 个不是 FITS 的文件，已忽略`,
  ready_sample_note: "这是浏览器现场生成的合成数据，用来体验流程。",
  start: "出片",
  start_hint: "大约需要 1–3 分钟，期间可以随时取消",
  advanced: "高级选项",
  advanced_note: "默认就是最好的，新手不用动。",
  options: {
    gradient: { label: "去掉光污染", hint: "抹掉城市灯光造成的灰雾和明暗不均。拍摄地很暗时可以关掉。", term: "背景梯度去除" },
    color: { label: "自动调色", hint: "让夜空背景变成中性的黑，星星颜色更自然。", term: "自动色彩平衡" },
    denoise: { label: "降噪", hint: "压低画面里的颗粒感。太强会抹掉暗弱的细节。", term: "小波降噪强度", choices: ["关", "轻", "标准", "强"] },
    saturation: { label: "色彩浓度", hint: "星云颜色的鲜艳程度。", term: "饱和度", choices: ["淡", "标准", "浓"] },
    reject: { label: "去掉飞机和卫星划痕", hint: "叠加时自动剔除只在个别照片里出现的亮线和亮点。", term: "sigma 裁剪" },
    crop: { label: "自动裁掉黑边", hint: "照片之间有偏移时，边缘只有少数照片覆盖，会比较脏。", term: "按覆盖率裁边" },
  },

  kinds: {
    light: { label: "星空照片", use: "用来出片", term: "亮场 Light frames：对准目标拍的照片" },
    dark: { label: "遮光照片", use: "扣掉相机热噪点", term: "暗场 Dark frames：盖上镜头盖、同样曝光时间拍的照片" },
    flat: { label: "白光照片", use: "修正四角发暗和灰尘", term: "平场 Flat frames：对着均匀白光拍的照片" },
    bias: { label: "零秒照片", use: "扣掉电路底噪", term: "偏置场 Bias frames：盖上镜头盖、最短曝光拍的照片" },
  },
  kind_missing: "没有也行",

  // 03 处理中
  run_kicker: "正在出片",
  stages: [
    { id: "masters", label: "准备", desc: "先把遮光、白光照片合成参考，用来清理每张星空照片" },
    { id: "inspect", label: "逐张检查", desc: "看每张照片的星星够不够多、够不够圆，挑出被云挡、被风吹糊的" },
    { id: "stack", label: "对齐叠加", desc: "把每张照片按星星对齐，叠在一起把噪点压下去" },
    { id: "finish", label: "调色", desc: "去掉光污染的灰雾，平衡颜色，把暗弱的星云提亮" },
    { id: "reveal", label: "揭晓", desc: "" },
  ],
  run_frame: (i, n) => `第 ${i} / ${n} 张`,
  run_eta: (s) => `还要约 ${s}`,
  run_eta_wait: "正在估算剩余时间…",
  run_elapsed: (s) => `已用 ${s}`,
  cancel: "取消",
  cancelled: "已取消。照片还在，随时可以重新出片。",
  preview_label: "实时预览",
  run_keep_open: "处理期间请保持这个页面打开",
  run_log: "处理日志",
  run_log_sub: "给想了解细节的人",

  // 04 结果
  done_kicker: "成片",
  verdict: {
    great: "这晚拍得很好。",
    good: "这晚拍得不错。",
    fair: "这晚条件一般，但还是出片了。",
    poor: "这晚条件比较艰难。",
  },
  done_used: (used, total) => `${total} 张星空照片里，${used} 张用上了。`,
  done_exposure: (s) => `相当于一次曝光了 ${s}。`,
  done_all_used: "每一张都用上了，没有废片。",
  done_rejected_lead: (n) => `${n} 张没用上：`,
  reasons: {
    cloud: (n) => `${n} 张可能被云挡了`,
    blur: (n) => `${n} 张星点发糊（可能被风吹抖了或跑焦）`,
    align: (n) => `${n} 张对不齐（可能拍偏了）`,
    read: (n) => `${n} 张读不出来（文件可能损坏）`,
    size: (n) => `${n} 张尺寸和其它照片不一样`,
    other: (n) => `${n} 张因为其它原因`,
  },
  done_time: (s) => `用时 ${s}`,
  download_png: "下载成片",
  download_png_sub: "PNG · 无损",
  download_more: "其它格式",
  download_jpg: "高质量 JPG",
  download_jpg_sub: "体积小，方便分享",
  download_fits: "科研用 FITS",
  download_fits_sub: "线性数据，可再用其它软件处理",
  download_report: "质检报告",
  download_report_sub: "JSON，逐张记录",
  restart: "换一批照片",
  details_frames: "逐张详情",
  details_params: "处理参数",
  tbl_status: "状态",
  tbl_file: "照片",
  tbl_stars: "星数",
  tbl_stars_term: "检测到的星点数量，越多越好",
  tbl_fwhm: "星点大小",
  tbl_fwhm_term: "FWHM（半高全宽，像素）。越小越锐利",
  tbl_note: "说明",
  tbl_used: "用上",
  tbl_rejected: "没用",
  tbl_ref: "基准（其它照片都对齐到它）",
  tbl_shift: (dx, dy, rms) => `偏移 ${dx}, ${dy} px · 误差 ${rms} px`,

  // 查看器
  view_compare: "对比",
  view_compare_title: "对比处理前后（C）",
  view_fit: "适应",
  view_fit_title: "适应窗口（0）",
  view_1to1: "1:1",
  view_1to1_title: "原始像素（1）",
  view_full: "全屏",
  view_full_title: "全屏（F）",
  view_hint: "滚轮或双指缩放 · 拖动平移 · 双击放大",
  view_before: "处理前",
  view_after: "处理后",
  view_zoom: (z) => `${Math.round(z * 100)}%`,

  // 错误
  err_kicker: "出了点问题",
  err_retry: "再试一次",
  err_repick: "重新选择照片",
  err_tech: "技术信息",
  errors: {
    no_files: { title: "没找到能用的照片。", next: "要拖入的是相机存照片的文件夹，里面应该有 .fit 或 .fits 文件。如果是手机 App 导出的 JPG，暂时还不支持。" },
    no_lights: { title: "没找到星空照片。", next: "拖进来的好像都是校准用的照片（遮光/白光/零秒）。把拍星星的那个文件夹也一起拖进来。" },
    one_light: { title: "只有 1 张星空照片。", next: "叠加至少要 2 张，越多越好。一般拍 20 张以上效果明显。" },
    all_rejected: { title: "所有星空照片都没通过检查。", next: "可能整晚都有云，或者焦点没对上。如果照片看起来其实没问题，请到 GitHub 把情况反馈给我们。" },
    unreadable: { title: "照片读不出来。", next: "文件可能没拷完整或已损坏。重新从相机/电脑拷一遍再试。" },
    memory: { title: "照片太多，浏览器内存不够了。", next: "先关掉其它标签页再试；或者分两批，每批少一些照片。" },
    overlap: { title: "这些照片对不到一起。", next: "可能混入了不同天区的照片，或者中途换过目标。把同一个目标的照片放在一个文件夹里再试。" },
    worker: { title: "处理程序没能启动。", next: "请用最新版的 Chrome、Edge、Safari 或 Firefox 打开本页。" },
    unknown: { title: "处理到一半停下了。", next: "可以再试一次。如果还不行，下载质检报告或复制技术信息反馈给我们。" },
  },

  // 顶栏状态（data-testid="status"）
  status: {
    idle: "待命",
    scanning: "识别中",
    ready: "就绪",
    running: (p) => `出片中 ${p}%`,
    done: (t) => `完成 · ${t}`,
    error: "出错",
    cancelled: "已取消",
  },

  // 页脚
  foot_privacy_title: "你的数据你做主",
  foot_privacy: "出片全部在本机完成，原始照片从不上传。只有你点「贡献到红岸网络」，叠加结果才会交给网络，并按你选的协议公开。",
  foot_open_title: "开源 · 免费",
  foot_open: "没有试用期，不用注册。代码以 MIT 协议开源。",
  foot_github: "GitHub（即将公开）",
  foot_by: "第三红岸 · Redbank III 开源分布式望远镜网络",

  how_title: "它是怎么工作的",
  how_steps: [
    ["清理", "用遮光、白光、零秒照片去掉相机自带的噪点、暗角和灰尘。"],
    ["挑片", "逐张数星星、量星点大小，把被云挡、被风吹糊的照片挑出去。"],
    ["对齐", "按星星的三角形图案把每张照片精确对齐。"],
    ["叠加", "把几十张叠在一起，随机噪点相互抵消，暗弱的星云显出来。"],
    ["调色", "去掉光污染的灰雾，平衡颜色，按照片自身的亮度分布提亮。"],
    ["入网（可选）", "出片后可以把线性 FITS 贡献给红岸观测网：带坐标、时间和处理记录，研究者能直接检索，多站数据能接力成光变曲线。"],
  ],
  how_close: "知道了",

  dur: (sec) => {
    sec = Math.max(0, Math.round(sec));
    if (sec < 60) return `${sec} 秒`;
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    if (h) return `${h} 小时 ${m} 分钟`;
    return s && m < 10 ? `${m} 分 ${s} 秒` : `${m} 分钟`;
  },
  clock: (sec) => {
    sec = Math.max(0, Math.round(sec));
    const m = Math.floor(sec / 60), s = sec % 60;
    return `${m}:${String(s).padStart(2, "0")}`;
  },
};

const en = {}; // TODO：英文文案

const dicts = { zh, en };
export function pickLang() {
  return "zh";
}
const lang = pickLang();
export const T = new Proxy({}, { get: (_, k) => dicts[lang][k] ?? zh[k] });
