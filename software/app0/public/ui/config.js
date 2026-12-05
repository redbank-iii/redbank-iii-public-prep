// 站点级配置：链接集中在这里，仓库建好后只改这一处（credits.html 里也有同样的占位，需要同步）。
export const REPO_URL = "https://github.com/redbank-iii/redbank-iii-public-prep";
export const ISSUES_URL = REPO_URL + "/issues";
export const LICENSE = "MIT";
export const VERSION = "0.2.0";
// 平台服务地址。空字符串 = 与页面同源（node server/index.mjs 同时提供页面和 API）。
// 页面单独部署在静态托管（如 Vercel）时，填服务的完整地址，例如 "https://api.redbank.example"。
export const API_BASE = "";

export const SAMPLE = {
  before: "samples/ngc2264-before.jpg",
  after: "samples/ngc2264-after.jpg",
  thumb: "samples/ngc2264-thumb.jpg",
  w: 2400, h: 1629,
  dataUrl: "https://astropix.s3.amazonaws.com/Everything_Open_2026_Siril_Tutorial.zip",
  talkUrl: "https://2026.everythingopen.au/schedule/presentation/3/",
};
